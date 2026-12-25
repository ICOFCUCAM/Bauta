import type { FastifyInstance, FastifyRequest } from 'fastify';
import { audit, requireService, type Ctx } from '../context.js';
import { ConcurrentIndexes } from '../db/concurrent-index.js';
import type { Database } from '../db/index.js';
import { ApiError } from '../rest/query.js';

/**
 * Vector buckets (gap batch 8): buckets hold indexes of embeddings with metadata; a query returns
 * the nearest vectors, optionally filtered by metadata. The API has the same operations and JSON
 * shapes as Supabase's vector buckets (`POST /storage/v1/vector/<Operation>`), for server-side use
 * with a secret key.
 *
 * Vectors are stored as real[]. When pgvector is installed, queries use it, with an HNSW index per
 * vector index (up to 2,000 dimensions); without it, distances are computed in plain SQL, which is
 * exact but scans the whole index.
 */

export type Metric = 'cosine' | 'euclidean' | 'dotproduct';
const METRICS: Metric[] = ['cosine', 'euclidean', 'dotproduct'];
const PGVECTOR_OP: Record<Metric, { op: string; ops: string }> = {
  cosine: { op: '<=>', ops: 'vector_cosine_ops' },
  euclidean: { op: '<->', ops: 'vector_l2_ops' },
  dotproduct: { op: '<#>', ops: 'vector_ip_ops' },
};
const SQL_DISTANCE: Record<Metric, string> = {
  cosine: 'bauta.vec_cosine_distance',
  euclidean: 'bauta.vec_euclidean_distance',
  dotproduct: 'bauta.vec_negative_dot',
};
/** HNSW indexes in pgvector take up to 2,000 dimensions. */
const HNSW_MAX_DIM = 2000;
const MAX_PUT = 500;
const MAX_TOP_K = 100;
const MAX_METADATA_BYTES = 40 * 1024;
const MAX_KEYS = 500;

export interface IndexRow {
  id: string;
  bucket: string;
  name: string;
  dimension: number;
  metric: Metric;
  non_filterable: string[];
  created_at: Date;
}

const BUCKET_RE = /^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/;
const INDEX_RE = /^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/;

function str(v: unknown, field: string, re?: RegExp): string {
  if (typeof v !== 'string' || !v) throw new ApiError(400, `${field} is required`, 'invalid_request');
  if (re && !re.test(v))
    throw new ApiError(
      400,
      `${field} must be 3-63 lowercase letters, digits and hyphens${field === 'indexName' ? ' (or dots)' : ''}, starting and ending with a letter or digit`,
      'invalid_name',
    );
  return v;
}

function bool(v: unknown, dflt: boolean) {
  return typeof v === 'boolean' ? v : dflt;
}

function limit(v: unknown, dflt: number, max: number, field: string) {
  if (v === undefined || v === null) return dflt;
  if (typeof v !== 'number' || !Number.isInteger(v) || v < 1 || v > max)
    throw new ApiError(400, `${field} must be a whole number from 1 to ${max}`, 'invalid_request');
  return v;
}

const token = (s: string) => Buffer.from(s, 'utf8').toString('base64url');
const untoken = (v: unknown) => {
  if (v === undefined || v === null || v === '') return null;
  if (typeof v !== 'string') throw new ApiError(400, 'nextToken is invalid', 'invalid_request');
  return Buffer.from(v, 'base64url').toString('utf8');
};
const epoch = (d: Date) => Math.floor(new Date(d).getTime() / 1000);

/** Read `{float32: [...]}` (or a plain list) as a vector of `dim` finite numbers. */
export function readVector(v: unknown, dim: number, field: string): number[] {
  const list = Array.isArray(v) ? v : (v as { float32?: unknown } | null)?.float32;
  if (!Array.isArray(list)) throw new ApiError(400, `${field} must be {"float32": [numbers]}`, 'invalid_vector');
  if (list.length !== dim)
    throw new ApiError(400, `${field} has ${list.length} dimensions; the index has ${dim}`, 'dimension_mismatch');
  for (const x of list)
    if (typeof x !== 'number' || !Number.isFinite(x))
      throw new ApiError(400, `${field} must hold only finite numbers`, 'invalid_vector');
  return list as number[];
}

/**
 * Compile a metadata filter to SQL over `v.metadata`. The syntax is that of Supabase's (and Amazon
 * S3 Vectors') query filters: `{"genre": "drama", "year": {"$gte": 2020}, "$or": [...]}`, with
 * $eq $ne $gt $gte $lt $lte $in $nin $exists $and $or.
 */
export function compileFilter(filter: unknown, nonFilterable: string[], params: unknown[]): string {
  const p = (v: unknown) => {
    params.push(v);
    return `$${params.length}`;
  };
  const field = (k: string) => {
    if (nonFilterable.includes(k))
      throw new ApiError(400, `Metadata key ${k} is not filterable in this index`, 'invalid_filter');
    return `v.metadata -> ${p(k)}`;
  };
  const compare = (k: string, op: string, val: unknown): string => {
    const f = field(k);
    switch (op) {
      case '$eq':
        return `${f} = ${p(JSON.stringify(val))}::jsonb`;
      case '$ne':
        return `${f} IS DISTINCT FROM ${p(JSON.stringify(val))}::jsonb`;
      case '$gt':
      case '$gte':
      case '$lt':
      case '$lte': {
        const sqlOp = { $gt: '>', $gte: '>=', $lt: '<', $lte: '<=' }[op];
        if (typeof val === 'number')
          return `(jsonb_typeof(${f}) = 'number' AND (${f})::text::numeric ${sqlOp} ${p(val)}::numeric)`;
        if (typeof val === 'string') return `(jsonb_typeof(${f}) = 'string' AND (${f} #>> '{}') ${sqlOp} ${p(val)})`;
        throw new ApiError(400, `${op} takes a number or a string`, 'invalid_filter');
      }
      case '$in':
      case '$nin': {
        if (!Array.isArray(val) || !val.length)
          throw new ApiError(400, `${op} takes a non-empty list`, 'invalid_filter');
        const inList = `${p(JSON.stringify(val))}::jsonb @> jsonb_build_array(${f})`;
        return op === '$in' ? `(${f} IS NOT NULL AND ${inList})` : `(${f} IS NULL OR NOT ${inList})`;
      }
      case '$exists':
        if (typeof val !== 'boolean') throw new ApiError(400, '$exists takes true or false', 'invalid_filter');
        return val ? `${f} IS NOT NULL` : `${f} IS NULL`;
      default:
        throw new ApiError(400, `Unknown filter operator ${op}`, 'invalid_filter');
    }
  };
  const node = (f: unknown, depth: number): string => {
    if (depth > 8) throw new ApiError(400, 'The filter is nested too deeply', 'invalid_filter');
    if (!f || typeof f !== 'object' || Array.isArray(f))
      throw new ApiError(400, 'A filter must be an object', 'invalid_filter');
    const parts: string[] = [];
    for (const [k, v] of Object.entries(f)) {
      if (k === '$and' || k === '$or') {
        if (!Array.isArray(v) || !v.length) throw new ApiError(400, `${k} takes a non-empty list`, 'invalid_filter');
        parts.push(`(${v.map((x) => node(x, depth + 1)).join(k === '$and' ? ' AND ' : ' OR ')})`);
      } else if (k.startsWith('$')) {
        throw new ApiError(400, `Unknown filter operator ${k}`, 'invalid_filter');
      } else if (v && typeof v === 'object' && !Array.isArray(v)) {
        const ops = Object.entries(v);
        if (!ops.length) throw new ApiError(400, `The condition on ${k} is empty`, 'invalid_filter');
        for (const [op, val] of ops) parts.push(compare(k, op, val));
      } else {
        parts.push(compare(k, '$eq', v));
      }
    }
    return parts.length ? parts.join(' AND ') : 'true';
  };
  return node(filter, 0);
}

export class VectorStore {
  private pgvector?: { schema: string | null; at: number };
  /** HNSW indexes are built concurrently in the background (M6.13). */
  readonly indexes: ConcurrentIndexes;

  constructor(private db: Database) {
    this.indexes = new ConcurrentIndexes(db);
  }

  /** Look for pgvector again on the next query (after installing or removing it). */
  forget() {
    this.pgvector = undefined;
    this.indexes.reset();
  }

  /** The schema pgvector is installed in, or null; checked at most once a minute. */
  async pgvectorSchema(): Promise<string | null> {
    if (this.pgvector && Date.now() - this.pgvector.at < 60_000) return this.pgvector.schema;
    const r = await this.db.query<{ schema: string }>(
      `SELECT n.nspname AS schema FROM pg_extension e JOIN pg_namespace n ON n.oid = e.extnamespace WHERE e.extname = 'vector'`,
    );
    this.pgvector = { schema: r.rows[0]?.schema ?? null, at: Date.now() };
    return this.pgvector.schema;
  }

  private qi(name: string) {
    return `"${name.replace(/"/g, '""')}"`;
  }

  /**
   * Start building the HNSW index for a vector index when pgvector is installed (best effort). The
   * build runs concurrently in the background, so writes to bauta.vectors carry on and queries use
   * an exact scan until the index is ready. The returned promise settles when the build does.
   */
  async ensureHnsw(ix: IndexRow): Promise<void> {
    const schema = await this.pgvectorSchema();
    if (!schema || ix.dimension > HNSW_MAX_DIM) return;
    const s = this.qi(schema);
    const id = BigInt(ix.id).toString();
    return this.indexes.ensure(
      'bauta',
      `vectors_hnsw_${id}`,
      `bauta.vectors USING hnsw ((data::${s}.vector(${ix.dimension})) ${s}.${PGVECTOR_OP[ix.metric].ops})
         WHERE index_id = ${id}`,
    );
  }

  async createBucket(name: string, by: string) {
    const r = await this.db.query(
      `INSERT INTO bauta.vector_buckets (name, created_by) VALUES ($1, $2) ON CONFLICT DO NOTHING`,
      [name, by],
    );
    if (!r.rowCount) throw new ApiError(409, `Vector bucket ${name} already exists`, 'conflict');
  }

  async bucket(name: string) {
    const r = await this.db.query<{ name: string; created_at: Date }>(
      `SELECT name, created_at FROM bauta.vector_buckets WHERE name = $1`,
      [name],
    );
    if (!r.rows[0]) throw new ApiError(404, `Vector bucket ${name} not found`, 'not_found');
    return r.rows[0];
  }

  async listBuckets(prefix: string, max: number, after: string | null) {
    return (
      await this.db.query<{ name: string; created_at: Date; indexes: number; vectors: string }>(
        `SELECT b.name, b.created_at,
                (SELECT count(*)::int FROM bauta.vector_indexes i WHERE i.bucket = b.name) AS indexes,
                (SELECT count(*) FROM bauta.vectors v JOIN bauta.vector_indexes i ON i.id = v.index_id WHERE i.bucket = b.name) AS vectors
           FROM bauta.vector_buckets b
          WHERE b.name LIKE $1 || '%' AND ($2::text IS NULL OR b.name > $2)
          ORDER BY b.name LIMIT $3`,
        [prefix.replace(/[\\%_]/g, '\\$&'), after, max + 1],
      )
    ).rows;
  }

  async deleteBucket(name: string) {
    await this.bucket(name);
    const n = await this.db.query(`SELECT 1 FROM bauta.vector_indexes WHERE bucket = $1 LIMIT 1`, [name]);
    if (n.rowCount) throw new ApiError(409, 'Delete the bucket’s indexes first', 'bucket_not_empty');
    await this.db.query(`DELETE FROM bauta.vector_buckets WHERE name = $1`, [name]);
  }

  async createIndex(bucket: string, name: string, dimension: number, metric: Metric, nonFilterable: string[]) {
    await this.bucket(bucket);
    const r = await this.db.query<IndexRow>(
      `INSERT INTO bauta.vector_indexes (bucket, name, dimension, metric, non_filterable) VALUES ($1, $2, $3, $4, $5)
       ON CONFLICT DO NOTHING RETURNING id::text, bucket, name, dimension, metric, non_filterable, created_at`,
      [bucket, name, dimension, metric, nonFilterable],
    );
    if (!r.rows[0]) throw new ApiError(409, `Index ${name} already exists in ${bucket}`, 'conflict');
    void this.ensureHnsw(r.rows[0]).catch(() => {});
    return r.rows[0];
  }

  async index(bucket: string, name: string): Promise<IndexRow> {
    const r = await this.db.query<IndexRow>(
      `SELECT id::text, bucket, name, dimension, metric, non_filterable, created_at
         FROM bauta.vector_indexes WHERE bucket = $1 AND name = $2`,
      [bucket, name],
    );
    if (!r.rows[0]) {
      await this.bucket(bucket);
      throw new ApiError(404, `Index ${name} not found in ${bucket}`, 'not_found');
    }
    return r.rows[0];
  }

  async listIndexes(bucket: string, prefix: string, max: number, after: string | null) {
    await this.bucket(bucket);
    return (
      await this.db.query<IndexRow & { vectors: string }>(
        `SELECT i.id::text, i.bucket, i.name, i.dimension, i.metric, i.non_filterable, i.created_at,
                (SELECT count(*) FROM bauta.vectors v WHERE v.index_id = i.id) AS vectors
           FROM bauta.vector_indexes i
          WHERE i.bucket = $1 AND i.name LIKE $2 || '%' AND ($3::text IS NULL OR i.name > $3)
          ORDER BY i.name LIMIT $4`,
        [bucket, prefix.replace(/[\\%_]/g, '\\$&'), after, max + 1],
      )
    ).rows;
  }

  async deleteIndex(bucket: string, name: string) {
    const ix = await this.index(bucket, name);
    const hnsw = `vectors_hnsw_${BigInt(ix.id).toString()}`;
    // A build still running here is waited for, so the drop doesn't race it.
    await this.indexes.settled('bauta', hnsw);
    await this.db.query(`DELETE FROM bauta.vector_indexes WHERE id = $1`, [ix.id]);
    // Dropped concurrently too: a plain DROP INDEX would block writes to every vector index.
    await this.indexes.drop('bauta', hnsw);
  }

  async put(ix: IndexRow, vectors: { key: string; data: number[]; metadata: Record<string, unknown> }[]) {
    await this.db.query(
      `INSERT INTO bauta.vectors (index_id, key, data, metadata)
       SELECT $1, x.key, ARRAY(SELECT jsonb_array_elements_text(x.data)::real), x.metadata
         FROM jsonb_to_recordset($2::jsonb) AS x(key text, data jsonb, metadata jsonb)
       ON CONFLICT (index_id, key) DO UPDATE SET data = EXCLUDED.data, metadata = EXCLUDED.metadata, updated_at = now()`,
      [ix.id, JSON.stringify(vectors)],
    );
  }

  async get(ix: IndexRow, keys: string[]) {
    return (
      await this.db.query<{ key: string; data: number[]; metadata: Record<string, unknown> }>(
        `SELECT key, data, metadata FROM bauta.vectors WHERE index_id = $1 AND key = ANY($2) ORDER BY key`,
        [ix.id, keys],
      )
    ).rows;
  }

  async list(ix: IndexRow, max: number, after: string | null, segment?: { count: number; index: number }) {
    const params: unknown[] = [ix.id, after, max + 1];
    let seg = '';
    if (segment) {
      params.push(segment.count, segment.index);
      seg = `AND mod(abs(hashtext(key)::bigint), $4) = $5`;
    }
    return (
      await this.db.query<{ key: string; data: number[]; metadata: Record<string, unknown> }>(
        `SELECT key, data, metadata FROM bauta.vectors
          WHERE index_id = $1 AND ($2::text IS NULL OR key > $2) ${seg}
          ORDER BY key LIMIT $3`,
        params,
      )
    ).rows;
  }

  async remove(ix: IndexRow, keys: string[]) {
    await this.db.query(`DELETE FROM bauta.vectors WHERE index_id = $1 AND key = ANY($2)`, [ix.id, keys]);
  }

  /** The `topK` nearest vectors to `query`, smallest distance first. */
  async query(ix: IndexRow, query: number[], topK: number, filter: unknown) {
    const params: unknown[] = [query];
    const where = filter === undefined || filter === null ? 'true' : compileFilter(filter, ix.non_filterable, params);
    const schema = await this.pgvectorSchema();
    const id = BigInt(ix.id).toString();
    let distance: string;
    if (schema) {
      void this.ensureHnsw(ix).catch(() => {});
      const s = this.qi(schema);
      const t = `${s}.vector(${ix.dimension})`;
      distance = `(v.data::${t}) OPERATOR(${s}.${PGVECTOR_OP[ix.metric].op}) ($1::real[]::${t})`;
    } else {
      distance = `${SQL_DISTANCE[ix.metric]}(v.data, $1::real[])`;
    }
    params.push(topK);
    const sql = `SELECT v.key, v.metadata, ${distance} AS distance
                   FROM bauta.vectors v
                  WHERE v.index_id = ${id} AND (${where})
                  ORDER BY ${distance} LIMIT $${params.length}`;
    const c = await this.db.pool.connect();
    try {
      await c.query('BEGIN');
      if (schema && filter !== undefined && filter !== null)
        // With a filter, let pgvector (0.8 and later) keep scanning until it has topK matches.
        await c.query(`SET LOCAL hnsw.iterative_scan = relaxed_order`).catch(async () => {
          await c.query('ROLLBACK');
          await c.query('BEGIN');
        });
      const r = await c.query<{ key: string; metadata: Record<string, unknown>; distance: number }>(sql, params);
      await c.query('COMMIT');
      // An HNSW scan returns rows roughly in order; sort exactly.
      return r.rows.map((x) => ({ ...x, distance: Number(x.distance) })).sort((a, b) => a.distance - b.distance);
    } catch (e) {
      await c.query('ROLLBACK').catch(() => {});
      throw e;
    } finally {
      c.release();
    }
  }
}

/** Index description in the API's shape. */
function indexInfo(ix: IndexRow) {
  return {
    indexName: ix.name,
    vectorBucketName: ix.bucket,
    dataType: 'float32',
    dimension: ix.dimension,
    distanceMetric: ix.metric,
    metadataConfiguration: { nonFilterableMetadataKeys: ix.non_filterable },
    creationTime: epoch(ix.created_at),
  };
}

export const VECTOR_OPERATIONS = [
  'CreateVectorBucket',
  'GetVectorBucket',
  'ListVectorBuckets',
  'DeleteVectorBucket',
  'CreateIndex',
  'GetIndex',
  'ListIndexes',
  'DeleteIndex',
  'PutVectors',
  'GetVectors',
  'ListVectors',
  'QueryVectors',
  'DeleteVectors',
] as const;

export function vectorRoutes(app: FastifyInstance, ctx: Ctx, store: VectorStore) {
  type Body = Record<string, unknown>;
  const body = (req: FastifyRequest) => {
    const b = req.body;
    if (b !== undefined && (typeof b !== 'object' || b === null || Array.isArray(b)))
      throw new ApiError(400, 'The request body must be a JSON object', 'invalid_request');
    return (b ?? {}) as Body;
  };
  const by = (c: { actor?: unknown; sub?: unknown; role?: unknown }) => String(c.actor ?? c.sub ?? c.role);
  const ixOf = (b: Body) => store.index(str(b.vectorBucketName, 'vectorBucketName'), str(b.indexName, 'indexName'));
  const keysOf = (v: unknown) => {
    if (!Array.isArray(v) || !v.length || v.length > MAX_KEYS || v.some((k) => typeof k !== 'string' || !k))
      throw new ApiError(400, `keys must be a list of 1 to ${MAX_KEYS} keys`, 'invalid_request');
    return v as string[];
  };

  const handlers: Record<(typeof VECTOR_OPERATIONS)[number], (b: Body, req: FastifyRequest) => Promise<unknown>> = {
    async CreateVectorBucket(b, req) {
      const admin = await requireService(ctx, req);
      const name = str(b.vectorBucketName, 'vectorBucketName', BUCKET_RE);
      await store.createBucket(name, by(admin));
      await audit(ctx, req, admin, 'storage.vector_bucket.create', name);
      return {};
    },
    async GetVectorBucket(b) {
      const x = await store.bucket(str(b.vectorBucketName, 'vectorBucketName'));
      return { vectorBucket: { vectorBucketName: x.name, creationTime: epoch(x.created_at) } };
    },
    async ListVectorBuckets(b) {
      const max = limit(b.maxResults, 100, 1000, 'maxResults');
      const rows = await store.listBuckets(typeof b.prefix === 'string' ? b.prefix : '', max, untoken(b.nextToken));
      const page = rows.slice(0, max);
      return {
        vectorBuckets: page.map((x) => ({
          vectorBucketName: x.name,
          creationTime: epoch(x.created_at),
          indexCount: x.indexes,
          vectorCount: Number(x.vectors),
        })),
        ...(rows.length > max && { nextToken: token(page[page.length - 1].name) }),
      };
    },
    async DeleteVectorBucket(b, req) {
      const admin = await requireService(ctx, req);
      const name = str(b.vectorBucketName, 'vectorBucketName');
      await store.deleteBucket(name);
      await audit(ctx, req, admin, 'storage.vector_bucket.delete', name);
      return {};
    },
    async CreateIndex(b, req) {
      const admin = await requireService(ctx, req);
      const bucket = str(b.vectorBucketName, 'vectorBucketName');
      const name = str(b.indexName, 'indexName', INDEX_RE);
      if (b.dataType !== undefined && b.dataType !== 'float32')
        throw new ApiError(400, 'dataType must be float32', 'invalid_request');
      const dimension = limit(b.dimension, NaN, 4096, 'dimension');
      if (Number.isNaN(dimension)) throw new ApiError(400, 'dimension is required', 'invalid_request');
      const metric = (b.distanceMetric ?? 'cosine') as Metric;
      if (!METRICS.includes(metric))
        throw new ApiError(400, `distanceMetric must be one of ${METRICS.join(', ')}`, 'invalid_request');
      const nf = (b.metadataConfiguration as { nonFilterableMetadataKeys?: unknown } | undefined)
        ?.nonFilterableMetadataKeys;
      if (nf !== undefined && (!Array.isArray(nf) || nf.some((k) => typeof k !== 'string')))
        throw new ApiError(400, 'nonFilterableMetadataKeys must be a list of keys', 'invalid_request');
      await store.createIndex(bucket, name, dimension, metric, (nf as string[] | undefined) ?? []);
      await audit(ctx, req, admin, 'storage.vector_index.create', `${bucket}/${name}`, { dimension, metric });
      return {};
    },
    async GetIndex(b) {
      return { index: indexInfo(await ixOf(b)) };
    },
    async ListIndexes(b) {
      const max = limit(b.maxResults, 100, 1000, 'maxResults');
      const rows = await store.listIndexes(
        str(b.vectorBucketName, 'vectorBucketName'),
        typeof b.prefix === 'string' ? b.prefix : '',
        max,
        untoken(b.nextToken),
      );
      const page = rows.slice(0, max);
      return {
        indexes: page.map((x) => ({ ...indexInfo(x), vectorCount: Number(x.vectors) })),
        ...(rows.length > max && { nextToken: token(page[page.length - 1].name) }),
      };
    },
    async DeleteIndex(b, req) {
      const admin = await requireService(ctx, req);
      const ix = await ixOf(b);
      await store.deleteIndex(ix.bucket, ix.name);
      await audit(ctx, req, admin, 'storage.vector_index.delete', `${ix.bucket}/${ix.name}`);
      return {};
    },
    async PutVectors(b) {
      const ix = await ixOf(b);
      if (!Array.isArray(b.vectors) || !b.vectors.length || b.vectors.length > MAX_PUT)
        throw new ApiError(400, `vectors must be a list of 1 to ${MAX_PUT} vectors`, 'invalid_request');
      const seen = new Set<string>();
      const rows = b.vectors.map((v: unknown, i: number) => {
        const x = (v ?? {}) as { key?: unknown; data?: unknown; metadata?: unknown };
        const key = str(x.key, `vectors[${i}].key`);
        if (key.length > 1024) throw new ApiError(400, `vectors[${i}].key is too long`, 'invalid_request');
        if (seen.has(key)) throw new ApiError(400, `Key ${key} appears twice`, 'invalid_request');
        seen.add(key);
        const metadata = x.metadata ?? {};
        if (typeof metadata !== 'object' || metadata === null || Array.isArray(metadata))
          throw new ApiError(400, `vectors[${i}].metadata must be an object`, 'invalid_request');
        if (Buffer.byteLength(JSON.stringify(metadata)) > MAX_METADATA_BYTES)
          throw new ApiError(400, `vectors[${i}].metadata is larger than 40 KB`, 'invalid_request');
        return {
          key,
          data: readVector(x.data, ix.dimension, `vectors[${i}].data`),
          metadata: metadata as Record<string, unknown>,
        };
      });
      await store.put(ix, rows);
      return {};
    },
    async GetVectors(b) {
      const ix = await ixOf(b);
      const rows = await store.get(ix, keysOf(b.keys));
      const data = bool(b.returnData, false);
      const meta = bool(b.returnMetadata, false);
      return {
        vectors: rows.map((r) => ({
          key: r.key,
          ...(data && { data: { float32: r.data } }),
          ...(meta && { metadata: r.metadata }),
        })),
      };
    },
    async ListVectors(b) {
      const ix = await ixOf(b);
      const max = limit(b.maxResults, 500, 1000, 'maxResults');
      let segment: { count: number; index: number } | undefined;
      if (b.segmentCount !== undefined) {
        const count = limit(b.segmentCount, 1, 16, 'segmentCount');
        const index = b.segmentIndex ?? 0;
        if (typeof index !== 'number' || !Number.isInteger(index) || index < 0 || index >= count)
          throw new ApiError(400, 'segmentIndex must be from 0 to segmentCount - 1', 'invalid_request');
        segment = { count, index };
      }
      const rows = await store.list(ix, max, untoken(b.nextToken), segment);
      const page = rows.slice(0, max);
      const data = bool(b.returnData, false);
      const meta = bool(b.returnMetadata, false);
      return {
        vectors: page.map((r) => ({
          key: r.key,
          ...(data && { data: { float32: r.data } }),
          ...(meta && { metadata: r.metadata }),
        })),
        ...(rows.length > max && { nextToken: token(page[page.length - 1].key) }),
      };
    },
    async QueryVectors(b) {
      const ix = await ixOf(b);
      const q = readVector(b.queryVector, ix.dimension, 'queryVector');
      const topK = limit(b.topK, 10, MAX_TOP_K, 'topK');
      const rows = await store.query(ix, q, topK, b.filter);
      const dist = bool(b.returnDistance, false);
      const meta = bool(b.returnMetadata, false);
      return {
        vectors: rows.map((r) => ({
          key: r.key,
          ...(dist && { distance: r.distance }),
          ...(meta && { metadata: r.metadata }),
        })),
        distanceMetric: ix.metric,
      };
    },
    async DeleteVectors(b) {
      const ix = await ixOf(b);
      await store.remove(ix, keysOf(b.keys));
      return {};
    },
  };

  for (const op of VECTOR_OPERATIONS)
    app.post(`/storage/v1/vector/${op}`, async (req) => {
      // Server-side only: a secret key (or the service_role key, or an admin token).
      await requireService(ctx, req);
      return handlers[op](body(req), req);
    });
}
