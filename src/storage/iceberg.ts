import { randomUUID } from 'node:crypto';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type pg from 'pg';
import { audit, requireService, type Ctx } from '../context.js';
import type { Claims, Database } from '../db/index.js';
import { ApiError } from '../rest/query.js';
import type { StorageEngine } from './engine.js';
import { S3_PREFIX } from './s3-api.js';

/**
 * Analytics buckets (gap batch 8): an Apache Iceberg REST catalog over a private bucket.
 *
 * Engines (DuckDB, Spark, Trino, PyIceberg, Snowflake...) connect to the catalog at
 * `/storage/v1/iceberg` with a secret key, use the bucket's name as the warehouse, and read and
 * write the data files through BautaBase's S3 API with an S3 access key. BautaBase keeps the namespaces
 * and each table's current metadata, applies commits atomically (checking the commit's
 * requirements), and writes every metadata version as a file in the bucket.
 *
 * Implemented from the Iceberg REST catalog specification: config, namespaces (list, create, load,
 * exists, drop, update properties), tables (list, create, staged create, load, exists, commit,
 * drop, purge, rename).
 */

type Json = Record<string, unknown>;
/** Snapshot ids are 64-bit: those beyond 2^53 are kept as BigInt so they never change. */
type SnapshotId = number | bigint;

/** JSON.parse that keeps integers too large for a double exact (as BigInt). */
export function parseExact(text: string): unknown {
  return JSON.parse(text, (_k, v, c?: { source?: string }) =>
    typeof v === 'number' && !Number.isSafeInteger(v) && /^-?\d+$/.test(c?.source ?? '') ? BigInt(c!.source!) : v,
  );
}

/** JSON.stringify that writes BigInts as plain JSON numbers. */
export function stringifyExact(v: unknown): string {
  const raw = (JSON as unknown as { rawJSON(s: string): unknown }).rawJSON;
  return JSON.stringify(v, (_k, x) => (typeof x === 'bigint' ? raw(x.toString()) : x));
}

const isId = (v: unknown): v is SnapshotId => typeof v === 'bigint' || (typeof v === 'number' && Number.isInteger(v));
/** Same snapshot id, whether held as a number or a BigInt. */
const sameId = (a: unknown, b: unknown) => isId(a) && isId(b) && BigInt(a) === BigInt(b);
type Field = Json & { id: number; name: string; type: unknown; required?: boolean };
type Schema = Json & { 'schema-id': number; fields: Field[]; 'identifier-field-ids'?: number[] };
type Spec = Json & { 'spec-id': number; fields: (Json & { 'source-id': number; 'field-id': number })[] };
type Order = Json & { 'order-id': number; fields: (Json & { 'source-id': number })[] };
type Snapshot = Json & { 'snapshot-id': SnapshotId; 'sequence-number'?: number; 'timestamp-ms': number };
export type TableMetadata = Json & {
  'format-version': number;
  'table-uuid': string;
  location: string;
  'last-sequence-number': number;
  'last-updated-ms': number;
  'last-column-id': number;
  'current-schema-id': number;
  schemas: Schema[];
  'default-spec-id': number;
  'partition-specs': Spec[];
  'last-partition-id': number;
  'default-sort-order-id': number;
  'sort-orders': Order[];
  properties: Record<string, string>;
  'current-snapshot-id'?: SnapshotId | null;
  refs: Record<string, Json & { 'snapshot-id': SnapshotId; type: string }>;
  snapshots: Snapshot[];
  'snapshot-log': { 'timestamp-ms': number; 'snapshot-id': SnapshotId }[];
  'metadata-log': { 'timestamp-ms': number; 'metadata-file': string }[];
  statistics: (Json & { 'snapshot-id': SnapshotId })[];
  'partition-statistics': (Json & { 'snapshot-id': SnapshotId })[];
};

/** An error in the catalog's format: `{"error": {"message", "type", "code"}}`. */
export class IcebergError extends Error {
  constructor(
    readonly code: number,
    readonly type: string,
    message: string,
  ) {
    super(message);
  }
}

const SEP = '\x1f';
const NAME_RE = /^[^\x00-\x1f/]{1,255}$/;

function parseNamespace(v: string): string[] {
  const parts = v.split(SEP);
  if (!parts.length || parts.length > 8 || parts.some((p) => !NAME_RE.test(p)))
    throw new IcebergError(400, 'BadRequestException', `Invalid namespace: ${JSON.stringify(parts)}`);
  return parts;
}

function checkNamespace(v: unknown): string[] {
  if (!Array.isArray(v) || !v.length || v.length > 8 || v.some((p) => typeof p !== 'string' || !NAME_RE.test(p)))
    throw new IcebergError(400, 'BadRequestException', 'namespace must be a list of 1 to 8 names');
  return v as string[];
}

function checkName(v: unknown, what = 'name'): string {
  if (typeof v !== 'string' || !NAME_RE.test(v))
    throw new IcebergError(400, 'BadRequestException', `Invalid ${what}: ${JSON.stringify(v)}`);
  return v;
}

const nsText = (ns: string[]) => ns.join('.');

// ---------------------------------------------------------------------------- metadata

/**
 * Give a new table's schema fresh field ids (1, 2, 3... in order), as catalogs do; returns the
 * schema and a map from the ids the client sent to the new ones.
 */
export function freshSchema(schema: Schema): { schema: Schema; ids: Map<number, number>; last: number } {
  let next = 0;
  const ids = new Map<number, number>();
  const assign = (old: unknown) => {
    const id = ++next;
    if (typeof old === 'number') ids.set(old, id);
    return id;
  };
  const type = (t: unknown): unknown => {
    if (typeof t === 'string') return t;
    const x = t as Json;
    if (x.type === 'struct') {
      // Assign this struct's own field ids first, then those inside them (breadth first, as Iceberg does).
      const fields = (x.fields as Field[]).map((f) => ({ ...f, id: assign(f.id) }));
      return { ...x, fields: fields.map((f) => ({ ...f, type: type(f.type) })) };
    }
    if (x.type === 'list') {
      const id = assign(x['element-id']);
      return { ...x, 'element-id': id, element: type(x.element) };
    }
    if (x.type === 'map') {
      const k = assign(x['key-id']);
      const v = assign(x['value-id']);
      return { ...x, 'key-id': k, 'value-id': v, key: type(x.key), value: type(x.value) };
    }
    throw new IcebergError(400, 'BadRequestException', `Unknown field type ${JSON.stringify(x.type)}`);
  };
  if (!schema || (schema as Json).type !== 'struct' || !Array.isArray(schema.fields))
    throw new IcebergError(400, 'BadRequestException', 'schema must be a struct with fields');
  const out = type(schema) as Schema;
  return {
    schema: {
      ...out,
      'schema-id': 0,
      'identifier-field-ids': (schema['identifier-field-ids'] ?? []).map((i) => ids.get(i) ?? i),
    },
    ids,
    last: next,
  };
}

/** The highest field id used anywhere in a schema. */
function maxFieldId(t: unknown): number {
  if (typeof t !== 'object' || t === null) return 0;
  const x = t as Json;
  let m = 0;
  if (Array.isArray(x.fields)) for (const f of x.fields as Field[]) m = Math.max(m, f.id ?? 0, maxFieldId(f.type));
  if (x.type === 'list') m = Math.max(m, Number(x['element-id']) || 0, maxFieldId(x.element));
  if (x.type === 'map')
    m = Math.max(m, Number(x['key-id']) || 0, Number(x['value-id']) || 0, maxFieldId(x.key), maxFieldId(x.value));
  return m;
}

/** Metadata for a new table (format version 2), from a create-table request. */
export function newTableMetadata(req: Json, location: string, now = Date.now()): TableMetadata {
  const { schema, ids, last } = freshSchema(req.schema as Schema);
  const remap = (id: number) => {
    const n = ids.get(id);
    if (n === undefined) throw new IcebergError(400, 'BadRequestException', `Unknown source field id ${id}`);
    return n;
  };
  const specIn = req['partition-spec'] as Spec | undefined;
  let partitionId = 999;
  const spec: Spec = {
    'spec-id': 0,
    fields: (specIn?.fields ?? []).map((f) => ({
      ...f,
      'source-id': remap(f['source-id']),
      'field-id': ++partitionId,
    })),
  };
  const orderIn = req['write-order'] as Order | undefined;
  const orderFields = (orderIn?.fields ?? []).map((f) => ({ ...f, 'source-id': remap(f['source-id']) }));
  const order: Order = { 'order-id': orderFields.length ? 1 : 0, fields: orderFields };
  const formatVersion = Number((req.properties as Json | undefined)?.['format-version'] ?? 2);
  const properties = { ...((req.properties as Record<string, string>) ?? {}) };
  delete properties['format-version'];
  return {
    'format-version': formatVersion === 1 ? 1 : 2,
    'table-uuid': randomUUID(),
    location,
    'last-sequence-number': 0,
    'last-updated-ms': now,
    'last-column-id': last,
    'current-schema-id': 0,
    schemas: [schema],
    'default-spec-id': 0,
    'partition-specs': [spec],
    'last-partition-id': partitionId,
    'default-sort-order-id': order['order-id'],
    'sort-orders': order['order-id'] ? [{ 'order-id': 0, fields: [] }, order] : [order],
    properties,
    'current-snapshot-id': null,
    refs: {},
    snapshots: [],
    'snapshot-log': [],
    'metadata-log': [],
    statistics: [],
    'partition-statistics': [],
  };
}

const fail = (m: string) => new IcebergError(409, 'CommitFailedException', m);

/** Check a commit's requirements against the table as it is now (undefined: no table yet). */
export function checkRequirements(meta: TableMetadata | undefined, requirements: Json[]) {
  for (const r of requirements) {
    if (r.type === 'assert-create') {
      if (meta) throw new IcebergError(409, 'CommitFailedException', 'Requirement failed: the table already exists');
      continue;
    }
    if (!meta) throw new IcebergError(404, 'NoSuchTableException', 'The table does not exist');
    switch (r.type) {
      case 'assert-table-uuid':
        if (r.uuid !== meta['table-uuid']) throw fail('Requirement failed: the table UUID does not match');
        break;
      case 'assert-ref-snapshot-id': {
        const ref = meta.refs[String(r.ref)];
        const want = r['snapshot-id'] ?? null;
        if (want === null ? ref !== undefined : !sameId(ref?.['snapshot-id'], want))
          throw fail(`Requirement failed: ref ${String(r.ref)} has changed`);
        break;
      }
      case 'assert-last-assigned-field-id':
        if (r['last-assigned-field-id'] !== meta['last-column-id'])
          throw fail('Requirement failed: last assigned field id has changed');
        break;
      case 'assert-current-schema-id':
        if (r['current-schema-id'] !== meta['current-schema-id'])
          throw fail('Requirement failed: current schema has changed');
        break;
      case 'assert-last-assigned-partition-id':
        if (r['last-assigned-partition-id'] !== meta['last-partition-id'])
          throw fail('Requirement failed: last assigned partition id has changed');
        break;
      case 'assert-default-spec-id':
        if (r['default-spec-id'] !== meta['default-spec-id'])
          throw fail('Requirement failed: default partition spec has changed');
        break;
      case 'assert-default-sort-order-id':
        if (r['default-sort-order-id'] !== meta['default-sort-order-id'])
          throw fail('Requirement failed: default sort order has changed');
        break;
      default:
        throw new IcebergError(400, 'BadRequestException', `Unknown requirement ${String(r.type)}`);
    }
  }
}

/** Apply a commit's updates to (a copy of) the metadata. */
export function applyUpdates(input: TableMetadata, updates: Json[], now = Date.now()): TableMetadata {
  const m: TableMetadata = structuredClone(input);
  let lastSchema: number | undefined;
  let lastSpec: number | undefined;
  let lastOrder: number | undefined;
  for (const u of updates) {
    switch (u.action) {
      case 'assign-uuid':
        if (typeof u.uuid !== 'string') throw new IcebergError(400, 'BadRequestException', 'uuid is required');
        m['table-uuid'] = u.uuid;
        break;
      case 'upgrade-format-version': {
        const v = Number(u['format-version']);
        if (v < m['format-version'] || v > 3)
          throw new IcebergError(400, 'BadRequestException', `Cannot change the format version to ${v}`);
        m['format-version'] = v;
        break;
      }
      case 'add-schema': {
        const s = u.schema as Schema;
        if (!s || !Array.isArray(s.fields)) throw new IcebergError(400, 'BadRequestException', 'schema is required');
        const { 'schema-id': _ignored, ...body } = s;
        void _ignored;
        const same = m.schemas.find((x) => {
          const { 'schema-id': _id, ...rest } = x;
          void _id;
          return JSON.stringify(rest) === JSON.stringify(body);
        });
        if (same) lastSchema = same['schema-id'];
        else {
          const id = Math.max(-1, ...m.schemas.map((x) => x['schema-id'])) + 1;
          m.schemas.push({ ...s, 'schema-id': id });
          lastSchema = id;
        }
        m['last-column-id'] = Math.max(m['last-column-id'], Number(u['last-column-id'] ?? 0), maxFieldId(s));
        break;
      }
      case 'set-current-schema': {
        const id = u['schema-id'] === -1 ? lastSchema : Number(u['schema-id']);
        if (id === undefined || !m.schemas.some((x) => x['schema-id'] === id))
          throw new IcebergError(400, 'BadRequestException', `No schema with id ${String(u['schema-id'])}`);
        m['current-schema-id'] = id;
        break;
      }
      case 'add-spec': {
        const s = u.spec as Spec;
        if (!s || !Array.isArray(s.fields)) throw new IcebergError(400, 'BadRequestException', 'spec is required');
        const id = Math.max(-1, ...m['partition-specs'].map((x) => x['spec-id'])) + 1;
        m['partition-specs'].push({ ...s, 'spec-id': id });
        m['last-partition-id'] = Math.max(m['last-partition-id'], ...s.fields.map((f) => f['field-id']));
        lastSpec = id;
        break;
      }
      case 'set-default-spec': {
        const id = u['spec-id'] === -1 ? lastSpec : Number(u['spec-id']);
        if (id === undefined || !m['partition-specs'].some((x) => x['spec-id'] === id))
          throw new IcebergError(400, 'BadRequestException', `No partition spec with id ${String(u['spec-id'])}`);
        m['default-spec-id'] = id;
        break;
      }
      case 'add-sort-order': {
        const o = u['sort-order'] as Order;
        if (!o || !Array.isArray(o.fields))
          throw new IcebergError(400, 'BadRequestException', 'sort-order is required');
        const id = o.fields.length ? Math.max(0, ...m['sort-orders'].map((x) => x['order-id'])) + 1 : 0;
        if (!m['sort-orders'].some((x) => x['order-id'] === id)) m['sort-orders'].push({ ...o, 'order-id': id });
        lastOrder = id;
        break;
      }
      case 'set-default-sort-order': {
        const id = u['sort-order-id'] === -1 ? lastOrder : Number(u['sort-order-id']);
        if (id === undefined || !m['sort-orders'].some((x) => x['order-id'] === id))
          throw new IcebergError(400, 'BadRequestException', `No sort order with id ${String(u['sort-order-id'])}`);
        m['default-sort-order-id'] = id;
        break;
      }
      case 'add-snapshot': {
        const s = u.snapshot as Snapshot;
        if (!s || !isId(s['snapshot-id'])) throw new IcebergError(400, 'BadRequestException', 'snapshot is required');
        if (m.snapshots.some((x) => sameId(x['snapshot-id'], s['snapshot-id'])))
          throw fail(`Snapshot ${s['snapshot-id']} already exists`);
        if (m['format-version'] >= 2 && Number(s['sequence-number'] ?? 0) <= m['last-sequence-number'])
          throw fail('The snapshot’s sequence number is not newer than the table’s');
        m.snapshots.push(s);
        m['last-sequence-number'] = Math.max(m['last-sequence-number'], Number(s['sequence-number'] ?? 0));
        break;
      }
      case 'set-snapshot-ref': {
        const name = checkName(u['ref-name'], 'ref-name');
        const id = u['snapshot-id'];
        if (!isId(id) || !m.snapshots.some((x) => sameId(x['snapshot-id'], id)))
          throw new IcebergError(400, 'BadRequestException', `No snapshot with id ${id}`);
        const { action: _a, 'ref-name': _n, ...ref } = u;
        void _a;
        void _n;
        m.refs[name] = { ...(ref as Json), 'snapshot-id': id, type: String(u.type ?? 'branch') };
        if (name === 'main') {
          m['current-snapshot-id'] = id;
          const ts = m.snapshots.find((x) => sameId(x['snapshot-id'], id))!['timestamp-ms'];
          m['snapshot-log'].push({ 'timestamp-ms': ts, 'snapshot-id': id });
        }
        break;
      }
      case 'remove-snapshots': {
        const ids = new Set(((u['snapshot-ids'] as SnapshotId[]) ?? []).map(String));
        const gone = (x: { 'snapshot-id': SnapshotId }) => ids.has(String(x['snapshot-id']));
        m.snapshots = m.snapshots.filter((x) => !gone(x));
        m['snapshot-log'] = m['snapshot-log'].filter((x) => !gone(x));
        m.statistics = m.statistics.filter((x) => !gone(x));
        m['partition-statistics'] = m['partition-statistics'].filter((x) => !gone(x));
        for (const [k, r] of Object.entries(m.refs)) if (gone(r)) delete m.refs[k];
        if (
          m['current-snapshot-id'] !== null &&
          m['current-snapshot-id'] !== undefined &&
          ids.has(String(m['current-snapshot-id']))
        )
          m['current-snapshot-id'] = null;
        break;
      }
      case 'remove-snapshot-ref': {
        const name = String(u['ref-name']);
        delete m.refs[name];
        if (name === 'main') m['current-snapshot-id'] = null;
        break;
      }
      case 'set-location':
        if (typeof u.location !== 'string') throw new IcebergError(400, 'BadRequestException', 'location is required');
        m.location = u.location;
        break;
      case 'set-properties':
        for (const [k, v] of Object.entries((u.updates as Json) ?? {})) m.properties[k] = String(v);
        break;
      case 'remove-properties':
        for (const k of (u.removals as string[]) ?? []) delete m.properties[k];
        break;
      case 'set-statistics': {
        const st = u.statistics as Json & { 'snapshot-id': SnapshotId };
        m.statistics = m.statistics.filter((x) => !sameId(x['snapshot-id'], st['snapshot-id'])).concat(st);
        break;
      }
      case 'remove-statistics':
        m.statistics = m.statistics.filter((x) => !sameId(x['snapshot-id'], u['snapshot-id']));
        break;
      case 'set-partition-statistics': {
        const st = u['partition-statistics'] as Json & { 'snapshot-id': SnapshotId };
        m['partition-statistics'] = m['partition-statistics']
          .filter((x) => !sameId(x['snapshot-id'], st['snapshot-id']))
          .concat(st);
        break;
      }
      case 'remove-partition-statistics':
        m['partition-statistics'] = m['partition-statistics'].filter(
          (x) => !sameId(x['snapshot-id'], u['snapshot-id']),
        );
        break;
      case 'remove-partition-specs': {
        const ids = new Set((u['spec-ids'] as number[]) ?? []);
        if (ids.has(m['default-spec-id']))
          throw new IcebergError(400, 'BadRequestException', 'Cannot remove the default partition spec');
        m['partition-specs'] = m['partition-specs'].filter((x) => !ids.has(x['spec-id']));
        break;
      }
      case 'remove-schemas': {
        const ids = new Set((u['schema-ids'] as number[]) ?? []);
        if (ids.has(m['current-schema-id']))
          throw new IcebergError(400, 'BadRequestException', 'Cannot remove the current schema');
        m.schemas = m.schemas.filter((x) => !ids.has(x['schema-id']));
        break;
      }
      default:
        throw new IcebergError(400, 'BadRequestException', `Unknown update ${String(u.action)}`);
    }
  }
  m['last-updated-ms'] = now;
  return m;
}

// ---------------------------------------------------------------------------- catalog

export class IcebergCatalog {
  constructor(
    private ctx: Ctx,
    private engine: StorageEngine,
  ) {}

  private get db() {
    return this.ctx.db;
  }

  /** The analytics bucket a warehouse names (its id). */
  async warehouse(name: string) {
    const r = await this.db.query<{ id: string; type: string }>(`SELECT id, type FROM storage.buckets WHERE id = $1`, [
      name,
    ]);
    if (!r.rows[0] || r.rows[0].type !== 'ANALYTICS')
      throw new IcebergError(404, 'NoSuchWarehouseException', `No analytics bucket named ${name}`);
    return r.rows[0].id;
  }

  async listNamespaces(bucket: string, parent: string[] | null) {
    const r = await this.db.query<{ namespace: string[] }>(
      `SELECT namespace FROM bauta.iceberg_namespaces
        WHERE bucket = $1 AND ($2::text[] IS NULL OR (cardinality(namespace) = cardinality($2::text[]) + 1
              AND namespace[1:cardinality($2::text[])] = $2::text[]))
              AND ($2::text[] IS NOT NULL OR cardinality(namespace) = 1)
        ORDER BY namespace`,
      [bucket, parent],
    );
    if (parent && !r.rows.length) await this.namespace(bucket, parent);
    return r.rows.map((x) => x.namespace);
  }

  async namespace(bucket: string, ns: string[]) {
    const r = await this.db.query<{ properties: Record<string, string> }>(
      `SELECT properties FROM bauta.iceberg_namespaces WHERE bucket = $1 AND namespace = $2`,
      [bucket, ns],
    );
    if (!r.rows[0]) throw new IcebergError(404, 'NoSuchNamespaceException', `Namespace does not exist: ${nsText(ns)}`);
    return r.rows[0].properties;
  }

  async createNamespace(bucket: string, ns: string[], properties: Record<string, string>) {
    if (ns.length > 1) await this.namespace(bucket, ns.slice(0, -1));
    const r = await this.db.query(
      `INSERT INTO bauta.iceberg_namespaces (bucket, namespace, properties) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING`,
      [bucket, ns, properties],
    );
    if (!r.rowCount) throw new IcebergError(409, 'AlreadyExistsException', `Namespace already exists: ${nsText(ns)}`);
  }

  async dropNamespace(bucket: string, ns: string[]) {
    await this.namespace(bucket, ns);
    const busy = await this.db.query(
      `SELECT 1 FROM bauta.iceberg_tables WHERE bucket = $1 AND namespace = $2
       UNION ALL SELECT 1 FROM bauta.iceberg_namespaces WHERE bucket = $1 AND cardinality(namespace) > cardinality($2::text[])
         AND namespace[1:cardinality($2::text[])] = $2::text[] LIMIT 1`,
      [bucket, ns],
    );
    if (busy.rowCount)
      throw new IcebergError(409, 'NamespaceNotEmptyException', `Namespace is not empty: ${nsText(ns)}`);
    await this.db.query(`DELETE FROM bauta.iceberg_namespaces WHERE bucket = $1 AND namespace = $2`, [bucket, ns]);
  }

  async updateNamespace(bucket: string, ns: string[], removals: string[], updates: Record<string, string>) {
    const props = { ...(await this.namespace(bucket, ns)) };
    const removed: string[] = [];
    const missing: string[] = [];
    for (const k of removals) {
      if (k in props) {
        delete props[k];
        removed.push(k);
      } else missing.push(k);
    }
    for (const [k, v] of Object.entries(updates)) props[k] = String(v);
    await this.db.query(`UPDATE bauta.iceberg_namespaces SET properties = $3 WHERE bucket = $1 AND namespace = $2`, [
      bucket,
      ns,
      props,
    ]);
    return { updated: Object.keys(updates), removed, missing };
  }

  async listTables(bucket: string, ns: string[]) {
    await this.namespace(bucket, ns);
    const r = await this.db.query<{ name: string }>(
      `SELECT name FROM bauta.iceberg_tables WHERE bucket = $1 AND namespace = $2 ORDER BY name`,
      [bucket, ns],
    );
    return r.rows.map((x) => ({ namespace: ns, name: x.name }));
  }

  async table(bucket: string, ns: string[], name: string, c?: pg.PoolClient, lock = false) {
    const run = c ? c.query.bind(c) : this.db.query.bind(this.db);
    const r = await (run as Database['query'])<{ metadata_location: string; metadata: string }>(
      `SELECT metadata_location, metadata::text AS metadata FROM bauta.iceberg_tables
        WHERE bucket = $1 AND namespace = $2 AND name = $3${lock ? ' FOR UPDATE' : ''}`,
      [bucket, ns, name],
    );
    const row = r.rows[0];
    return row && { metadata_location: row.metadata_location, metadata: parseExact(row.metadata) as TableMetadata };
  }

  async loadTable(bucket: string, ns: string[], name: string) {
    const t = await this.table(bucket, ns, name);
    if (!t) {
      await this.namespace(bucket, ns);
      throw new IcebergError(404, 'NoSuchTableException', `Table does not exist: ${nsText(ns)}.${name}`);
    }
    return t;
  }

  /** Where a new table's files go: s3://bucket/ns/.../name-xxxxxxxx (unique, so a re-created table starts clean). */
  defaultLocation(bucket: string, ns: string[], name: string) {
    const safe = (s: string) => encodeURIComponent(s).replace(/%20/g, '_');
    return `s3://${bucket}/${ns.map(safe).join('/')}/${safe(name)}-${randomUUID().slice(0, 8)}`;
  }

  /** The object name for an s3:// location in the bucket; refuses locations outside it. */
  objectName(bucket: string, location: string) {
    const prefix = `s3://${bucket}/`;
    for (const p of [prefix, `s3a://${bucket}/`])
      if (location.startsWith(p)) return location.slice(p.length).replace(/^\/+/, '');
    throw new IcebergError(400, 'BadRequestException', `Table locations must be inside s3://${bucket}/`);
  }

  /** Write a metadata version into the bucket; returns its location. */
  async writeMetadata(bucket: string, meta: TableMetadata, version: number) {
    const name = `${this.objectName(bucket, meta.location)}/metadata/${String(version).padStart(5, '0')}-${randomUUID()}.metadata.json`;
    await this.engine.write({
      claims: { role: 'service_role' } as Claims,
      bucket,
      name,
      body: Buffer.from(stringifyExact(meta)),
      mime: 'application/json',
      upsert: false,
    });
    return `s3://${bucket}/${name}`;
  }

  /** Create a table (or, staged, only describe what it would be). */
  async createTable(bucket: string, ns: string[], req: Json) {
    await this.namespace(bucket, ns);
    const name = checkName(req.name);
    if (await this.table(bucket, ns, name))
      throw new IcebergError(409, 'AlreadyExistsException', `Table already exists: ${nsText(ns)}.${name}`);
    const location =
      typeof req.location === 'string' && req.location
        ? req.location.replace(/\/+$/, '')
        : this.defaultLocation(bucket, ns, name);
    this.objectName(bucket, location);
    const meta = newTableMetadata(req, location);
    if (req['stage-create'] === true) return { 'metadata-location': null, metadata: meta };
    const metadataLocation = await this.writeMetadata(bucket, meta, 0);
    const r = await this.db.query(
      `INSERT INTO bauta.iceberg_tables (bucket, namespace, name, metadata_location, metadata)
       VALUES ($1, $2, $3, $4, $5::jsonb) ON CONFLICT DO NOTHING`,
      [bucket, ns, name, metadataLocation, stringifyExact(meta)],
    );
    if (!r.rowCount)
      throw new IcebergError(409, 'AlreadyExistsException', `Table already exists: ${nsText(ns)}.${name}`);
    return { 'metadata-location': metadataLocation, metadata: meta };
  }

  /** Apply a commit: check its requirements and apply its updates atomically. */
  async commit(bucket: string, ns: string[], name: string, requirements: Json[], updates: Json[]) {
    await this.namespace(bucket, ns);
    const c = await this.db.pool.connect();
    try {
      await c.query('BEGIN');
      const current = await this.table(bucket, ns, name, c, true);
      checkRequirements(current?.metadata, requirements);
      let base: TableMetadata;
      if (current) base = current.metadata;
      else {
        // The second step of a staged create: the updates describe the whole table.
        base = {
          'format-version': 2,
          'table-uuid': randomUUID(),
          location: this.defaultLocation(bucket, ns, name),
          'last-sequence-number': 0,
          'last-updated-ms': Date.now(),
          'last-column-id': 0,
          'current-schema-id': -1,
          schemas: [],
          'default-spec-id': -1,
          'partition-specs': [],
          'last-partition-id': 999,
          'default-sort-order-id': -1,
          'sort-orders': [],
          properties: {},
          'current-snapshot-id': null,
          refs: {},
          snapshots: [],
          'snapshot-log': [],
          'metadata-log': [],
          statistics: [],
          'partition-statistics': [],
        };
      }
      const next = applyUpdates(base, updates);
      if (
        !current &&
        (next['current-schema-id'] < 0 || next['default-spec-id'] < 0 || next['default-sort-order-id'] < 0)
      )
        throw new IcebergError(400, 'BadRequestException', 'A staged create must set the schema, spec and sort order');
      this.objectName(bucket, next.location);
      // write.metadata.previous-versions-max: how many earlier versions the log keeps (Iceberg's property).
      const keep = Math.max(1, Number(next.properties['write.metadata.previous-versions-max']) || 100);
      let dropped: string[] = [];
      if (current) {
        const log = [
          ...base['metadata-log'],
          { 'timestamp-ms': base['last-updated-ms'], 'metadata-file': current.metadata_location },
        ];
        next['metadata-log'] = log.slice(-keep);
        dropped = log.slice(0, Math.max(0, log.length - keep)).map((x) => x['metadata-file']);
      }
      const version = next['metadata-log'].length;
      const location = await this.writeMetadata(bucket, next, version);
      if (current)
        await c.query(
          `UPDATE bauta.iceberg_tables SET metadata_location = $4, metadata = $5::jsonb, updated_at = now()
            WHERE bucket = $1 AND namespace = $2 AND name = $3`,
          [bucket, ns, name, location, stringifyExact(next)],
        );
      else
        await c.query(
          `INSERT INTO bauta.iceberg_tables (bucket, namespace, name, metadata_location, metadata)
           VALUES ($1, $2, $3, $4, $5::jsonb)`,
          [bucket, ns, name, location, stringifyExact(next)],
        );
      await c.query('COMMIT');
      // write.metadata.delete-after-commit.enabled: delete the versions that fell out of the log.
      if (next.properties['write.metadata.delete-after-commit.enabled'] === 'true' && dropped.length) {
        const prefix = `${this.objectName(bucket, next.location)}/metadata/`;
        const names = dropped
          .map((f) => {
            try {
              return this.objectName(bucket, f);
            } catch {
              return '';
            }
          })
          .filter((n) => n.startsWith(prefix) && n.endsWith('.metadata.json'));
        if (names.length) await this.engine.remove({ role: 'service_role' } as Claims, bucket, names).catch(() => {});
      }
      return { 'metadata-location': location, metadata: next };
    } catch (e) {
      await c.query('ROLLBACK').catch(() => {});
      if ((e as { code?: string }).code === '23505') throw fail('The table was created concurrently');
      throw e;
    } finally {
      c.release();
    }
  }

  /** Drop a table from the catalog; with `purge`, delete its files too. */
  async dropTable(bucket: string, ns: string[], name: string, purge: boolean) {
    const t = await this.loadTable(bucket, ns, name);
    await this.db.query(`DELETE FROM bauta.iceberg_tables WHERE bucket = $1 AND namespace = $2 AND name = $3`, [
      bucket,
      ns,
      name,
    ]);
    if (!purge) return 0;
    const prefix = `${this.objectName(bucket, t.metadata.location)}/`;
    let removed = 0;
    for (;;) {
      const r = await this.db.query<{ name: string }>(
        `SELECT name FROM storage.objects WHERE bucket_id = $1 AND starts_with(name, $2) LIMIT 1000`,
        [bucket, prefix],
      );
      if (!r.rows.length) break;
      await this.engine.remove(
        { role: 'service_role' } as Claims,
        bucket,
        r.rows.map((x) => x.name),
      );
      removed += r.rows.length;
    }
    return removed;
  }

  async renameTable(
    bucket: string,
    from: { namespace: string[]; name: string },
    to: { namespace: string[]; name: string },
  ) {
    await this.loadTable(bucket, from.namespace, from.name);
    await this.namespace(bucket, to.namespace);
    if (await this.table(bucket, to.namespace, to.name))
      throw new IcebergError(409, 'AlreadyExistsException', `Table already exists: ${nsText(to.namespace)}.${to.name}`);
    await this.db.query(
      `UPDATE bauta.iceberg_tables SET namespace = $4, name = $5, updated_at = now()
        WHERE bucket = $1 AND namespace = $2 AND name = $3`,
      [bucket, from.namespace, from.name, to.namespace, to.name],
    );
  }

  /** For Studio: every namespace and table of a bucket, with a summary of each table. */
  async overview(bucket: string) {
    await this.warehouse(bucket);
    const ns = await this.db.query<{ namespace: string[]; properties: Json }>(
      `SELECT namespace, properties FROM bauta.iceberg_namespaces WHERE bucket = $1 ORDER BY namespace`,
      [bucket],
    );
    const tables = await this.db.query<{
      namespace: string[];
      name: string;
      metadata_location: string;
      metadata: string;
      updated_at: Date;
    }>(
      `SELECT namespace, name, metadata_location, metadata::text AS metadata, updated_at
         FROM bauta.iceberg_tables WHERE bucket = $1 ORDER BY namespace, name`,
      [bucket],
    );
    return {
      namespaces: ns.rows,
      tables: tables.rows.map((t) => {
        const m = parseExact(t.metadata) as TableMetadata;
        const schema = m.schemas.find((s) => s['schema-id'] === m['current-schema-id']);
        const snap = m.snapshots.find((s) => sameId(s['snapshot-id'], m['current-snapshot-id']));
        const summary = (snap?.summary ?? {}) as Record<string, string>;
        return {
          namespace: t.namespace,
          name: t.name,
          location: m.location,
          metadata_location: t.metadata_location,
          format_version: m['format-version'],
          columns: (schema?.fields ?? []).map((f) => ({
            name: f.name,
            type: typeof f.type === 'string' ? f.type : (f.type as Json).type,
            required: f.required === true,
          })),
          partitioned:
            (m['partition-specs'].find((s) => s['spec-id'] === m['default-spec-id'])?.fields ?? []).length > 0,
          snapshots: m.snapshots.length,
          records: summary['total-records'] !== undefined ? Number(summary['total-records']) : null,
          data_files: summary['total-data-files'] !== undefined ? Number(summary['total-data-files']) : null,
          size_bytes: summary['total-files-size'] !== undefined ? Number(summary['total-files-size']) : null,
          updated_at: t.updated_at,
        };
      }),
    };
  }
}

// ---------------------------------------------------------------------------- routes

export const ICEBERG_PREFIX = '/storage/v1/iceberg';

export function icebergRoutes(root: FastifyInstance, ctx: Ctx, catalog: IcebergCatalog) {
  // The catalog's requests carry 64-bit snapshot ids: parse them exactly, in this plugin only.
  void root.register(async (app) => {
    app.removeContentTypeParser('application/json');
    app.addContentTypeParser('application/json', { parseAs: 'string' }, (_req, text, done) => {
      try {
        done(null, text === '' ? {} : parseExact(text as string));
      } catch {
        done(new ApiError(400, 'The request body is not valid JSON', 'invalid_json'), undefined);
      }
    });
    catalogRoutes(app, ctx, catalog);
  });
  analyticsBucketRoutes(root, ctx, catalog);
}

function catalogRoutes(app: FastifyInstance, ctx: Ctx, catalog: IcebergCatalog) {
  const P = ICEBERG_PREFIX;
  type Params = { prefix: string; ns: string; table: string };

  /** Run a catalog handler: a secret key is required, and errors use the catalog's format. */
  const handle =
    (
      fn: (req: FastifyRequest, reply: FastifyReply, bucket: string, claims: Claims) => Promise<unknown>,
      needsWarehouse = true,
    ) =>
    async (req: FastifyRequest, reply: FastifyReply) => {
      try {
        const claims = await requireService(ctx, req);
        const p = req.params as Partial<Params>;
        const bucket = needsWarehouse ? await catalog.warehouse(decodeURIComponent(p.prefix ?? '')) : '';
        const out = await fn(req, reply, bucket, claims);
        // Snapshot ids may be BigInts: serialize exactly.
        if (reply.sent || out === reply || out === undefined) return out;
        return reply.type('application/json; charset=utf-8').send(stringifyExact(out));
      } catch (e) {
        const err =
          e instanceof IcebergError
            ? e
            : e instanceof ApiError
              ? new IcebergError(
                  e.status,
                  e.status === 401
                    ? 'NotAuthorizedException'
                    : e.status === 403
                      ? 'ForbiddenException'
                      : 'BadRequestException',
                  e.message,
                )
              : null;
        if (!err) throw e;
        if (req.method === 'HEAD') return reply.code(err.code).send();
        return reply.code(err.code).send({ error: { message: err.message, type: err.type, code: err.code } });
      }
    };
  const ns = (req: FastifyRequest) => parseNamespace((req.params as Params).ns);
  const body = (req: FastifyRequest) => (req.body && typeof req.body === 'object' ? (req.body as Json) : {});
  /** How clients reach the bucket's files: BautaBase's S3 API, path-style. */
  const fileConfig = (req: FastifyRequest) => ({
    's3.endpoint': `${req.protocol}://${req.host}${S3_PREFIX}`,
    's3.path-style-access': 'true',
    's3.region': ctx.cfg.storage.s3.region,
    'client.region': ctx.cfg.storage.s3.region,
  });
  const loadResult = (req: FastifyRequest, t: { 'metadata-location': string | null; metadata: TableMetadata }) => ({
    ...t,
    config: fileConfig(req),
  });

  app.get(
    `${P}/v1/config`,
    handle(async (req) => {
      const w = (req.query as { warehouse?: string }).warehouse;
      if (!w) throw new IcebergError(400, 'BadRequestException', 'Set warehouse to the analytics bucket’s name');
      const bucket = await catalog.warehouse(w);
      return {
        defaults: {},
        overrides: { prefix: encodeURIComponent(bucket) },
        endpoints: [
          'GET /v1/{prefix}/namespaces',
          'POST /v1/{prefix}/namespaces',
          'GET /v1/{prefix}/namespaces/{namespace}',
          'HEAD /v1/{prefix}/namespaces/{namespace}',
          'DELETE /v1/{prefix}/namespaces/{namespace}',
          'POST /v1/{prefix}/namespaces/{namespace}/properties',
          'GET /v1/{prefix}/namespaces/{namespace}/tables',
          'POST /v1/{prefix}/namespaces/{namespace}/tables',
          'GET /v1/{prefix}/namespaces/{namespace}/tables/{table}',
          'HEAD /v1/{prefix}/namespaces/{namespace}/tables/{table}',
          'POST /v1/{prefix}/namespaces/{namespace}/tables/{table}',
          'DELETE /v1/{prefix}/namespaces/{namespace}/tables/{table}',
          'POST /v1/{prefix}/tables/rename',
        ],
      };
    }, false),
  );

  app.get(
    `${P}/v1/:prefix/namespaces`,
    handle(async (req, _r, bucket) => {
      const parent = (req.query as { parent?: string }).parent;
      return { namespaces: await catalog.listNamespaces(bucket, parent ? parseNamespace(parent) : null) };
    }),
  );
  app.post(
    `${P}/v1/:prefix/namespaces`,
    handle(async (req, _r, bucket) => {
      const b = body(req);
      const namespace = checkNamespace(b.namespace);
      const properties = (b.properties ?? {}) as Record<string, string>;
      await catalog.createNamespace(bucket, namespace, properties);
      return { namespace, properties };
    }),
  );
  app.get(
    `${P}/v1/:prefix/namespaces/:ns`,
    { exposeHeadRoute: false },
    handle(async (req, _r, bucket) => {
      const n = ns(req);
      return { namespace: n, properties: await catalog.namespace(bucket, n) };
    }),
  );
  app.head(
    `${P}/v1/:prefix/namespaces/:ns`,
    handle(async (req, reply, bucket) => {
      await catalog.namespace(bucket, ns(req));
      return reply.code(204).send();
    }),
  );
  app.delete(
    `${P}/v1/:prefix/namespaces/:ns`,
    handle(async (req, reply, bucket) => {
      await catalog.dropNamespace(bucket, ns(req));
      return reply.code(204).send();
    }),
  );
  app.post(
    `${P}/v1/:prefix/namespaces/:ns/properties`,
    handle(async (req, _r, bucket) => {
      const b = body(req);
      return catalog.updateNamespace(
        bucket,
        ns(req),
        (b.removals as string[]) ?? [],
        (b.updates as Record<string, string>) ?? {},
      );
    }),
  );

  app.get(
    `${P}/v1/:prefix/namespaces/:ns/tables`,
    handle(async (req, _r, bucket) => ({ identifiers: await catalog.listTables(bucket, ns(req)) })),
  );
  app.post(
    `${P}/v1/:prefix/namespaces/:ns/tables`,
    handle(async (req, _r, bucket, claims) => {
      const t = await catalog.createTable(bucket, ns(req), body(req));
      if (t['metadata-location'])
        await audit(
          ctx,
          req,
          claims,
          'storage.iceberg_table.create',
          `${bucket}/${nsText(ns(req))}.${String(body(req).name)}`,
        );
      return loadResult(req, t);
    }),
  );
  app.get(
    `${P}/v1/:prefix/namespaces/:ns/tables/:table`,
    { exposeHeadRoute: false },
    handle(async (req, _r, bucket) => {
      const t = await catalog.loadTable(bucket, ns(req), (req.params as Params).table);
      return loadResult(req, { 'metadata-location': t.metadata_location, metadata: t.metadata });
    }),
  );
  app.head(
    `${P}/v1/:prefix/namespaces/:ns/tables/:table`,
    handle(async (req, reply, bucket) => {
      await catalog.loadTable(bucket, ns(req), (req.params as Params).table);
      return reply.code(204).send();
    }),
  );
  app.post(
    `${P}/v1/:prefix/namespaces/:ns/tables/:table`,
    handle(async (req, _r, bucket) => {
      const b = body(req);
      if (!Array.isArray(b.updates)) throw new IcebergError(400, 'BadRequestException', 'updates is required');
      return catalog.commit(
        bucket,
        ns(req),
        checkName((req.params as Params).table),
        (b.requirements as Json[]) ?? [],
        b.updates as Json[],
      );
    }),
  );
  app.delete(
    `${P}/v1/:prefix/namespaces/:ns/tables/:table`,
    handle(async (req, reply, bucket, claims) => {
      const purge = String((req.query as { purgeRequested?: string }).purgeRequested) === 'true';
      const table = (req.params as Params).table;
      const files = await catalog.dropTable(bucket, ns(req), table, purge);
      await audit(ctx, req, claims, 'storage.iceberg_table.drop', `${bucket}/${nsText(ns(req))}.${table}`, {
        purge,
        files,
      });
      return reply.code(204).send();
    }),
  );
  app.post(
    `${P}/v1/:prefix/tables/rename`,
    handle(async (req, reply, bucket) => {
      const b = body(req) as { source?: Json; destination?: Json };
      const id = (x: Json | undefined) => ({ namespace: checkNamespace(x?.namespace), name: checkName(x?.name) });
      await catalog.renameTable(bucket, id(b.source), id(b.destination));
      return reply.code(204).send();
    }),
  );
}

/** Studio: analytics buckets and what they hold. */
function analyticsBucketRoutes(app: FastifyInstance, ctx: Ctx, catalog: IcebergCatalog) {
  app.get('/admin/v1/storage/analytics-buckets', async (req) => {
    await requireService(ctx, req);
    return (
      await ctx.db.query(
        `SELECT b.id AS name, b.created_at,
                (SELECT count(*)::int FROM bauta.iceberg_namespaces n WHERE n.bucket = b.id) AS namespaces,
                (SELECT count(*)::int FROM bauta.iceberg_tables t WHERE t.bucket = b.id) AS tables,
                (SELECT coalesce(sum(o.size), 0)::bigint FROM storage.objects o WHERE o.bucket_id = b.id) AS size_bytes
           FROM storage.buckets b WHERE b.type = 'ANALYTICS' ORDER BY b.id`,
      )
    ).rows;
  });

  app.post('/admin/v1/storage/analytics-buckets', async (req, reply) => {
    const admin = await requireService(ctx, req);
    const name = (req.body as { name?: unknown } | undefined)?.name;
    if (typeof name !== 'string' || !/^[a-z0-9][a-z0-9_-]{1,62}$/.test(name))
      throw new ApiError(400, 'name must be 2-63 lowercase letters, digits, hyphens and underscores', 'invalid_name');
    await ctx.db
      .query(`INSERT INTO storage.buckets (id, public, type) VALUES ($1, false, 'ANALYTICS')`, [name])
      .catch((e) => {
        if (e.code === '23505') throw new ApiError(409, 'A bucket with this name already exists', 'duplicate');
        throw e;
      });
    await audit(ctx, req, admin, 'storage.analytics_bucket.create', name);
    reply.code(201);
    return { name };
  });

  app.get('/admin/v1/storage/analytics-buckets/:name', async (req) => {
    await requireService(ctx, req);
    try {
      return await catalog.overview((req.params as { name: string }).name);
    } catch (e) {
      if (e instanceof IcebergError) throw new ApiError(404, e.message, 'not_found');
      throw e;
    }
  });

  app.delete('/admin/v1/storage/analytics-buckets/:name', async (req, reply) => {
    const admin = await requireService(ctx, req);
    const { name } = req.params as { name: string };
    try {
      await catalog.warehouse(name);
    } catch {
      throw new ApiError(404, 'Analytics bucket not found', 'not_found');
    }
    const t = await ctx.db.query(`SELECT 1 FROM bauta.iceberg_tables WHERE bucket = $1 LIMIT 1`, [name]);
    if (t.rowCount) throw new ApiError(409, 'Drop the bucket’s tables first', 'bucket_not_empty');
    const o = await ctx.db.query(`SELECT 1 FROM storage.objects WHERE bucket_id = $1 LIMIT 1`, [name]);
    if (o.rowCount) throw new ApiError(409, 'The bucket still holds files: delete them first', 'bucket_not_empty');
    await ctx.db.query(`DELETE FROM storage.buckets WHERE id = $1 AND type = 'ANALYTICS'`, [name]);
    await audit(ctx, req, admin, 'storage.analytics_bucket.delete', name);
    return reply.code(204).send();
  });
}
