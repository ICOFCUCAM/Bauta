import { randomBytes } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import pg from 'pg';
import { SecretBox } from '../auth/mfa.js';
import { audit, requireService, type Ctx } from '../context.js';
import { ApiError } from '../rest/query.js';
import { qi } from '../schema/catalog.js';
import { post, signPayload, validateWebhookUrl } from '../webhooks/index.js';
import type { StorageEngine } from '../storage/engine.js';
import type { IcebergCatalog } from '../storage/iceberg.js';
import { Decoder, lsnValue, type Change, type Relation, type Transaction, type Tuple } from './pgoutput.js';
import {
  AnalyticsBucketDestination,
  BigQueryClient,
  BigQueryDestination,
  bigQueryTable,
  columnMapping,
  parseServiceAccount,
  TableError,
  type WarehouseConfig,
} from './warehouse.js';

/**
 * Pipelines (gap batch 8): copy a publication's tables to another PostgreSQL database or an HTTP
 * endpoint, then keep sending every change. Changes are read from a logical replication slot with
 * the built-in pgoutput plugin, delivered, and only then confirmed on the slot, so a restart or a
 * failed delivery never loses one (delivery is at least once; the destinations below are
 * idempotent or carry an idempotency key). One server runs each pipeline, chosen by an advisory lock.
 */

export interface PipelineRow {
  id: string;
  name: string;
  publication: string;
  destination: DestinationConfig;
  secret: string | null;
  slot_name: string;
  enabled: boolean;
  status: string;
  batch_size: number;
}

export type DestinationConfig =
  | {
      type: 'postgres';
      host: string;
      port: number;
      dbname: string;
      user: string;
      sslmode: 'disable' | 'prefer' | 'require' | 'verify-full';
      /** Where the copies go; empty keeps each table's own schema name. */
      schema?: string;
    }
  | { type: 'http'; url: string; headers?: Record<string, string> }
  | WarehouseConfig;

const isWarehouse = (d: DestinationConfig): d is WarehouseConfig =>
  d.type === 'analytics_bucket' || d.type === 'bigquery';

/** Text values of a row, in the relation's column order (undefined: unchanged, not sent). */
type Row = Tuple;

interface Destination {
  /** Make sure a table exists at the destination with these columns. */
  prepare(rel: Relation): Promise<void>;
  /** Rows of the initial copy, read just after the WAL was at `at.lsn`. */
  copy(rel: Relation, rows: Row[], at?: { lsn: string }): Promise<void>;
  /** The copy of a table is complete (flush anything held back). */
  copyDone?(rel: Relation): Promise<void>;
  /** Whole transactions, in commit order. */
  apply(txs: Transaction[], skip: Set<string>): Promise<void>;
  /** Empty the destination's copies (a full resync). */
  truncate?(rels: Relation[]): Promise<void>;
  close(): Promise<void>;
  /** Wait at least this long between deliveries (warehouses prefer fewer, larger batches). */
  flushMs?: number;
}

/** A table problem that sets the table aside instead of stopping the pipeline. */
const tableProblem = (e: unknown) => e instanceof TableError || /primary key/.test((e as Error).message);

/** Text forms warehouses can read unambiguously: times in UTC, ISO dates, hex bytea. */
const WAREHOUSE_SESSION = `SET TimeZone = 'UTC'; SET DateStyle = 'ISO, YMD'; SET bytea_output = 'hex'; SET extra_float_digits = 1`;

const relKey = (r: { schema: string; name: string }) => `${r.schema}.${r.name}`;

// ---------------------------------------------------------------------------- JSON values

const JSON_TYPES: Record<number, (s: string) => unknown> = {
  16: (s) => s === 't',
  21: Number,
  23: Number,
  700: Number,
  701: Number,
  114: (s) => JSON.parse(s),
  3802: (s) => JSON.parse(s),
};
/** A row as a JSON object: booleans, small integers, floats and JSON as such; everything else as text. */
function record(rel: Relation, t: Tuple | undefined, onlyKey = false) {
  if (!t) return undefined;
  const out: Record<string, unknown> = {};
  rel.columns.forEach((c, i) => {
    const v = t[i];
    if (v === undefined || (onlyKey && !c.key)) return;
    out[c.name] = v === null ? null : (JSON_TYPES[c.typeOid]?.(v) ?? v);
  });
  return out;
}

// ---------------------------------------------------------------------------- PostgreSQL destination

class PostgresDestination implements Destination {
  private client: pg.Client | null = null;
  /** Destination columns per table, to add ones the source gained. */
  private known = new Map<string, Set<string>>();

  constructor(
    private cfg: Extract<DestinationConfig, { type: 'postgres' }>,
    private password: string,
    private source: () => pg.Client,
  ) {}

  private async db() {
    if (this.client) return this.client;
    const c = new pg.Client({
      host: this.cfg.host,
      port: this.cfg.port,
      database: this.cfg.dbname,
      user: this.cfg.user,
      password: this.password || undefined,
      ssl:
        this.cfg.sslmode === 'require' || this.cfg.sslmode === 'verify-full'
          ? { rejectUnauthorized: this.cfg.sslmode === 'verify-full' }
          : false,
      application_name: 'bauta-pipeline',
      connectionTimeoutMillis: 15_000,
      statement_timeout: 120_000,
    });
    c.on('error', () => {});
    await c.connect();
    this.client = c;
    return c;
  }

  private target(rel: { schema: string; name: string }) {
    return `${qi(this.cfg.schema || rel.schema)}.${qi(rel.name)}`;
  }

  /** Column definitions from the source catalog; types from other schemas (enums, domains) become text. */
  private async columnTypes(rel: Relation) {
    const r = await this.source().query(
      `SELECT a.attname AS name,
              CASE WHEN tn.nspname = 'pg_catalog' THEN format_type(a.atttypid, a.atttypmod) ELSE 'text' END AS type,
              a.attnotnull AS not_null
         FROM pg_attribute a JOIN pg_type t ON t.oid = a.atttypid JOIN pg_namespace tn ON tn.oid = t.typnamespace
        WHERE a.attrelid = $1 AND a.attnum > 0 AND NOT a.attisdropped ORDER BY a.attnum`,
      [rel.oid],
    );
    return new Map(r.rows.map((x) => [x.name as string, x as { name: string; type: string; not_null: boolean }]));
  }

  async prepare(rel: Relation) {
    const key = relKey(rel);
    const have = this.known.get(key);
    if (have && rel.columns.every((c) => have.has(c.name))) return;
    const db = await this.db();
    const types = await this.columnTypes(rel);
    const pk = rel.columns.filter((c) => c.key).map((c) => qi(c.name));
    if (!pk.length) throw new Error(`${key} has no primary key, so its changes can't be applied by key`);
    await db.query(`CREATE SCHEMA IF NOT EXISTS ${qi(this.cfg.schema || rel.schema)}`);
    const defs = rel.columns.map((c) => {
      const t = types.get(c.name);
      return `${qi(c.name)} ${t?.type ?? 'text'}${c.key || t?.not_null ? ' NOT NULL' : ''}`;
    });
    await db.query(
      `CREATE TABLE IF NOT EXISTS ${this.target(rel)} (${defs.join(', ')}, PRIMARY KEY (${pk.join(', ')}))`,
    );
    // Columns added on the source since the table was created.
    for (const c of rel.columns)
      await db.query(
        `ALTER TABLE ${this.target(rel)} ADD COLUMN IF NOT EXISTS ${qi(c.name)} ${types.get(c.name)?.type ?? 'text'}`,
      );
    this.known.set(key, new Set(rel.columns.map((c) => c.name)));
  }

  private upsert(rel: Relation, t: Tuple): [string, unknown[]] {
    const cols = rel.columns.map((c, i) => ({ c, v: t[i] })).filter((x) => x.v !== undefined);
    const pk = rel.columns.filter((c) => c.key).map((c) => qi(c.name));
    const set = cols.filter((x) => !x.c.key).map((x) => `${qi(x.c.name)} = EXCLUDED.${qi(x.c.name)}`);
    return [
      `INSERT INTO ${this.target(rel)} (${cols.map((x) => qi(x.c.name)).join(', ')})
       VALUES (${cols.map((_, i) => `$${i + 1}`).join(', ')})
       ON CONFLICT (${pk.join(', ')}) DO ${set.length ? `UPDATE SET ${set.join(', ')}` : 'NOTHING'}`,
      cols.map((x) => x.v),
    ];
  }

  private remove(rel: Relation, t: Tuple): [string, unknown[]] {
    const keys = rel.columns.map((c, i) => ({ c, v: t[i] })).filter((x) => x.c.key);
    return [
      `DELETE FROM ${this.target(rel)} WHERE ${keys.map((x, i) => `${qi(x.c.name)} = $${i + 1}`).join(' AND ')}`,
      keys.map((x) => x.v),
    ];
  }

  async copy(rel: Relation, rows: Row[]) {
    const db = await this.db();
    await db.query('BEGIN');
    try {
      for (const r of rows) await db.query(...this.upsert(rel, r));
      await db.query('COMMIT');
    } catch (e) {
      await db.query('ROLLBACK').catch(() => {});
      throw e;
    }
  }

  async apply(txs: Transaction[], skip: Set<string>) {
    for (const t of txs)
      for (const ch of t.changes)
        if (ch.op === 'truncate') for (const r of ch.relations) await this.prepare(r);
        else if (!skip.has(relKey(ch.relation))) await this.prepare(ch.relation);
    const db = await this.db();
    await db.query('BEGIN');
    try {
      for (const t of txs)
        for (const ch of t.changes) {
          if (ch.op === 'truncate') {
            const rels = ch.relations.filter((r) => !skip.has(relKey(r)));
            if (rels.length) await db.query(`TRUNCATE ${rels.map((r) => this.target(r)).join(', ')}`);
            continue;
          }
          if (skip.has(relKey(ch.relation))) continue;
          if (ch.op === 'insert') await db.query(...this.upsert(ch.relation, ch.new));
          else if (ch.op === 'delete') await db.query(...this.remove(ch.relation, ch.old));
          else {
            // A changed key arrives with the old key: remove the row under its old key first.
            if (ch.old) await db.query(...this.remove(ch.relation, ch.old));
            await db.query(...this.upsert(ch.relation, ch.new));
          }
        }
      await db.query('COMMIT');
    } catch (e) {
      await db.query('ROLLBACK').catch(() => {});
      throw e;
    }
  }

  async truncate(rels: Relation[]) {
    const db = await this.db();
    for (const r of rels) await db.query(`TRUNCATE ${this.target(r)}`).catch(() => {});
  }

  async close() {
    await this.client?.end().catch(() => {});
    this.client = null;
  }
}

// ---------------------------------------------------------------------------- HTTP destination

class HttpDestination implements Destination {
  constructor(
    private pipeline: { id: string; name: string },
    private cfg: Extract<DestinationConfig, { type: 'http' }>,
    private secret: string,
    private allowPrivate: boolean,
  ) {}

  private async send(payload: Record<string, unknown>, idempotencyKey: string) {
    const t = Math.floor(Date.now() / 1000);
    const body = JSON.stringify({ pipeline: this.pipeline.name, ...payload });
    const r = await post(
      this.cfg.url,
      body,
      {
        ...this.cfg.headers,
        'user-agent': 'Bauta-Pipelines/1',
        'x-bauta-pipeline': this.pipeline.name,
        'x-bauta-idempotency-key': idempotencyKey,
        'x-bauta-signature': `t=${t},v1=${signPayload(this.secret, t, body)}`,
      },
      this.allowPrivate,
      30_000,
    );
    if (r.status < 200 || r.status >= 300) throw new Error(`The endpoint answered ${r.status}`);
  }

  async prepare() {}

  async copy(rel: Relation, rows: Row[]) {
    if (!rows.length) return;
    const first = record(rel, rows[0], true);
    await this.send(
      { snapshot: { schema: rel.schema, table: rel.name, rows: rows.map((r) => record(rel, r)) } },
      `${this.pipeline.id}:copy:${relKey(rel)}:${JSON.stringify(first)}`,
    );
  }

  async apply(txs: Transaction[], skip: Set<string>) {
    const out = txs.map((t) => ({
      xid: t.xid,
      commit_lsn: t.commitLsn,
      commit_time: t.commitTime.toISOString(),
      changes: t.changes.flatMap((ch): Record<string, unknown>[] => {
        if (ch.op === 'truncate')
          return [{ op: 'truncate', tables: ch.relations.filter((r) => !skip.has(relKey(r))).map(relKey) }];
        if (skip.has(relKey(ch.relation))) return [];
        const base = { op: ch.op, schema: ch.relation.schema, table: ch.relation.name };
        if (ch.op === 'insert') return [{ ...base, record: record(ch.relation, ch.new) }];
        if (ch.op === 'delete') return [{ ...base, old_record: record(ch.relation, ch.old, ch.oldIsKey) }];
        const unchanged = ch.relation.columns.filter((_, i) => ch.new[i] === undefined).map((c) => c.name);
        return [
          {
            ...base,
            record: record(ch.relation, ch.new),
            ...(ch.old && { old_record: record(ch.relation, ch.old, ch.oldIsKey) }),
            ...(unchanged.length && { unchanged_columns: unchanged }),
          },
        ];
      }),
    }));
    await this.send({ transactions: out }, `${this.pipeline.id}:${txs[txs.length - 1].endLsn}`);
  }

  async close() {}
}

// ---------------------------------------------------------------------------- the worker

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** A source table as a relation, from the catalog (the same shape pgoutput sends). */
async function sourceRelation(c: pg.Client, schema: string, name: string): Promise<Relation | null> {
  const r = await c.query(
    `SELECT c.oid, a.attname AS name, a.atttypid AS type, a.atttypmod AS typmod,
            coalesce(a.attnum = ANY (i.indkey), false) AS key
       FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
       JOIN pg_attribute a ON a.attrelid = c.oid AND a.attnum > 0 AND NOT a.attisdropped
       LEFT JOIN pg_index i ON i.indrelid = c.oid AND i.indisprimary
      WHERE n.nspname = $1 AND c.relname = $2 ORDER BY a.attnum`,
    [schema, name],
  );
  if (!r.rowCount) return null;
  return {
    oid: r.rows[0].oid,
    schema,
    name,
    replicaIdentity: 'd',
    columns: r.rows.map((x) => ({ name: x.name, key: x.key, typeOid: x.type, typmod: x.typmod })),
  };
}
const COPY_CHUNK = 1000;

class Worker {
  private source!: pg.Client;
  private stopped = false;
  private dest: Destination | null = null;
  private decoder = new Decoder();
  private failures = 0;
  readonly done: Promise<void>;
  private wakeUp: () => void = () => {};

  constructor(
    private m: PipelineManager,
    readonly id: string,
    onLocked: (ok: boolean) => void,
  ) {
    this.done = this.main(onLocked);
  }

  wake() {
    this.wakeUp();
  }

  async stop() {
    this.stopped = true;
    this.wakeUp();
    await this.done;
  }

  private async log(level: 'info' | 'warn' | 'error', message: string, event: string, data?: Record<string, unknown>) {
    await this.m.log(this.id, level, message, event, data);
  }

  private lastStatus: string | null = null;

  private async main(onLocked: (ok: boolean) => void) {
    this.source = new pg.Client({ connectionString: this.m.ctx.cfg.databaseUrl, application_name: 'bauta-pipeline' });
    this.source.on('error', () => {});
    try {
      await this.source.connect();
      const lock = await this.source.query(`SELECT pg_try_advisory_lock(hashtext('bauta_pipeline:' || $1)) AS ok`, [
        this.id,
      ]);
      onLocked(lock.rows[0].ok === true);
      if (!lock.rows[0].ok) return;
      this.m.event(this.id, 'info', 'pipeline.started', 'Started on this server');
      await this.loop();
      this.m.event(this.id, 'info', 'pipeline.stopped', 'Stopped on this server');
    } catch {
      onLocked(false);
    } finally {
      await this.dest?.close();
      await this.source.end().catch(() => {});
    }
  }

  private async row(): Promise<PipelineRow | undefined> {
    return (await this.m.ctx.db.query(`SELECT * FROM bauta.pipelines WHERE id = $1`, [this.id])).rows[0];
  }

  private async setStatus(status: string, error: string | null = null) {
    if (status !== this.lastStatus) {
      this.m.event(this.id, status === 'retrying' ? 'warn' : 'info', 'pipeline.status', `Now ${status}`, {
        status,
        from: this.lastStatus,
      });
      this.lastStatus = status;
    }
    await this.m.ctx.db.query(
      `UPDATE bauta.pipelines SET status = $2, last_error = $3, updated_at = now()
        WHERE id = $1 AND (status IS DISTINCT FROM $2 OR last_error IS DISTINCT FROM $3)`,
      [this.id, status, error],
    );
  }

  private async loop() {
    while (!this.stopped) {
      const p = await this.row();
      if (!p || !p.enabled) return;
      let busy = false;
      try {
        if (!this.dest) {
          if (isWarehouse(p.destination)) await this.source.query(WAREHOUSE_SESSION);
          this.dest = this.m.destination(p, () => this.source);
        }
        await this.ensureSlot(p);
        await this.syncTables(p);
        busy = await this.stream(p);
        const copying = await this.copy();
        busy ||= copying;
        await this.setStatus(copying ? 'copying' : 'streaming');
        if (this.failures)
          await this.log('info', 'Delivering again', 'pipeline.recovered', { attempts: this.failures });
        this.failures = 0;
      } catch (e) {
        this.failures++;
        const msg = (e as Error).message.slice(0, 1000);
        await this.setStatus('retrying', msg);
        const wait = Math.min(300_000, 1000 * 2 ** Math.min(this.failures, 9));
        // Every attempt is in the logs explorer; the pipeline's own log keeps the first and every tenth.
        if (this.failures === 1 || this.failures % 10 === 0)
          await this.log('error', msg, 'pipeline.error', { attempt: this.failures, retry_in_ms: wait });
        else this.m.event(this.id, 'error', 'pipeline.error', msg, { attempt: this.failures, retry_in_ms: wait });
        await this.dest?.close();
        this.dest = null;
        await this.idle(wait);
        continue;
      }
      if (!busy) await this.idle(Math.max(this.m.pollMs, this.dest?.flushMs ?? 0));
    }
  }

  private idle(ms: number) {
    return new Promise<void>((resolve) => {
      const t = setTimeout(resolve, ms);
      this.wakeUp = () => {
        clearTimeout(t);
        resolve();
      };
    });
  }

  private async ensureSlot(p: PipelineRow) {
    const has = await this.source.query(`SELECT 1 FROM pg_replication_slots WHERE slot_name = $1`, [p.slot_name]);
    if (has.rowCount) return;
    await this.source.query(`SELECT pg_create_logical_replication_slot($1, 'pgoutput')`, [p.slot_name]);
    // Everything is copied again from here: changes from now on are in the slot.
    await this.m.ctx.db.query(
      `UPDATE bauta.pipeline_tables SET state = 'copying', rows_copied = 0, error = NULL, updated_at = now() WHERE pipeline_id = $1`,
      [this.id],
    );
    await this.log('info', `Created replication slot ${p.slot_name}`, 'pipeline.slot_created', { slot: p.slot_name });
  }

  /** The publication's tables, as pipeline tables: new ones are copied, removed ones forgotten. */
  private async syncTables(p: PipelineRow) {
    const pub = await this.source.query(
      `SELECT schemaname AS schema, tablename AS name FROM pg_publication_tables WHERE pubname = $1`,
      [p.publication],
    );
    const have = await this.m.ctx.db.query(
      `SELECT schema_name AS schema, table_name AS name FROM bauta.pipeline_tables WHERE pipeline_id = $1`,
      [this.id],
    );
    const want = new Set(pub.rows.map(relKey));
    const got = new Set(have.rows.map(relKey));
    for (const t of pub.rows)
      if (!got.has(relKey(t))) {
        await this.m.ctx.db.query(
          `INSERT INTO bauta.pipeline_tables (pipeline_id, schema_name, table_name) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING`,
          [this.id, t.schema, t.name],
        );
        await this.log('info', `Copying ${relKey(t)}`, 'pipeline.copy_started', { table: relKey(t) });
      }
    for (const t of have.rows)
      if (!want.has(relKey(t)))
        await this.m.ctx.db.query(
          `DELETE FROM bauta.pipeline_tables WHERE pipeline_id = $1 AND schema_name = $2 AND table_name = $3`,
          [this.id, t.schema, t.name],
        );
  }

  /** Tables whose changes aren't sent (they failed to set up at the destination). */
  private async skipped() {
    const r = await this.m.ctx.db.query(
      `SELECT schema_name AS schema, table_name AS name FROM bauta.pipeline_tables WHERE pipeline_id = $1 AND state = 'error'`,
      [this.id],
    );
    return new Set(r.rows.map(relKey));
  }

  /** Deliver the next batch of committed transactions; true when there may be more right away. */
  private async stream(p: PipelineRow): Promise<boolean> {
    const started = performance.now();
    const upto = (await this.source.query(`SELECT pg_current_wal_insert_lsn()::text AS l`)).rows[0].l as string;
    const r = await this.source.query({
      text: `SELECT lsn::text, data FROM pg_logical_slot_peek_binary_changes($1, $2::pg_lsn, $3,
               'proto_version', '1', 'publication_names', $4)`,
      values: [p.slot_name, upto, p.batch_size, p.publication],
    });
    const txs: Transaction[] = [];
    for (const row of r.rows) {
      const t = this.decoder.push(row.data as Buffer);
      if (t) txs.push(t);
    }
    const changes = txs.reduce((n, t) => n + t.changes.length, 0);
    if (txs.length) {
      // A table that can't be set up at the destination is skipped (and reported) rather than
      // holding back every other table.
      const skip = await this.skipped();
      for (const t of txs)
        for (const ch of t.changes)
          for (const rel of ch.op === 'truncate' ? ch.relations : [ch.relation])
            if (!skip.has(relKey(rel)))
              try {
                await this.dest!.prepare(rel);
              } catch (e) {
                if (!tableProblem(e)) throw e;
                skip.add(relKey(rel));
                await this.markError(rel, (e as Error).message);
              }
      if (changes) {
        await this.dest!.apply(txs, skip);
        await this.tableMetrics(txs, skip);
      }
    }
    // Everything up to `upto` was decoded unless the batch filled up.
    const full = changes >= p.batch_size;
    const target = full ? txs[txs.length - 1]?.endLsn : upto;
    if (target) {
      const conf = (
        await this.source.query(
          `SELECT confirmed_flush_lsn::text AS c FROM pg_replication_slots WHERE slot_name = $1`,
          [p.slot_name],
        )
      ).rows[0]?.c as string | undefined;
      if (!conf || lsnValue(target) > lsnValue(conf))
        await this.source.query(`SELECT pg_replication_slot_advance($1, $2::pg_lsn)`, [p.slot_name, target]);
    }
    if (changes) {
      await this.m.ctx.db.query(
        `UPDATE bauta.pipelines SET changes_delivered = changes_delivered + $2, last_delivery_at = now(), last_lsn = $3::pg_lsn
          WHERE id = $1`,
        [this.id, changes, txs[txs.length - 1].endLsn],
      );
      const ms = Math.round(performance.now() - started);
      this.m.event(
        this.id,
        'info',
        'pipeline.batch',
        `Delivered ${changes} change${changes === 1 ? '' : 's'} in ${txs.length} transaction${txs.length === 1 ? '' : 's'}`,
        { changes, transactions: txs.length, lsn: txs[txs.length - 1].endLsn },
        ms,
      );
    }
    return full;
  }

  /** Per-table counts and lag for a delivered batch. */
  private async tableMetrics(txs: Transaction[], skip: Set<string>) {
    const per = new Map<
      string,
      { schema: string; name: string; i: number; u: number; d: number; t: number; at: Date }
    >();
    const bump = (rel: { schema: string; name: string }, op: 'i' | 'u' | 'd' | 't', at: Date) => {
      const k = relKey(rel);
      if (skip.has(k)) return;
      const x = per.get(k) ?? { schema: rel.schema, name: rel.name, i: 0, u: 0, d: 0, t: 0, at };
      x[op]++;
      if (at > x.at) x.at = at;
      per.set(k, x);
    };
    for (const t of txs)
      for (const ch of t.changes)
        if (ch.op === 'truncate') for (const r of ch.relations) bump(r, 't', t.commitTime);
        else bump(ch.relation, ch.op === 'insert' ? 'i' : ch.op === 'update' ? 'u' : 'd', t.commitTime);
    for (const x of per.values())
      await this.m.ctx.db.query(
        `UPDATE bauta.pipeline_tables SET inserts = inserts + $4, updates = updates + $5, deletes = deletes + $6,
                truncates = truncates + $7, last_commit_at = greatest(last_commit_at, $8), last_delivered_at = now(),
                lag_ms = greatest(0, (extract(epoch FROM now() - $8::timestamptz) * 1000)::bigint)
          WHERE pipeline_id = $1 AND schema_name = $2 AND table_name = $3`,
        [this.id, x.schema, x.name, x.i, x.u, x.d, x.t, x.at],
      );
  }

  private async markError(rel: { schema: string; name: string }, error: string) {
    await this.m.ctx.db.query(
      `UPDATE bauta.pipeline_tables SET state = 'error', error = $4, updated_at = now()
        WHERE pipeline_id = $1 AND schema_name = $2 AND table_name = $3`,
      [this.id, rel.schema, rel.name, error.slice(0, 500)],
    );
    await this.log('warn', `${relKey(rel)}: ${error}`, 'pipeline.table_error', { table: relKey(rel) });
  }

  private relation(schema: string, name: string) {
    return sourceRelation(this.source, schema, name);
  }

  /** Copy the next table waiting for it, in chunks by primary key; true while any remains. */
  private async copy(): Promise<boolean> {
    const next = (
      await this.m.ctx.db.query(
        `SELECT schema_name AS schema, table_name AS name FROM bauta.pipeline_tables
          WHERE pipeline_id = $1 AND state = 'copying' ORDER BY schema_name, table_name LIMIT 1`,
        [this.id],
      )
    ).rows[0];
    if (!next) return false;
    const rel = await this.relation(next.schema, next.name);
    if (!rel) {
      await this.markError(next, 'The table no longer exists');
      return true;
    }
    const keys = rel.columns.filter((c) => c.key);
    try {
      if (!keys.length) throw new Error('The table has no primary key, so its changes can’t be applied by key');
      await this.dest!.prepare(rel);
    } catch (e) {
      if (!tableProblem(e)) throw e;
      await this.markError(rel, (e as Error).message);
      return true;
    }
    const cols = rel.columns.map((c) => `${qi(c.name)}::text`).join(', ');
    const order = keys.map((c) => `t.${qi(c.name)}`).join(', ');
    let after: (string | null | undefined)[] | null = null;
    let copied = 0;
    while (!this.stopped) {
      const keyIdx = rel.columns.map((c, i) => (c.key ? i : -1)).filter((i) => i >= 0);
      const where: string = after ? `WHERE (${order}) > (${keys.map((_, i) => `$${i + 1}`).join(', ')})` : '';
      // Read before the rows: a change committed after this point sorts after the copied row.
      const lsn = (await this.source.query(`SELECT pg_current_wal_insert_lsn()::text AS l`)).rows[0].l as string;
      const r = await this.source.query({
        text: `SELECT ${cols} FROM ${qi(rel.schema)}.${qi(rel.name)} AS t ${where} ORDER BY ${order} LIMIT ${COPY_CHUNK}`,
        values: after ?? [],
        rowMode: 'array',
      });
      if (r.rows.length) await this.dest!.copy(rel, r.rows as Row[], { lsn });
      copied += r.rows.length;
      await this.m.ctx.db.query(
        `UPDATE bauta.pipeline_tables SET rows_copied = $4, updated_at = now()
          WHERE pipeline_id = $1 AND schema_name = $2 AND table_name = $3`,
        [this.id, rel.schema, rel.name, copied],
      );
      if (r.rows.length < COPY_CHUNK) break;
      const last = r.rows[r.rows.length - 1] as Row;
      after = keyIdx.map((i) => last[i]);
    }
    if (this.stopped) return true;
    await this.dest!.copyDone?.(rel);
    await this.m.ctx.db.query(
      `UPDATE bauta.pipeline_tables SET state = 'ready', updated_at = now()
        WHERE pipeline_id = $1 AND schema_name = $2 AND table_name = $3 AND state = 'copying'`,
      [this.id, rel.schema, rel.name],
    );
    await this.log('info', `Copied ${copied} row${copied === 1 ? '' : 's'} of ${relKey(rel)}`, 'pipeline.copy_done', {
      table: relKey(rel),
      rows: copied,
    });
    return true;
  }
}

// ---------------------------------------------------------------------------- the manager

export class PipelineManager {
  private workers = new Map<string, Worker>();
  private timer: NodeJS.Timeout | undefined;
  private box: SecretBox;
  private stopped = false;
  private syncing: Promise<void> | null = null;
  /** How often an idle pipeline looks for new changes. */
  pollMs = 1000;

  constructor(
    readonly ctx: Ctx,
    /** For analytics bucket destinations. */
    readonly storage?: { catalog: IcebergCatalog; engine: StorageEngine },
  ) {
    this.box = new SecretBox(ctx.cfg.jwtSecret, 'pipeline-destination-secrets');
  }

  /** Where BigQuery and Google's token endpoint are (tests point these at stand-ins). */
  bigQueryUrls() {
    return { api: this.ctx.cfg.bigqueryApiUrl, token: this.ctx.cfg.googleTokenUrl };
  }

  seal(s: string) {
    return this.box.seal(Buffer.from(s, 'utf8'));
  }

  destination(p: PipelineRow, source: () => pg.Client): Destination {
    const secret = p.secret ? this.box.open(p.secret).toString('utf8') : '';
    const d = p.destination;
    if (d.type === 'postgres') return new PostgresDestination(d, secret, source);
    if (d.type === 'analytics_bucket') {
      if (!this.storage) throw new Error('Analytics buckets aren’t available on this server');
      return new AnalyticsBucketDestination(d, { ...this.storage, db: this.ctx.db, pipelineId: p.id }, source);
    }
    if (d.type === 'bigquery') return new BigQueryDestination(d, secret, this.bigQueryUrls(), source);
    return new HttpDestination(p, d, secret, this.ctx.cfg.webhooks.allowPrivateNetworks);
  }

  /** Pipeline names by id, for log entries. */
  private names = new Map<string, string>();

  remember(id: string, name: string) {
    this.names.set(id, name);
  }

  /**
   * An event in the unified log (service "pipelines"): starts and stops, status changes, batches,
   * copies, errors and retries. It shows in the logs explorer and as pipeline_logs in SQL over logs.
   */
  event(
    id: string,
    level: 'info' | 'warn' | 'error',
    event: string,
    message: string,
    data: Record<string, unknown> = {},
    duration_ms?: number,
  ) {
    this.ctx.telemetry?.log({
      service: 'pipelines',
      level,
      event,
      message: message.slice(0, 2000),
      ...(duration_ms !== undefined ? { duration_ms } : {}),
      data: { pipeline: this.names.get(id) ?? null, pipeline_id: id, ...data },
    });
  }

  async log(
    id: string,
    level: 'info' | 'warn' | 'error',
    message: string,
    event = 'pipeline.log',
    data?: Record<string, unknown>,
  ) {
    this.event(id, level, event, message, data);
    await this.ctx.db
      .query(`INSERT INTO bauta.pipeline_log (pipeline_id, level, message) VALUES ($1, $2, $3)`, [
        id,
        level,
        message.slice(0, 2000),
      ])
      .catch(() => {});
  }

  start() {
    const tick = () => {
      if (this.stopped) return;
      void this.sync().finally(() => {
        if (!this.stopped) this.timer = setTimeout(tick, 5000);
      });
    };
    tick();
  }

  /** Start workers for enabled pipelines this server can lock; stop ones that were disabled. */
  sync(): Promise<void> {
    this.syncing ??= (async () => {
      try {
        const rows = (await this.ctx.db.query(`SELECT id, name, enabled FROM bauta.pipelines`)).rows as {
          id: string;
          name: string;
          enabled: boolean;
        }[];
        for (const r of rows) this.names.set(r.id, r.name);
        const enabled = new Set(rows.filter((r) => r.enabled).map((r) => r.id));
        for (const [id, w] of this.workers)
          if (!enabled.has(id)) {
            await w.stop();
            this.workers.delete(id);
          }
        for (const id of enabled) {
          if (this.workers.has(id) || this.stopped) continue;
          const locked = await new Promise<boolean>((resolve) => {
            const w = new Worker(this, id, resolve);
            this.workers.set(id, w);
            void w.done.then(() => {
              if (this.workers.get(id) === w) this.workers.delete(id);
            });
          });
          if (!locked) this.workers.delete(id);
        }
        // Keep the log short.
        await this.ctx.db.query(
          `DELETE FROM bauta.pipeline_log l WHERE id < (SELECT min(id) FROM (SELECT id FROM bauta.pipeline_log
             WHERE pipeline_id = l.pipeline_id ORDER BY id DESC LIMIT 500) x)`,
        );
      } catch {
        // the next tick tries again
      } finally {
        this.syncing = null;
      }
    })();
    return this.syncing;
  }

  wake(id?: string) {
    if (id) this.workers.get(id)?.wake();
    else for (const w of this.workers.values()) w.wake();
  }

  /** Stop this server's worker for a pipeline (before dropping its slot). */
  async release(id: string) {
    const w = this.workers.get(id);
    if (w) {
      await w.stop();
      this.workers.delete(id);
    }
  }

  running(id: string) {
    return this.workers.has(id);
  }

  /** For a resync: empty the destination's copies of the pipeline's tables. */
  async truncate(id: string) {
    const p = (await this.ctx.db.query(`SELECT * FROM bauta.pipelines WHERE id = $1`, [id])).rows[0] as PipelineRow;
    const src = new pg.Client({ connectionString: this.ctx.cfg.databaseUrl });
    src.on('error', () => {});
    await src.connect();
    if (isWarehouse(p.destination)) await src.query(WAREHOUSE_SESSION);
    const dest = this.destination(p, () => src);
    try {
      const t = await this.ctx.db.query(
        `SELECT schema_name, table_name FROM bauta.pipeline_tables WHERE pipeline_id = $1`,
        [id],
      );
      const rels: Relation[] = [];
      for (const x of t.rows) {
        const r = await sourceRelation(src, x.schema_name, x.table_name);
        if (r) rels.push(r);
      }
      await dest.truncate?.(rels);
    } finally {
      await dest.close();
      await src.end().catch(() => {});
    }
  }

  async stop() {
    this.stopped = true;
    clearTimeout(this.timer);
    await this.syncing;
    await Promise.all([...this.workers.values()].map((w) => w.stop()));
    this.workers.clear();
  }
}

// ---------------------------------------------------------------------------- routes

const NAME = /^[a-z0-9][a-z0-9_-]{0,62}$/;

function bounded(v: unknown, dflt: number, min: number, max: number, what: string) {
  if (v === undefined || v === null || v === '') return dflt;
  const n = Number(v);
  if (!Number.isInteger(n) || n < min || n > max) throw new ApiError(400, `${what} must be ${min} to ${max}`);
  return n;
}

/** Where a pipeline sends to, in a line. */
function describe(d: DestinationConfig) {
  switch (d.type) {
    case 'http':
      return d.url;
    case 'postgres':
      return `${d.host}/${d.dbname}`;
    case 'analytics_bucket':
      return `analytics bucket ${d.bucket} (namespace ${d.namespace})`;
    case 'bigquery':
      return `BigQuery ${d.project_id}.${d.dataset}`;
  }
}
const SCHEMA = /^[a-z_][a-z0-9_]{0,62}$/;

export function pipelineRoutes(app: FastifyInstance, ctx: Ctx, m: PipelineManager) {
  const { db } = ctx;

  async function requirements() {
    const r = (
      await db.query(
        `SELECT current_setting('wal_level') AS wal_level,
                current_setting('max_replication_slots')::int AS max_slots,
                (SELECT count(*)::int FROM pg_replication_slots) AS slots_used,
                (SELECT rolreplication OR rolsuper FROM pg_roles WHERE rolname = current_user) AS can_replicate,
                coalesce((SELECT json_agg(json_build_object('name', p.pubname, 'all_tables', p.puballtables,
                   'tables', (SELECT count(*)::int FROM pg_publication_tables t WHERE t.pubname = p.pubname)) ORDER BY p.pubname)
                   FROM pg_publication p), '[]') AS publications`,
      )
    ).rows[0];
    const problems: string[] = [];
    if (r.wal_level !== 'logical')
      problems.push(
        `The database's wal_level is ${r.wal_level}; pipelines need logical (set wal_level = logical in postgresql.conf, or ALTER SYSTEM SET wal_level = logical, then restart PostgreSQL).`,
      );
    if (!r.can_replicate)
      problems.push(
        `The database login this server uses needs the REPLICATION attribute (ALTER ROLE ... WITH REPLICATION).`,
      );
    if (r.slots_used >= r.max_slots)
      problems.push(`All ${r.max_slots} replication slots are in use; raise max_replication_slots.`);
    return { ...r, ready: problems.length === 0, problems };
  }

  const summary = `SELECT p.id, p.name, p.publication, p.destination, p.enabled, p.status, p.last_error, p.batch_size,
            p.changes_delivered, p.last_delivery_at, p.last_lsn::text, p.created_at, p.created_by, p.slot_name,
            s.active AS slot_active, s.wal_status,
            pg_wal_lsn_diff(pg_current_wal_lsn(), s.confirmed_flush_lsn)::bigint AS lag_bytes,
            (SELECT count(*)::int FROM bauta.pipeline_tables t WHERE t.pipeline_id = p.id) AS tables,
            (SELECT count(*)::int FROM bauta.pipeline_tables t WHERE t.pipeline_id = p.id AND t.state = 'copying') AS tables_copying,
            (SELECT count(*)::int FROM bauta.pipeline_tables t WHERE t.pipeline_id = p.id AND t.state = 'error') AS tables_failed
       FROM bauta.pipelines p LEFT JOIN pg_replication_slots s ON s.slot_name = p.slot_name`;
  const shape = (r: Record<string, any>): Record<string, any> => ({
    ...r,
    lag_bytes: r.lag_bytes === null ? null : Number(r.lag_bytes),
    changes_delivered: Number(r.changes_delivered),
  });

  async function one(id: string) {
    if (!/^[0-9a-f-]{36}$/i.test(id)) throw new ApiError(404, 'No such pipeline', 'pipeline_not_found');
    const r = (await db.query(`${summary} WHERE p.id = $1`, [id])).rows[0];
    if (!r) throw new ApiError(404, 'No such pipeline', 'pipeline_not_found');
    return shape(r);
  }

  app.get('/admin/v1/pipelines/requirements', async (req) => {
    await requireService(ctx, req);
    return requirements();
  });

  app.get('/admin/v1/pipelines', async (req) => {
    await requireService(ctx, req);
    return (await db.query(`${summary} ORDER BY p.name`)).rows.map(shape);
  });

  app.post('/admin/v1/pipelines', async (req, reply) => {
    const c = await requireService(ctx, req);
    const b = (req.body ?? {}) as {
      name?: string;
      publication?: string;
      batch_size?: number;
      destination?: Record<string, unknown>;
    };
    const name = String(b.name ?? '');
    if (!NAME.test(name)) throw new ApiError(400, 'name: lowercase letters, digits, - and _');
    const reqs = await requirements();
    if (!reqs.ready) throw new ApiError(409, reqs.problems.join(' '), 'pipelines_unavailable');
    const pub = String(b.publication ?? '');
    if (!reqs.publications.some((x: { name: string }) => x.name === pub))
      throw new ApiError(400, `No publication named ${pub}; create one under Database → Publications first`);
    const batch = b.batch_size === undefined ? 1000 : Number(b.batch_size);
    if (!Number.isInteger(batch) || batch < 1 || batch > 50_000)
      throw new ApiError(400, 'batch_size must be 1 to 50000');
    const d = b.destination ?? {};
    let destination: DestinationConfig;
    let secret: string;
    let revealSecret: string | undefined;
    if (d.type === 'postgres') {
      const host = String(d.host ?? '').trim();
      const dbname = String(d.dbname ?? '').trim();
      const user = String(d.user ?? '').trim();
      if (!host || !dbname || !user) throw new ApiError(400, 'host, dbname and user are required');
      const port = d.port === undefined || d.port === '' ? 5432 : Number(d.port);
      if (!Number.isInteger(port) || port < 1 || port > 65535) throw new ApiError(400, 'Invalid port');
      const sslmode = String(d.sslmode ?? 'prefer');
      if (!['disable', 'prefer', 'require', 'verify-full'].includes(sslmode))
        throw new ApiError(400, 'Invalid sslmode');
      const schema = String(d.schema ?? '').trim();
      if (schema && !SCHEMA.test(schema)) throw new ApiError(400, 'schema: lowercase letters, digits and _');
      destination = {
        type: 'postgres',
        host,
        port,
        dbname,
        user,
        sslmode: sslmode as 'prefer',
        ...(schema && { schema }),
      };
      // Copying a database's tables onto themselves would loop forever.
      const self = new URL(ctx.cfg.databaseUrl);
      const sameDb =
        ['localhost', '127.0.0.1', '::1', self.hostname].includes(host) &&
        port === Number(self.port || 5432) &&
        dbname === decodeURIComponent(self.pathname.slice(1));
      if (sameDb) {
        const pubTables = (
          await db.query(`SELECT DISTINCT schemaname FROM pg_publication_tables WHERE pubname = $1`, [pub])
        ).rows.map((r) => r.schemaname as string);
        if (!schema || pubTables.includes(schema) || reqs.publications.find((x: any) => x.name === pub)?.all_tables)
          throw new ApiError(400, 'The destination is this database: choose another schema, outside the publication');
      }
      secret = String(d.password ?? '');
      // Check the destination now, so a typo is caught before anything is created.
      const probe = new pg.Client({
        host,
        port,
        database: dbname,
        user,
        password: secret || undefined,
        ssl:
          sslmode === 'require' || sslmode === 'verify-full'
            ? { rejectUnauthorized: sslmode === 'verify-full' }
            : false,
        connectionTimeoutMillis: 10_000,
      });
      probe.on('error', () => {});
      try {
        await probe.connect();
        await probe.query('SELECT 1');
      } catch (e) {
        throw new ApiError(400, `Can't connect to the destination: ${(e as Error).message}`, 'destination_unreachable');
      } finally {
        await probe.end().catch(() => {});
      }
    } else if (d.type === 'http') {
      const url = validateWebhookUrl(d.url, ctx.cfg.webhooks.allowPrivateNetworks, ctx.cfg.env === 'production');
      const headers = (d.headers && typeof d.headers === 'object' ? d.headers : {}) as Record<string, unknown>;
      for (const [k, v] of Object.entries(headers))
        if (!/^[A-Za-z0-9-]{1,64}$/.test(k) || typeof v !== 'string' || /^(x-bauta-|host$|content-)/i.test(k))
          throw new ApiError(400, `Invalid header ${k}`);
      destination = { type: 'http', url, headers: headers as Record<string, string> };
      secret = `pps_${randomBytes(24).toString('base64url')}`;
      revealSecret = secret;
    } else if (d.type === 'analytics_bucket') {
      if (!m.storage) throw new ApiError(400, 'Analytics buckets aren’t available on this server');
      const bucket = String(d.bucket ?? '').trim();
      try {
        await m.storage.catalog.warehouse(bucket);
      } catch {
        throw new ApiError(400, `No analytics bucket named ${bucket}; create one under Storage → Analytics buckets`);
      }
      const namespace = String(d.namespace ?? '').trim() || name.replace(/-/g, '_');
      if (!SCHEMA.test(namespace)) throw new ApiError(400, 'namespace: lowercase letters, digits and _');
      destination = {
        type: 'analytics_bucket',
        bucket,
        namespace,
        flush_interval_s: bounded(d.flush_interval_s, 10, 0, 3600, 'flush_interval_s'),
        snapshot_retention_hours: bounded(d.snapshot_retention_hours, 24, 1, 8760, 'snapshot_retention_hours'),
      };
      secret = '';
    } else if (d.type === 'bigquery') {
      let sa;
      try {
        sa = parseServiceAccount(d.service_account);
      } catch (e) {
        throw new ApiError(400, (e as Error).message);
      }
      const project = String(d.project_id ?? sa.project_id ?? '').trim();
      if (!/^([a-z][a-z0-9.-]*:)?[a-z][a-z0-9-]{4,28}[a-z0-9]$/.test(project))
        throw new ApiError(400, 'project_id: a Google Cloud project id');
      const dataset = String(d.dataset ?? '').trim() || name.replace(/-/g, '_');
      if (!/^[A-Za-z0-9_]{1,1024}$/.test(dataset)) throw new ApiError(400, 'dataset: letters, digits and _');
      const location = String(d.location ?? '').trim();
      if (location && !/^[A-Za-z0-9-]{1,64}$/.test(location)) throw new ApiError(400, 'Invalid location');
      destination = {
        type: 'bigquery',
        project_id: project,
        dataset,
        ...(location && { location }),
        client_email: sa.client_email,
        flush_interval_s: bounded(d.flush_interval_s, 5, 0, 3600, 'flush_interval_s'),
      };
      secret = typeof d.service_account === 'string' ? d.service_account : JSON.stringify(d.service_account);
      // Check the key and the dataset now (creating the dataset if it's new).
      try {
        await new BigQueryClient(sa, project, m.bigQueryUrls()).dataset(dataset, location || undefined);
      } catch (e) {
        throw new ApiError(400, `Can't reach BigQuery: ${(e as Error).message}`, 'destination_unreachable');
      }
    } else throw new ApiError(400, 'destination.type must be postgres, http, analytics_bucket or bigquery');

    const id = (
      await db
        .query(
          `INSERT INTO bauta.pipelines (name, publication, destination, secret, slot_name, batch_size, created_by)
           VALUES ($1, $2, $3, $4, 'bauta_pipe_' || substr(md5(random()::text), 1, 16), $5, $6) RETURNING id`,
          [name, pub, destination, secret ? m.seal(secret) : null, batch, req.adminActor?.label ?? c.role ?? null],
        )
        .catch((e) => {
          if ((e as { code?: string }).code === '23505') throw new ApiError(409, 'A pipeline with that name exists');
          throw e;
        })
    ).rows[0].id as string;
    m.remember(id, name);
    await m.log(id, 'info', `Created: ${pub} → ${describe(destination)}`, 'pipeline.created', {
      publication: pub,
      destination: destination.type,
    });
    await audit(ctx, req, c, 'pipeline.create', name, { publication: pub, destination: destination.type });
    void m.sync();
    return reply.code(201).send({ ...(await one(id)), ...(revealSecret && { signing_secret: revealSecret }) });
  });

  app.get('/admin/v1/pipelines/:id', async (req) => {
    await requireService(ctx, req);
    const p = await one((req.params as { id: string }).id);
    const [tables, log] = await Promise.all([
      db.query(
        `SELECT schema_name AS schema, table_name AS name, state, rows_copied::bigint AS rows_copied, error, updated_at,
                inserts, updates, deletes, truncates, last_commit_at, last_delivered_at, lag_ms
           FROM bauta.pipeline_tables WHERE pipeline_id = $1 ORDER BY 1, 2`,
        [p.id],
      ),
      db.query(`SELECT at, level, message FROM bauta.pipeline_log WHERE pipeline_id = $1 ORDER BY id DESC LIMIT 100`, [
        p.id,
      ]),
    ]);
    const d = p.destination as DestinationConfig;
    const mapping = isWarehouse(d) ? await warehouseMapping(d, tables.rows) : undefined;
    return {
      ...p,
      tables: tables.rows.map((t) => ({
        ...t,
        rows_copied: Number(t.rows_copied),
        inserts: Number(t.inserts),
        updates: Number(t.updates),
        deletes: Number(t.deletes),
        truncates: Number(t.truncates),
        lag_ms: t.lag_ms === null ? null : Number(t.lag_ms),
        ...(mapping && { destination: mapping.get(`${t.schema}.${t.name}`) }),
      })),
      log: log.rows,
    };
  });

  /** For warehouses: where each table goes and what each column becomes. */
  async function warehouseMapping(d: WarehouseConfig, tables: { schema: string; name: string }[]) {
    const out = new Map<string, unknown>();
    for (const t of tables) {
      const cols = await db.query(
        `SELECT a.attname AS name, a.atttypid::int AS type_oid, a.atttypmod AS typmod,
                format_type(a.atttypid, a.atttypmod) AS source_type
           FROM pg_attribute a JOIN pg_class c ON c.oid = a.attrelid JOIN pg_namespace n ON n.oid = c.relnamespace
          WHERE n.nspname = $1 AND c.relname = $2 AND a.attnum > 0 AND NOT a.attisdropped ORDER BY a.attnum`,
        [t.schema, t.name],
      );
      const columns = columnMapping(
        d.type,
        cols.rows.map((c) => ({ name: c.name, typeOid: c.type_oid, typmod: c.typmod, sourceType: c.source_type })),
      );
      out.set(`${t.schema}.${t.name}`, {
        ...(d.type === 'bigquery'
          ? {
              changelog: `${d.project_id}.${d.dataset}.${bigQueryTable(t)}_changelog`,
              current: `${d.project_id}.${d.dataset}.${bigQueryTable(t)}`,
            }
          : { changelog: `${d.namespace}.${AnalyticsBucketDestination.tableName(t)}` }),
        columns,
      });
    }
    return out;
  }

  const setEnabled = (enabled: boolean) => async (req: any) => {
    const c = await requireService(ctx, req);
    const p = await one(req.params.id);
    await db.query(
      `UPDATE bauta.pipelines SET enabled = $2, status = CASE WHEN $2 THEN 'starting' ELSE 'paused' END,
              last_error = NULL, updated_at = now() WHERE id = $1`,
      [p.id, enabled],
    );
    await m.log(
      p.id,
      'info',
      enabled ? 'Resumed' : 'Paused: changes wait in the replication slot',
      enabled ? 'pipeline.resumed' : 'pipeline.paused',
    );
    await audit(ctx, req, c, enabled ? 'pipeline.resume' : 'pipeline.pause', p.name);
    if (!enabled) await m.release(p.id);
    await m.sync();
    return one(p.id);
  };
  app.post('/admin/v1/pipelines/:id/pause', setEnabled(false));
  app.post('/admin/v1/pipelines/:id/resume', setEnabled(true));

  /** Start again from a fresh copy: drop the slot, copy every table again, then stream. */
  app.post('/admin/v1/pipelines/:id/resync', async (req) => {
    const c = await requireService(ctx, req);
    const p = await one((req.params as { id: string }).id);
    const truncate = (req.body as { truncate?: unknown } | undefined)?.truncate === true;
    await db.query(`UPDATE bauta.pipelines SET enabled = false WHERE id = $1`, [p.id]);
    await m.release(p.id);
    await dropSlot(p.slot_name);
    if (truncate) await m.truncate(p.id);
    await db.query(
      `UPDATE bauta.pipelines SET enabled = true, status = 'starting', last_error = NULL, updated_at = now() WHERE id = $1`,
      [p.id],
    );
    await m.log(
      p.id,
      'info',
      truncate ? 'Resync requested: emptied the destination’s copies' : 'Resync requested',
      'pipeline.resync',
      { truncate },
    );
    await audit(ctx, req, c, 'pipeline.resync', p.name, { truncate });
    await m.sync();
    return one(p.id);
  });

  async function dropSlot(slot: string) {
    for (let i = 0; i < 20; i++) {
      const s = (await db.query(`SELECT active FROM pg_replication_slots WHERE slot_name = $1`, [slot])).rows[0];
      if (!s) return;
      if (!s.active) {
        await db.query(`SELECT pg_drop_replication_slot($1)`, [slot]);
        return;
      }
      await sleep(250);
    }
    throw new ApiError(409, 'The pipeline is still running on another server; try again in a moment');
  }

  app.delete('/admin/v1/pipelines/:id', async (req, reply) => {
    const c = await requireService(ctx, req);
    const p = await one((req.params as { id: string }).id);
    await db.query(`UPDATE bauta.pipelines SET enabled = false WHERE id = $1`, [p.id]);
    await m.release(p.id);
    await dropSlot(p.slot_name);
    await db.query(`DELETE FROM bauta.pipelines WHERE id = $1`, [p.id]);
    await audit(ctx, req, c, 'pipeline.delete', p.name);
    return reply.code(204).send();
  });
}

export type { Change };
