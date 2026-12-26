import { randomInt, randomUUID } from 'node:crypto';
import { importPKCS8, SignJWT } from 'jose';
import type pg from 'pg';
import type { Claims, Database } from '../db/index.js';
import type { StorageEngine } from '../storage/engine.js';
import { IcebergError, type IcebergCatalog, type TableMetadata } from '../storage/iceberg.js';
import { readAvro, writeAvro } from './avro.js';
import { MANIFEST_ENTRY_SCHEMA, MANIFEST_FILE_SCHEMA, manifestFileOf, type ManifestFile } from './iceberg-manifests.js';
import { writeParquet, type Kind, type ParquetColumn, type Value } from './parquet.js';
import { lsnValue, type Relation, type Transaction, type Tuple } from './pgoutput.js';
import {
  canPromote,
  formatDate,
  formatDecimal,
  formatTime,
  formatTimestamp,
  icebergType,
  kindFromIceberg,
  kindOf,
  OID,
  toValue,
} from './values.js';

/**
 * Warehouse destinations for pipelines (gap batch 9, theme 8F): an analytics bucket (Apache Iceberg
 * tables in this server's own catalog) and Google BigQuery.
 *
 * Both keep a changelog: every insert, update and delete becomes a row, with the operation, the
 * commit's LSN, its position in the transaction and the commit time. Nothing is updated in place,
 * so a redelivered batch can't corrupt anything and the history stays queryable; the current
 * state of a table is the latest row for each key after the last truncate (BigQuery gets a view
 * that computes it). Analytics buckets also record, in each snapshot, how far the table is
 * delivered, so a batch delivered again after a restart is skipped (exactly once per table).
 */

/** A problem with one table (it is set aside and reported; the other tables carry on). */
export class TableError extends Error {}

export type WarehouseConfig =
  | {
      type: 'analytics_bucket';
      bucket: string;
      namespace: string;
      flush_interval_s: number;
      snapshot_retention_hours: number;
    }
  | {
      type: 'bigquery';
      project_id: string;
      dataset: string;
      location?: string;
      client_email: string;
      flush_interval_s: number;
    };

export type ChangeOp = 'insert' | 'update' | 'delete' | 'copy' | 'truncate';

interface ChangeRow {
  op: ChangeOp;
  /** The commit's LSN (for a copied row, the WAL position read just before the copy). */
  lsn: bigint;
  /** Where the slot can move once this row is delivered (the end of its transaction). */
  end: bigint;
  seq: number;
  /** Microseconds since the epoch. */
  at: bigint;
  /** In the relation's column order; null for a truncate. */
  values: Tuple | null;
}

const META: { name: string; kind: Kind; required: boolean }[] = [
  { name: '_bauta_op', kind: { t: 'string' }, required: true },
  { name: '_bauta_lsn', kind: { t: 'long' }, required: true },
  { name: '_bauta_seq', kind: { t: 'int' }, required: true },
  { name: '_bauta_committed_at', kind: { t: 'timestamptz' }, required: false },
];
export const META_COLUMNS = META.map((m) => m.name);

const relKey = (r: { schema: string; name: string }) => `${r.schema}.${r.name}`;
const nowMicros = () => BigInt(Date.now()) * 1000n;
const COPY_FLUSH_ROWS = 50_000;

/** What a source table's columns become in a warehouse (shown in Studio). */
export function columnMapping(
  type: WarehouseConfig['type'],
  columns: { name: string; typeOid: number; typmod: number; sourceType: string }[],
) {
  const names = type === 'bigquery' ? bigQueryNames(columns.map((c) => c.name)) : columns.map((c) => c.name);
  return columns.map((c, i) => {
    const k = kindOf(c.typeOid, c.typmod);
    return {
      name: c.name,
      source_type: c.sourceType,
      destination_name: names[i],
      destination_type: type === 'bigquery' ? bigQueryType(k, c.typeOid) : icebergType(k),
    };
  });
}

// ---------------------------------------------------------------------------- the changelog

abstract class ChangelogDestination {
  readonly flushMs: number;
  private buffers = new Map<string, { rel: Relation; rows: ChangeRow[] }>();
  private castTypes = new Map<number, string[]>();

  constructor(
    protected source: () => pg.Client,
    flushSeconds: number,
  ) {
    this.flushMs = flushSeconds * 1000;
  }

  /** Create or widen the table for a relation. */
  protected abstract ensure(rel: Relation): Promise<void>;
  /** Append rows; `end` is the LSN the batch is delivered up to (null for a copy). */
  protected abstract write(rel: Relation, rows: ChangeRow[], end: bigint | null): Promise<void>;
  /** The LSN a table is known to be delivered up to, when the destination records it. */
  protected async delivered(_rel: Relation): Promise<bigint | null> {
    return null;
  }

  async prepare(rel: Relation) {
    const clash = rel.columns.find((c) => META_COLUMNS.includes(c.name));
    if (clash) throw new TableError(`The column ${clash.name} has a name pipelines use for their own columns`);
    if (!rel.columns.some((c) => c.key))
      throw new TableError(`${relKey(rel)} has no primary key, so its current state can’t be worked out`);
    await this.ensure(rel);
  }

  async copy(rel: Relation, rows: Tuple[], at?: { lsn: string }) {
    const lsn = at ? lsnValue(at.lsn) : 0n;
    const now = nowMicros();
    const key = relKey(rel);
    const buf = this.buffers.get(key) ?? { rel, rows: [] };
    this.buffers.set(key, buf);
    buf.rel = rel;
    for (const values of rows) buf.rows.push({ op: 'copy', lsn, end: lsn, seq: 0, at: now, values });
    if (buf.rows.length >= COPY_FLUSH_ROWS) await this.copyDone(rel);
  }

  async copyDone(rel: Relation) {
    const buf = this.buffers.get(relKey(rel));
    this.buffers.delete(relKey(rel));
    if (buf?.rows.length) await this.write(buf.rel, buf.rows, null);
  }

  async apply(txs: Transaction[], skip: Set<string>) {
    const tables = new Map<string, { rel: Relation; rows: ChangeRow[] }>();
    const add = (rel: Relation, row: ChangeRow) => {
      const k = relKey(rel);
      if (skip.has(k)) return;
      const t = tables.get(k) ?? { rel, rows: [] };
      t.rel = rel;
      t.rows.push(row);
      tables.set(k, t);
    };
    for (const tx of txs) {
      const base = {
        lsn: lsnValue(tx.commitLsn),
        end: lsnValue(tx.endLsn),
        at: BigInt(tx.commitTime.getTime()) * 1000n,
      };
      let seq = 0;
      for (const ch of tx.changes) {
        if (ch.op === 'truncate') {
          for (const r of ch.relations) add(r, { ...base, op: 'truncate', seq: seq++, values: null });
          continue;
        }
        const rel = ch.relation;
        if (ch.op === 'insert') add(rel, { ...base, op: 'insert', seq: seq++, values: ch.new });
        else if (ch.op === 'delete') add(rel, { ...base, op: 'delete', seq: seq++, values: ch.old });
        else {
          const values = [...ch.new];
          if (ch.old && !ch.oldIsKey) values.forEach((v, i) => v === undefined && (values[i] = ch.old![i]));
          // A changed key: the row under its old key is gone.
          const keyMoved =
            ch.old && rel.columns.some((c, i) => c.key && ch.old![i] !== undefined && ch.old![i] !== values[i]);
          if (keyMoved) add(rel, { ...base, op: 'delete', seq: seq++, values: ch.old! });
          add(rel, { ...base, op: 'update', seq: seq++, values });
        }
      }
    }
    for (const { rel, rows } of tables.values()) {
      const done = await this.delivered(rel);
      const todo = done === null ? rows : rows.filter((r) => r.end > done);
      if (!todo.length) continue;
      await this.fillUnchanged(rel, todo);
      await this.write(rel, todo, todo[todo.length - 1].end);
    }
  }

  /** Mark the tables empty (a resync that starts again from nothing). */
  async truncate(rels: Relation[]) {
    const lsn = lsnValue(
      (await this.source().query(`SELECT pg_current_wal_insert_lsn()::text AS l`)).rows[0].l as string,
    );
    for (const rel of rels) {
      try {
        await this.prepare(rel);
      } catch (e) {
        if (e instanceof TableError) continue; // a table set aside has nothing to empty
        throw e;
      }
      await this.write(rel, [{ op: 'truncate', lsn, end: lsn, seq: 0, at: nowMicros(), values: null }], null);
    }
  }

  async close() {}

  /**
   * An update that left a large (TOASTed) value unchanged doesn't carry it: read it from the
   * table. A later change brings its own value, so the latest row per key is still right.
   */
  private async fillUnchanged(rel: Relation, rows: ChangeRow[]) {
    const gaps = rows.filter((r) => r.values?.some((v) => v === undefined));
    if (!gaps.length) return;
    let types = this.castTypes.get(rel.oid);
    if (!types) {
      const r = await this.source().query(
        `SELECT format_type(atttypid, atttypmod) AS t FROM pg_attribute
          WHERE attrelid = $1 AND attnum > 0 AND NOT attisdropped ORDER BY attnum`,
        [rel.oid],
      );
      types = r.rows.map((x) => x.t as string);
      this.castTypes.set(rel.oid, types);
    }
    const keys = rel.columns.map((c, i) => ({ c, i })).filter((x) => x.c.key);
    const q = (n: string) => `"${n.replace(/"/g, '""')}"`;
    for (let k = 0; k < gaps.length; k += 200) {
      const chunk = gaps.slice(k, k + 200);
      const params: unknown[] = [];
      const tuples = chunk.map(
        (r) =>
          `(${keys.map((x) => {
            params.push(r.values![x.i]);
            return `CAST($${params.length} AS ${types![x.i] ?? 'text'})`;
          })})`,
      );
      const res = await this.source().query({
        text: `SELECT ${rel.columns.map((c) => `${q(c.name)}::text`).join(', ')} FROM ${q(rel.schema)}.${q(rel.name)}
                WHERE (${keys.map((x) => q(x.c.name)).join(', ')}) IN (${tuples.join(', ')})`,
        values: params,
        rowMode: 'array',
      });
      const byKey = new Map(
        (res.rows as Tuple[]).map((row) => [JSON.stringify(keys.map((x) => row[x.i])), row] as const),
      );
      for (const r of chunk) {
        const now = byKey.get(JSON.stringify(keys.map((x) => r.values![x.i])));
        r.values = r.values!.map((v, i) => (v === undefined ? (now?.[i] ?? null) : v));
      }
    }
  }
}

// ---------------------------------------------------------------------------- analytics buckets (Iceberg)

type Field = { id: number; name: string; required: boolean; type: unknown; doc?: string };
type Snapshot = TableMetadata['snapshots'][number];

const sameId = (a: unknown, b: unknown) =>
  (typeof a === 'number' || typeof a === 'bigint') && (typeof b === 'number' || typeof b === 'bigint')
    ? BigInt(a) === BigInt(b)
    : false;

const MERGE_AT = 16;
const KEEP_SNAPSHOTS = 10;

export interface IcebergDeps {
  catalog: IcebergCatalog;
  engine: StorageEngine;
  db: Database;
  pipelineId: string;
}

export class AnalyticsBucketDestination extends ChangelogDestination {
  private lastExpiry = new Map<string, number>();

  constructor(
    private cfg: Extract<WarehouseConfig, { type: 'analytics_bucket' }>,
    private deps: IcebergDeps,
    source: () => pg.Client,
  ) {
    super(source, cfg.flush_interval_s);
  }

  private get bucket() {
    return this.cfg.bucket;
  }
  private get ns() {
    return [this.cfg.namespace];
  }
  static tableName(rel: { schema: string; name: string }) {
    return `${rel.schema}_${rel.name}_changelog`;
  }

  private claims = { role: 'service_role' } as Claims;

  private async load(rel: Relation) {
    return this.deps.catalog.table(this.bucket, this.ns, AnalyticsBucketDestination.tableName(rel));
  }

  protected async ensure(rel: Relation) {
    const { catalog } = this.deps;
    const name = AnalyticsBucketDestination.tableName(rel);
    try {
      await catalog.namespace(this.bucket, this.ns);
    } catch (e) {
      if (!(e instanceof IcebergError) || e.code !== 404) throw e;
      await catalog
        .createNamespace(this.bucket, this.ns, { owner: 'bauta-pipelines' })
        .catch((x) => (x instanceof IcebergError && x.code === 409 ? undefined : Promise.reject(x)));
    }
    const wanted = [
      ...rel.columns.map((c) => ({ name: c.name, kind: kindOf(c.typeOid, c.typmod), required: false })),
      ...META,
    ];
    let t = await this.load(rel);
    if (!t) {
      let id = 0;
      const fields: Field[] = wanted.map((w) => ({
        id: ++id,
        name: w.name,
        required: w.required,
        type: icebergType(w.kind),
      }));
      await catalog
        .createTable(this.bucket, this.ns, {
          name,
          schema: {
            type: 'struct',
            'schema-id': 0,
            fields,
          },
          properties: {
            'bauta.pipeline': this.deps.pipelineId,
            'bauta.source': relKey(rel),
            'write.format.default': 'parquet',
            'write.parquet.compression-codec': 'gzip',
            'write.metadata.delete-after-commit.enabled': 'true',
            'write.metadata.previous-versions-max': '20',
          },
        })
        .catch((x) => (x instanceof IcebergError && x.code === 409 ? undefined : Promise.reject(x)));
      t = await this.load(rel);
      if (!t) throw new Error(`Couldn’t create ${name}`);
    }
    const m = t.metadata;
    if (m['format-version'] < 2) throw new TableError(`${name} is an Iceberg v1 table; pipelines write v2 tables`);
    const spec = m['partition-specs'].find((s) => s['spec-id'] === m['default-spec-id']);
    if (spec?.fields.length) throw new TableError(`${name} is partitioned; pipelines write unpartitioned tables`);
    const schema = m.schemas.find((s) => s['schema-id'] === m['current-schema-id'])!;
    const fields = schema.fields.map((f) => ({ ...f })) as Field[];
    let last = m['last-column-id'];
    let changed = false;
    for (const w of wanted) {
      const f = fields.find((x) => x.name === w.name);
      if (!f) {
        fields.push({ id: ++last, name: w.name, required: false, type: icebergType(w.kind) });
        changed = true;
        continue;
      }
      const have = kindFromIceberg(f.type);
      if (!have) throw new TableError(`${name}.${w.name} has a nested type; pipelines write flat columns`);
      if (icebergType(have) === icebergType(w.kind)) continue;
      if (canPromote(have, w.kind)) {
        f.type = icebergType(w.kind);
        changed = true;
      } else if (!canPromote(w.kind, have))
        throw new TableError(
          `${relKey(rel)}.${w.name} changed type (${icebergType(have)} in the analytics table, ${icebergType(w.kind)} now): resync into a new namespace`,
        );
    }
    if (changed)
      await catalog.commit(
        this.bucket,
        this.ns,
        name,
        [{ type: 'assert-current-schema-id', 'current-schema-id': m['current-schema-id'] }],
        [
          { action: 'add-schema', schema: { type: 'struct', fields }, 'last-column-id': last },
          { action: 'set-current-schema', 'schema-id': -1 },
        ],
      );
  }

  protected async delivered(rel: Relation) {
    const t = await this.load(rel);
    const snap = t && current(t.metadata);
    const v = (snap?.summary as Record<string, string> | undefined)?.['bauta.lsn'];
    return v ? BigInt(v) : null;
  }

  private async read(location: string) {
    const name = this.deps.catalog.objectName(this.bucket, location);
    const o = (
      await this.deps.db.query(
        `SELECT bucket_id, id, size, encryption FROM storage.objects WHERE bucket_id = $1 AND name = $2`,
        [this.bucket, name],
      )
    ).rows[0];
    const b = o && (await this.deps.engine.readAll(o));
    if (!b) throw new Error(`Missing file ${location}`);
    return b;
  }

  private async put(name: string, body: Buffer, mime: string) {
    await this.deps.engine.write({ claims: this.claims, bucket: this.bucket, name, body, mime, upsert: false });
    return `s3://${this.bucket}/${name}`;
  }

  protected async write(rel: Relation, rows: ChangeRow[], end: bigint | null) {
    const name = AnalyticsBucketDestination.tableName(rel);
    for (let attempt = 0; ; attempt++) {
      try {
        return await this.append(rel, name, rows, end);
      } catch (e) {
        // Someone else committed meanwhile (an engine compacting the table): build on theirs.
        if (!(e instanceof IcebergError && e.type === 'CommitFailedException') || attempt >= 4) throw e;
      }
    }
  }

  private async append(rel: Relation, name: string, rows: ChangeRow[], end: bigint | null) {
    const t = await this.load(rel);
    if (!t) throw new Error(`${name} is missing from the analytics bucket`);
    const m = t.metadata;
    const schema = m.schemas.find((s) => s['schema-id'] === m['current-schema-id'])!;
    const fields = schema.fields as Field[];
    const index = new Map(rel.columns.map((c, i) => [c.name, i]));
    const columns: ParquetColumn[] = fields.map((f) => {
      const kind = kindFromIceberg(f.type);
      if (!kind) throw new TableError(`${name}.${f.name} has a nested type; pipelines write flat columns`);
      return { name: f.name, fieldId: f.id, kind, required: f.required === true };
    });
    for (const c of columns)
      if (c.required && !META_COLUMNS.includes(c.name) && !index.has(c.name))
        throw new TableError(`${name}.${c.name} is required but isn’t in the source table`);
    const data: Value[][] = rows.map((r) =>
      columns.map((c) => {
        switch (c.name) {
          case '_bauta_op':
            return r.op;
          case '_bauta_lsn':
            return r.lsn;
          case '_bauta_seq':
            return r.seq;
          case '_bauta_committed_at':
            return r.at;
        }
        const i = index.get(c.name);
        return i === undefined || !r.values ? null : toValue(c.kind, r.values[i]);
      }),
    );
    const pq = writeParquet(columns, data);
    const dir = this.deps.catalog.objectName(this.bucket, m.location);
    const dataPath = await this.put(
      `${dir}/data/bauta-${randomUUID()}.parquet`,
      pq.file,
      'application/vnd.apache.parquet',
    );

    const lsnField = fields.find((f) => f.name === '_bauta_lsn')!.id;
    const lsns = rows.map((r) => r.lsn);
    const bound = (v: bigint) => {
      const b = Buffer.alloc(8);
      b.writeBigInt64LE(v);
      return b;
    };
    const pairs = (mp: Map<number, number>) => [...mp].map(([key, value]) => ({ key, value }));
    const entry = {
      status: 1,
      snapshot_id: null,
      sequence_number: null,
      file_sequence_number: null,
      data_file: {
        content: 0,
        file_path: dataPath,
        file_format: 'PARQUET',
        partition: {},
        record_count: rows.length,
        file_size_in_bytes: pq.file.length,
        column_sizes: pairs(pq.columnSizes),
        value_counts: pairs(pq.valueCounts),
        null_value_counts: pairs(pq.nullCounts),
        nan_value_counts: null,
        lower_bounds: [{ key: lsnField, value: bound(lsns.reduce((a, b) => (b < a ? b : a))) }],
        upper_bounds: [{ key: lsnField, value: bound(lsns.reduce((a, b) => (b > a ? b : a))) }],
        key_metadata: null,
        split_offsets: [4],
        equality_ids: null,
        sort_order_id: 0,
      },
    };
    const manifestMeta = {
      schema: JSON.stringify({ ...schema }),
      'schema-id': String(schema['schema-id']),
      'partition-spec': '[]',
      'partition-spec-id': String(m['default-spec-id']),
      'format-version': '2',
      content: 'data',
    };
    const snapshotId = randomInt(1, 2 ** 47) * 64 + randomInt(0, 64);
    const seq = m['last-sequence-number'] + 1;
    const manifest = writeAvro(MANIFEST_ENTRY_SCHEMA, [entry], manifestMeta);
    const manifestPath = await this.put(`${dir}/metadata/bauta-${randomUUID()}-m0.avro`, manifest, 'application/avro');

    const parent = current(m);
    let manifests: ManifestFile[] = [];
    if (parent?.['manifest-list'])
      manifests = readAvro(await this.read(String(parent['manifest-list']))).records.map((r) =>
        manifestFileOf(r as Record<string, unknown>),
      );
    // Many small manifests slow every read: merge the ones pipelines wrote into one.
    const ours = manifests.filter((x) => x.content === 0 && x.manifest_path.includes('/metadata/bauta-'));
    const orphans: string[] = [];
    if (ours.length >= MERGE_AT) {
      const entries: unknown[] = [];
      let rowsCount = 0n;
      let minSeq: bigint | null = null;
      for (const mf of ours) {
        const recs = readAvro(await this.read(mf.manifest_path)).records as Record<string, any>[];
        for (const e of recs) {
          if (e.status === 2) continue;
          const s = (e.sequence_number as bigint | null) ?? BigInt(mf.sequence_number);
          entries.push({
            status: 0,
            snapshot_id: e.snapshot_id ?? mf.added_snapshot_id,
            sequence_number: s,
            file_sequence_number: e.file_sequence_number ?? s,
            data_file: e.data_file,
          });
          rowsCount += BigInt(e.data_file.record_count);
          minSeq = minSeq === null || s < minSeq ? s : minSeq;
        }
        orphans.push(mf.manifest_path);
      }
      const merged = writeAvro(MANIFEST_ENTRY_SCHEMA, entries, manifestMeta);
      const mergedPath = await this.put(`${dir}/metadata/bauta-${randomUUID()}-m0.avro`, merged, 'application/avro');
      manifests = manifests.filter((x) => !ours.includes(x));
      manifests.push({
        manifest_path: mergedPath,
        manifest_length: merged.length,
        partition_spec_id: m['default-spec-id'],
        content: 0,
        sequence_number: seq,
        min_sequence_number: minSeq ?? seq,
        added_snapshot_id: snapshotId,
        added_files_count: 0,
        existing_files_count: entries.length,
        deleted_files_count: 0,
        added_rows_count: 0,
        existing_rows_count: rowsCount,
        deleted_rows_count: 0,
        partitions: [],
        key_metadata: null,
      });
    }
    manifests.unshift({
      manifest_path: manifestPath,
      manifest_length: manifest.length,
      partition_spec_id: m['default-spec-id'],
      content: 0,
      sequence_number: seq,
      min_sequence_number: seq,
      added_snapshot_id: snapshotId,
      added_files_count: 1,
      existing_files_count: 0,
      deleted_files_count: 0,
      added_rows_count: rows.length,
      existing_rows_count: 0,
      deleted_rows_count: 0,
      partitions: [],
      key_metadata: null,
    });
    const list = writeAvro(MANIFEST_FILE_SCHEMA, manifests, {
      'snapshot-id': String(snapshotId),
      'parent-snapshot-id': parent ? String(parent['snapshot-id']) : 'null',
      'sequence-number': String(seq),
      'format-version': '2',
    });
    const listPath = await this.put(
      `${dir}/metadata/snap-bauta-${snapshotId}-${randomUUID()}.avro`,
      list,
      'application/avro',
    );

    const prev = (parent?.summary ?? {}) as Record<string, string>;
    const num = (k: string) => Number(prev[k] ?? 0);
    const deliveredTo = end ?? (prev['bauta.lsn'] ? BigInt(prev['bauta.lsn']) : null);
    const summary: Record<string, string> = {
      operation: 'append',
      'added-data-files': '1',
      'added-records': String(rows.length),
      'added-files-size': String(pq.file.length),
      'changed-partition-count': '1',
      'total-records': String(num('total-records') + rows.length),
      'total-files-size': String(num('total-files-size') + pq.file.length),
      'total-data-files': String(num('total-data-files') + 1),
      'total-delete-files': String(num('total-delete-files')),
      'total-position-deletes': String(num('total-position-deletes')),
      'total-equality-deletes': String(num('total-equality-deletes')),
      'bauta.pipeline': this.deps.pipelineId,
      ...(deliveredTo !== null && { 'bauta.lsn': String(deliveredTo) }),
    };
    const now = Date.now();
    const snapshot = {
      'snapshot-id': snapshotId,
      ...(parent && { 'parent-snapshot-id': parent['snapshot-id'] }),
      'sequence-number': seq,
      'timestamp-ms': now,
      'manifest-list': listPath,
      summary,
      'schema-id': schema['schema-id'],
    };
    const expired = this.expiring(name, m, now);
    const result = await this.deps.catalog.commit(
      this.bucket,
      this.ns,
      name,
      [{ type: 'assert-ref-snapshot-id', ref: 'main', 'snapshot-id': parent ? parent['snapshot-id'] : null }],
      [
        { action: 'add-snapshot', snapshot },
        { action: 'set-snapshot-ref', 'ref-name': 'main', type: 'branch', 'snapshot-id': snapshotId },
        ...(expired.length
          ? [{ action: 'remove-snapshots', 'snapshot-ids': expired.map((s) => s['snapshot-id']) }]
          : []),
      ],
    );
    await this.cleanUp(name, orphans, seq, expired, result.metadata);
  }

  /** Snapshots old enough to forget (at most once an hour per table; the newest are always kept). */
  private expiring(name: string, m: TableMetadata, now: number): Snapshot[] {
    const last = this.lastExpiry.get(name) ?? 0;
    if (now - last < 3_600_000) return [];
    this.lastExpiry.set(name, now);
    const keep = new Set(
      [...m.snapshots]
        .sort((a, b) => Number(b['sequence-number'] ?? 0) - Number(a['sequence-number'] ?? 0))
        .slice(0, KEEP_SNAPSHOTS)
        .map((s) => String(s['snapshot-id'])),
    );
    for (const r of Object.values(m.refs)) keep.add(String(r['snapshot-id']));
    const cutoff = now - this.cfg.snapshot_retention_hours * 3_600_000;
    return m.snapshots.filter((s) => !keep.has(String(s['snapshot-id'])) && s['timestamp-ms'] < cutoff);
  }

  /**
   * Delete files nothing needs any more: the manifest lists of expired snapshots, and merged-away
   * manifests once no kept snapshot still lists them. Only files pipelines wrote are touched.
   */
  private async cleanUp(name: string, merged: string[], seq: number, expired: Snapshot[], m: TableMetadata) {
    const { db, pipelineId, catalog } = this.deps;
    for (const p of merged)
      await db.query(
        `INSERT INTO bauta.pipeline_orphans (pipeline_id, bucket, name, release_seq) VALUES ($1, $2, $3, $4)
         ON CONFLICT (bucket, name) DO NOTHING`,
        [pipelineId, this.bucket, catalog.objectName(this.bucket, p), seq],
      );
    const gone = expired
      .map((s) => String(s['manifest-list'] ?? ''))
      .filter((p) => p.includes('/metadata/snap-bauta-'))
      .map((p) => catalog.objectName(this.bucket, p));
    const minSeq = Math.min(...m.snapshots.map((s) => Number(s['sequence-number'] ?? 0)));
    const free = (
      await db.query(
        `DELETE FROM bauta.pipeline_orphans WHERE bucket = $1 AND release_seq <= $2
           AND starts_with(name, $3) RETURNING name`,
        [this.bucket, minSeq, `${catalog.objectName(this.bucket, m.location)}/`],
      )
    ).rows.map((r) => r.name as string);
    const remove = [...gone, ...free];
    if (remove.length) await this.deps.engine.remove(this.claims, this.bucket, remove).catch(() => {});
    void name;
  }
}

function current(m: TableMetadata): Snapshot | undefined {
  return m.snapshots.find((s) => sameId(s['snapshot-id'], m['current-snapshot-id']));
}

// ---------------------------------------------------------------------------- BigQuery

/** BigQuery's type for a kind (JSON columns become JSON). */
export function bigQueryType(k: Kind, typeOid?: number): string {
  if (typeOid === OID.json || typeOid === OID.jsonb) return 'JSON';
  switch (k.t) {
    case 'boolean':
      return 'BOOL';
    case 'int':
    case 'long':
      return 'INT64';
    case 'float':
    case 'double':
      return 'FLOAT64';
    case 'decimal':
      return k.s <= 9 && k.p - k.s <= 29 ? 'NUMERIC' : 'BIGNUMERIC';
    case 'date':
      return 'DATE';
    case 'time':
      return 'TIME';
    case 'timestamp':
      return 'DATETIME';
    case 'timestamptz':
      return 'TIMESTAMP';
    case 'binary':
      return 'BYTES';
    default:
      return 'STRING';
  }
}

const RESERVED = /^(_TABLE_|_FILE_|_PARTITION|_ROW_TIMESTAMP|__ROOT__|_COLIDENTIFIER|_CHANGE_)/i;

/** Column names BigQuery accepts (letters, digits and _; unique ignoring case). */
export function bigQueryNames(names: string[]): string[] {
  const used = new Set<string>();
  return names.map((n) => {
    let s = n.replace(/[^A-Za-z0-9_]/g, '_');
    if (!/^[A-Za-z_]/.test(s)) s = `_${s}`;
    if (RESERVED.test(s)) s = `c${s}`;
    s = s.slice(0, 290);
    let out = s;
    for (let i = 2; used.has(out.toLowerCase()); i++) out = `${s}_${i}`;
    used.add(out.toLowerCase());
    return out;
  });
}

export const bigQueryTable = (rel: { schema: string; name: string }) =>
  `${rel.schema}_${rel.name}`.replace(/[^A-Za-z0-9_]/g, '_').slice(0, 1000);

/** A value in BigQuery's JSON form for its column type. */
function bigQueryValue(k: Kind, type: string, text: string | null | undefined): unknown {
  if (text === null || text === undefined) return null;
  if (type === 'JSON' || type === 'STRING') return text;
  const v = toValue(k, text);
  if (v === null) return null;
  switch (k.t) {
    case 'boolean':
      return v;
    case 'int':
      return v;
    case 'long':
      return String(v);
    case 'float':
    case 'double':
      return Number.isFinite(v as number) ? v : String(v);
    case 'decimal':
      return formatDecimal(v as bigint, k.s);
    case 'date':
      return formatDate(v as number);
    case 'time':
      return formatTime(v as bigint);
    case 'timestamp':
      return formatTimestamp(v as bigint, 'T');
    case 'timestamptz': {
      const s = formatTimestamp(v as bigint, 'T');
      return s && `${s}Z`;
    }
    case 'binary':
      return (v as Buffer).toString('base64');
    default:
      return text;
  }
}

export interface BigQueryUrls {
  api: string;
  token: string;
}

interface ServiceAccount {
  client_email: string;
  private_key: string;
  project_id?: string;
}

export function parseServiceAccount(raw: unknown): ServiceAccount {
  let v: unknown = raw;
  if (typeof raw === 'string')
    try {
      v = JSON.parse(raw);
    } catch {
      throw new Error('The service account key isn’t JSON');
    }
  const sa = v as Partial<ServiceAccount> & { type?: string };
  if (!sa || typeof sa.client_email !== 'string' || typeof sa.private_key !== 'string')
    throw new Error(
      'The service account key needs client_email and private_key (download it as JSON from Google Cloud)',
    );
  if (sa.type && sa.type !== 'service_account') throw new Error('That key isn’t a service account key');
  return { client_email: sa.client_email, private_key: sa.private_key, project_id: sa.project_id };
}

/** A BigQuery REST client authenticated as a service account. */
export class BigQueryClient {
  private token: { value: string; until: number } | null = null;
  constructor(
    private sa: ServiceAccount,
    private project: string,
    private urls: BigQueryUrls,
  ) {}

  private async accessToken() {
    if (this.token && this.token.until > Date.now() + 60_000) return this.token.value;
    const key = await importPKCS8(this.sa.private_key, 'RS256');
    const now = Math.floor(Date.now() / 1000);
    const assertion = await new SignJWT({ scope: 'https://www.googleapis.com/auth/bigquery' })
      .setProtectedHeader({ alg: 'RS256', typ: 'JWT' })
      .setIssuer(this.sa.client_email)
      .setAudience(this.urls.token)
      .setIssuedAt(now)
      .setExpirationTime(now + 3600)
      .sign(key);
    const r = await fetch(this.urls.token, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion }),
      signal: AbortSignal.timeout(20_000),
    });
    const j = (await r.json().catch(() => ({}))) as {
      access_token?: string;
      expires_in?: number;
      error_description?: string;
      error?: string;
    };
    if (!r.ok || !j.access_token)
      throw new Error(`Google refused the service account: ${j.error_description ?? j.error ?? r.status}`);
    this.token = { value: j.access_token, until: Date.now() + (j.expires_in ?? 3600) * 1000 };
    return j.access_token;
  }

  /** A BigQuery API call; 404 answers come back as null. */
  async call<T = any>(method: string, path: string, body?: unknown, ok404 = false): Promise<T | null> {
    const r = await fetch(`${this.urls.api}/bigquery/v2/projects/${encodeURIComponent(this.project)}${path}`, {
      method,
      headers: { authorization: `Bearer ${await this.accessToken()}`, 'content-type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(60_000),
    });
    if (r.status === 404 && ok404) return null;
    const j = (await r.json().catch(() => ({}))) as { error?: { message?: string } };
    if (!r.ok) {
      const e = new Error(`BigQuery: ${j.error?.message ?? `answered ${r.status}`}`) as Error & { status: number };
      e.status = r.status;
      throw e;
    }
    return j as T;
  }

  /** Make sure the dataset exists (creating it in `location`). */
  async dataset(dataset: string, location?: string) {
    if (await this.call('GET', `/datasets/${encodeURIComponent(dataset)}`, undefined, true)) return;
    await this.call('POST', '/datasets', {
      datasetReference: { projectId: this.project, datasetId: dataset },
      ...(location && { location }),
      description: 'Changes from BautaBase pipelines',
    }).catch((e: Error & { status?: number }) => {
      if (e.status !== 409) throw e;
    });
  }
}

export class BigQueryDestination extends ChangelogDestination {
  private client: BigQueryClient;
  private known = new Map<string, { names: string[]; types: string[]; kinds: Kind[] }>();

  constructor(
    private cfg: Extract<WarehouseConfig, { type: 'bigquery' }>,
    serviceAccount: string,
    urls: BigQueryUrls,
    source: () => pg.Client,
  ) {
    super(source, cfg.flush_interval_s);
    this.client = new BigQueryClient(parseServiceAccount(serviceAccount), cfg.project_id, urls);
  }

  private path(table: string) {
    return `/datasets/${encodeURIComponent(this.cfg.dataset)}/tables/${encodeURIComponent(table)}`;
  }

  protected async ensure(rel: Relation) {
    const key = relKey(rel);
    const names = bigQueryNames(rel.columns.map((c) => c.name));
    const kinds = rel.columns.map((c) => kindOf(c.typeOid, c.typmod));
    const types = rel.columns.map((c, i) => bigQueryType(kinds[i], c.typeOid));
    const have = this.known.get(key);
    if (
      have &&
      JSON.stringify(have.names) === JSON.stringify(names) &&
      JSON.stringify(have.types) === JSON.stringify(types)
    )
      return;
    await this.client.dataset(this.cfg.dataset, this.cfg.location);
    const table = `${bigQueryTable(rel)}_changelog`;
    const fields = [
      ...names.map((n, i) => ({ name: n, type: types[i], mode: 'NULLABLE', description: `${rel.columns[i].name}` })),
      { name: '_bauta_op', type: 'STRING', mode: 'REQUIRED', description: 'insert, update, delete, copy or truncate' },
      { name: '_bauta_lsn', type: 'INT64', mode: 'REQUIRED', description: 'The commit’s position in the source’s WAL' },
      { name: '_bauta_seq', type: 'INT64', mode: 'REQUIRED', description: 'The change’s position in its transaction' },
      { name: '_bauta_committed_at', type: 'TIMESTAMP', mode: 'NULLABLE', description: 'When the source committed it' },
    ];
    const existing = await this.client.call<{ schema?: { fields: { name: string; type: string; mode?: string }[] } }>(
      'GET',
      this.path(table),
      undefined,
      true,
    );
    let viewChanged = !existing;
    if (!existing) {
      const pk = rel.columns.map((c, i) => ({ c, i })).filter((x) => x.c.key);
      const clusterable = ['INT64', 'STRING', 'DATE', 'TIMESTAMP', 'DATETIME', 'BOOL', 'NUMERIC', 'BIGNUMERIC'];
      const cluster =
        pk.length <= 4 && pk.every((x) => clusterable.includes(types[x.i])) ? pk.map((x) => names[x.i]) : [];
      await this.client
        .call('POST', `/datasets/${encodeURIComponent(this.cfg.dataset)}/tables`, {
          tableReference: { projectId: this.cfg.project_id, datasetId: this.cfg.dataset, tableId: table },
          description: `Every change to ${key}, from the BautaBase pipeline`,
          schema: { fields },
          timePartitioning: { type: 'DAY', field: '_bauta_committed_at' },
          ...(cluster.length && { clustering: { fields: cluster } }),
        })
        .catch((e: Error & { status?: number }) => {
          if (e.status !== 409) throw e;
        });
    } else {
      const cur = existing.schema?.fields ?? [];
      const missing = fields.filter((f) => !cur.some((c) => c.name.toLowerCase() === f.name.toLowerCase()));
      for (const f of fields) {
        const c = cur.find((x) => x.name.toLowerCase() === f.name.toLowerCase());
        const norm = (t: string) => ({ INTEGER: 'INT64', FLOAT: 'FLOAT64', BOOLEAN: 'BOOL' })[t] ?? t;
        if (c && norm(c.type) !== f.type)
          throw new TableError(
            `${table}.${f.name} is ${c.type} in BigQuery but ${f.type} now: change it there or resync into another dataset`,
          );
      }
      if (missing.length) {
        await this.client.call('PATCH', this.path(table), {
          schema: { fields: [...cur, ...missing.map((f) => ({ ...f, mode: 'NULLABLE' }))] },
        });
        viewChanged = true;
      }
    }
    if (viewChanged || !have) await this.view(rel, table, names);
    this.known.set(key, { names, types, kinds });
  }

  /** The view of the current state: the latest row per key since the last truncate, without deletes. */
  private async view(rel: Relation, table: string, names: string[]) {
    const ref = `\`${this.cfg.project_id}.${this.cfg.dataset}.${table}\``;
    const keys = rel.columns.map((c, i) => (c.key ? `\`${names[i]}\`` : null)).filter(Boolean);
    const query = `SELECT * EXCEPT (_bauta_rank, _bauta_op, _bauta_seq) FROM (
  SELECT *, ROW_NUMBER() OVER (PARTITION BY ${keys.join(', ')} ORDER BY _bauta_lsn DESC, _bauta_seq DESC) AS _bauta_rank
  FROM ${ref}
  WHERE _bauta_op != 'truncate'
    AND _bauta_lsn > IFNULL((SELECT MAX(_bauta_lsn) FROM ${ref} WHERE _bauta_op = 'truncate'), -1)
)
WHERE _bauta_rank = 1 AND _bauta_op != 'delete'`;
    const viewId = bigQueryTable(rel);
    const body = {
      tableReference: { projectId: this.cfg.project_id, datasetId: this.cfg.dataset, tableId: viewId },
      description: `The current rows of ${relKey(rel)}, from ${table}`,
      view: { query, useLegacySql: false },
    };
    if (await this.client.call('GET', this.path(viewId), undefined, true))
      await this.client.call('PUT', this.path(viewId), body);
    else
      await this.client
        .call('POST', `/datasets/${encodeURIComponent(this.cfg.dataset)}/tables`, body)
        .catch((e: Error & { status?: number }) => {
          if (e.status !== 409) throw e;
        });
  }

  protected async write(rel: Relation, rows: ChangeRow[]) {
    await this.ensure(rel);
    const k = this.known.get(relKey(rel))!;
    const table = `${bigQueryTable(rel)}_changelog`;
    const json = rows.map((r) => {
      const o: Record<string, unknown> = {
        _bauta_op: r.op,
        _bauta_lsn: String(r.lsn),
        _bauta_seq: r.seq,
        _bauta_committed_at: `${formatTimestamp(r.at, 'T')}Z`,
      };
      if (r.values) k.names.forEach((n, i) => (o[n] = bigQueryValue(k.kinds[i], k.types[i], r.values![i])));
      return {
        // BigQuery drops a row sent again with the same id (best effort; the view also tolerates repeats).
        insertId:
          `${r.op}:${r.lsn}:${r.seq}:${r.op === 'copy' && r.values ? JSON.stringify(rel.columns.map((c, i) => (c.key ? r.values![i] : null))) : ''}`.slice(
            0,
            128,
          ),
        json: o,
      };
    });
    for (let i = 0; i < json.length; i += 500) {
      const res = await this.client.call<{
        insertErrors?: { index: number; errors: { message: string; reason: string }[] }[];
      }>('POST', `${this.path(table)}/insertAll`, {
        rows: json.slice(i, i + 500),
        skipInvalidRows: false,
        ignoreUnknownValues: false,
      });
      const bad = res?.insertErrors?.flatMap((e) => e.errors).find((e) => e.reason !== 'stopped');
      if (bad) throw new Error(`BigQuery refused a row of ${table}: ${bad.message}`);
    }
  }
}
