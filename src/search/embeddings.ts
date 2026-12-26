import type { FastifyInstance, FastifyRequest } from 'fastify';
import { audit, claimsFor, requireService, type Ctx } from '../context.js';
import { ConcurrentIndexes } from '../db/concurrent-index.js';
import { ident } from '../db/index.js';
import { ApiError } from '../rest/query.js';

/**
 * Semantic search (M6.16). An embedding job keeps one vector per row of a table's text column. A
 * row trigger queues changed rows in the same transaction (bauta.embedding_queue); this worker
 * takes due entries under a lease, asks the local embedding service for vectors over its
 * OpenAI-style `/v1/embeddings` route, and stores them in bauta.embeddings. Search ranks rows by
 * PostgreSQL full-text rank and by vector similarity and fuses the two with Reciprocal Rank Fusion.
 *
 * The embedding service is optional: without it, rows still change normally (the trigger only
 * queues), the queue waits, and search answers with full-text ranking alone, saying so.
 */

export interface EmbeddingsConfig {
  url?: string;
  model: string;
  dimensions: number;
  batch: number;
  intervalMs: number;
  timeoutMs: number;
  /** The close-match threshold a new index starts with (cosine similarity, 0 to 1). */
  minSimilarity: number;
}

/** RRF's constant: ranks are added as 1 / (k + rank). 60 is the value from the original paper. */
export const RRF_K = 60;
const LEASE_SEC = 120;
const MAX_TEXT = 4000;
const MAX_LIMIT = 100;
const NAME_RE = /^[a-z][a-z0-9_]{0,47}$/;
/** pgvector's HNSW indexes take up to 2,000 dimensions. */
const HNSW_MAX_DIM = 2000;

/**
 * multilingual-e5 models were trained with "query: " and "passage: " in front of the text; without
 * them similarity is noticeably worse. Other models get the text as it is.
 */
export function prefixesFor(model: string): { query: string; passage: string } {
  return /(^|[/_-])(multilingual-)?e5([_-]|$)/i.test(model)
    ? { query: 'query: ', passage: 'passage: ' }
    : { query: '', passage: '' };
}

/** Reciprocal Rank Fusion of ranked key lists (rank 1 is best). */
export function rrf(lists: string[][], k = RRF_K): { key: string; score: number }[] {
  const scores = new Map<string, number>();
  for (const list of lists) list.forEach((key, i) => scores.set(key, (scores.get(key) ?? 0) + 1 / (k + i + 1)));
  return [...scores.entries()]
    .map(([key, score]) => ({ key, score }))
    .sort((a, b) => b.score - a.score || a.key.localeCompare(b.key));
}

export class EmbeddingServiceError extends Error {}

/** A client for an OpenAI-style embeddings route (Text Embeddings Inference serves one). */
export async function embed(cfg: EmbeddingsConfig, texts: string[]): Promise<number[][]> {
  if (!cfg.url) throw new EmbeddingServiceError('No embedding service is configured (EMBEDDINGS_URL)');
  let res: Response;
  try {
    res = await fetch(`${cfg.url.replace(/\/$/, '')}/v1/embeddings`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: cfg.model, input: texts.map((t) => t.slice(0, MAX_TEXT)) }),
      signal: AbortSignal.timeout(cfg.timeoutMs),
    });
  } catch (e) {
    throw new EmbeddingServiceError(`The embedding service did not answer: ${(e as Error).message}`);
  }
  if (!res.ok) throw new EmbeddingServiceError(`The embedding service answered ${res.status}`);
  const body = (await res.json().catch(() => null)) as { data?: { index?: number; embedding?: unknown }[] } | null;
  const data = body?.data;
  if (!Array.isArray(data) || data.length !== texts.length)
    throw new EmbeddingServiceError('The embedding service sent an unexpected answer');
  const out: number[][] = new Array(texts.length);
  data.forEach((d, i) => {
    const v = d.embedding;
    if (!Array.isArray(v) || !v.every((x) => typeof x === 'number' && Number.isFinite(x)))
      throw new EmbeddingServiceError('The embedding service sent a vector that is not a list of numbers');
    out[typeof d.index === 'number' ? d.index : i] = v as number[];
  });
  for (const v of out)
    if (!v || v.length !== cfg.dimensions)
      throw new EmbeddingServiceError(
        `The model returned ${v?.length ?? 0} dimensions; this server expects ${cfg.dimensions} (EMBEDDINGS_DIMENSIONS)`,
      );
  return out;
}

interface Job {
  id: string;
  name: string;
  schema_name: string;
  table_name: string;
  column_name: string;
  key_columns: string[];
  key_types: string[];
  text_search_config: string;
  model: string;
  dimensions: number;
  min_similarity: number;
}

/** Every query reads the job with these columns (the config as its plain name). */
const JOB_COLUMNS = `id, name, schema_name, table_name, column_name, key_columns, key_types,
  text_search_config::text AS text_search_config, model, dimensions, min_similarity`;

const tableOf = (j: Job) => `${ident(j.schema_name)}.${ident(j.table_name)}`;
const short = (j: { id: string }) => j.id.replace(/-/g, '').slice(0, 16);
const triggerName = (j: { id: string }) => `bauta_embed_${short(j)}`;
const ftsIndexName = (j: { id: string }) => `bauta_fts_${short(j)}`;
const hnswIndexName = (j: { id: string }) => `embeddings_hnsw_${short(j)}`;
const lit = (v: string) => `'${v.replace(/'/g, "''")}'`;
/** A PostgreSQL text[] literal (the trigger's argument for the key columns). */
const arrayLiteral = (xs: string[]) => `{${xs.map((x) => `"${x.replace(/["\\]/g, (m) => `\\${m}`)}"`).join(',')}}`;

/**
 * A row's key in SQL, in the same form as bauta.embedding_key(): the value as text for a one-column
 * key, a JSON array of the values otherwise. Built inline so callers need no rights on bauta.*.
 */
export function keyOf(j: Pick<Job, 'key_columns'>, alias: string): string {
  const cols = j.key_columns.map((c) => `to_jsonb(${alias}) -> ${lit(c)}`);
  return j.key_columns.length === 1
    ? `(to_jsonb(${alias}) ->> ${lit(j.key_columns[0])})`
    : `jsonb_build_array(${cols.join(', ')})::text`;
}

/**
 * A condition that finds rows by stored keys ($n, a text array) through the primary key's own
 * index: each key is turned back into the key columns' types.
 */
export function keyLookup(j: Pick<Job, 'key_columns' | 'key_types'>, alias: string, param: string): string {
  if (j.key_columns.length === 1)
    return `${alias}.${ident(j.key_columns[0])} = ANY(${param}::text[]::${j.key_types[0]}[])`;
  const cols = j.key_columns.map((c) => `${alias}.${ident(c)}`).join(', ');
  const vals = j.key_types.map((t, i) => `(k.v ->> ${i})::${t}`).join(', ');
  return `(${cols}) IN (SELECT ${vals} FROM unnest(${param}::text[]) AS u(x), LATERAL (SELECT u.x::jsonb AS v) AS k)`;
}

/** The full-text expression; the same text is used for the GIN index, so the planner can use it. */
const tsv = (j: Job, alias?: string) =>
  `to_tsvector(${lit(j.text_search_config)}::regconfig, (${alias ? `${alias}.` : ''}${ident(j.column_name)})::text)`;

/** Indexes that keep search fast on large tables, built concurrently in the background. */
export class SearchIndexes {
  readonly builder: ConcurrentIndexes;
  private pgvector?: { schema: string | null; at: number };
  constructor(private ctx: Ctx) {
    this.builder = new ConcurrentIndexes(ctx.db, (m) => ctx.log.warn(m));
  }
  /** The schema pgvector is installed in, or null; checked at most once a minute. */
  async pgvectorSchema(): Promise<string | null> {
    if (this.pgvector && Date.now() - this.pgvector.at < 60_000) return this.pgvector.schema;
    const r = await this.ctx.db.query<{ schema: string }>(
      `SELECT n.nspname AS schema FROM pg_extension e JOIN pg_namespace n ON n.oid = e.extnamespace WHERE e.extname = 'vector'`,
    );
    this.pgvector = { schema: r.rows[0]?.schema ?? null, at: Date.now() };
    return this.pgvector.schema;
  }
  /** A GIN index on the full-text expression (on the user's table) and, with pgvector, an HNSW index. */
  async ensure(j: Job): Promise<void> {
    const builds: Promise<void>[] = [];
    // ConcurrentIndexes takes plain lower-case schema names; other schemas search with a scan.
    if (/^[a-z_][a-z0-9_]*$/.test(j.schema_name))
      builds.push(this.builder.ensure(j.schema_name, ftsIndexName(j), `${tableOf(j)} USING gin (${tsv(j)})`));
    const s = await this.pgvectorSchema();
    if (s && j.dimensions <= HNSW_MAX_DIM) {
      const v = `${ident(s)}.vector(${j.dimensions})`;
      builds.push(
        this.builder.ensure(
          'bauta',
          hnswIndexName(j),
          `bauta.embeddings USING hnsw ((embedding::${v}) ${ident(s)}.vector_cosine_ops) WHERE job_id = ${lit(j.id)}::uuid`,
        ),
      );
    }
    await Promise.all(builds);
  }
  async drop(j: Job): Promise<void> {
    if (/^[a-z_][a-z0-9_]*$/.test(j.schema_name))
      await this.builder.drop(j.schema_name, ftsIndexName(j)).catch(() => {});
    await this.builder.drop('bauta', hnswIndexName(j)).catch(() => {});
  }
  /** How vector ranking runs for this job: through HNSW when pgvector is there, else an exact scan. */
  async mode(j: Job): Promise<'hnsw' | 'exact'> {
    return (await this.pgvectorSchema()) && j.dimensions <= HNSW_MAX_DIM ? 'hnsw' : 'exact';
  }
}

export class EmbeddingWorker {
  private timer?: NodeJS.Timeout;
  private running = false;
  /** The embedding service's state as the worker last saw it. */
  lastError: string | null = null;
  lastSuccessAt: Date | null = null;

  constructor(
    private ctx: Ctx,
    private cfg: EmbeddingsConfig,
  ) {}

  start() {
    if (!this.cfg.url || this.timer) return;
    this.timer = setInterval(
      () => void this.tick().catch((e) => this.ctx.log.warn({ err: e }, 'embedding worker')),
      this.cfg.intervalMs,
    );
    this.timer.unref();
  }
  stop() {
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
  }

  /** One pass: take up to one batch of due entries and embed them. Returns how many were stored. */
  async tick(): Promise<number> {
    if (this.running || !this.cfg.url) return 0;
    this.running = true;
    try {
      const { db } = this.ctx;
      const { rows: claimed } = await db.query<{
        job_id: string;
        row_key: string;
        enqueued_at: string;
        attempts: number;
      }>(
        `UPDATE bauta.embedding_queue q SET claimed_until = now() + make_interval(secs => $2)
          WHERE (q.job_id, q.row_key) IN (
            SELECT job_id, row_key FROM bauta.embedding_queue
             WHERE next_at <= now() AND (claimed_until IS NULL OR claimed_until < now())
             ORDER BY next_at LIMIT $1 FOR UPDATE SKIP LOCKED)
          RETURNING q.job_id, q.row_key, q.enqueued_at::text AS enqueued_at, q.attempts`,
        [this.cfg.batch, LEASE_SEC],
      );
      if (!claimed.length) return 0;
      let stored = 0;
      const byJob = new Map<string, typeof claimed>();
      for (const c of claimed) byJob.set(c.job_id, [...(byJob.get(c.job_id) ?? []), c]);
      for (const [jobId, entries] of byJob) stored += await this.runJob(jobId, entries);
      return stored;
    } finally {
      this.running = false;
    }
  }

  private async runJob(
    jobId: string,
    entries: { row_key: string; enqueued_at: string; attempts: number }[],
  ): Promise<number> {
    const { db } = this.ctx;
    const job = (await db.query<Job>(`SELECT ${JOB_COLUMNS} FROM bauta.embedding_jobs WHERE id = $1`, [jobId])).rows[0];
    if (!job) return 0;
    const keys = entries.map((e) => e.row_key);
    const done = async (list: typeof entries) => {
      // Removed only if no change came in while it was worked on (enqueued_at moved).
      // A changed entry keeps its lease until now, so no second worker writes an older vector over
      // this one meanwhile; releasing it here lets the newer text go next.
      for (const e of list) {
        const gone = await db.query(
          `DELETE FROM bauta.embedding_queue WHERE job_id = $1 AND row_key = $2 AND enqueued_at::text = $3`,
          [jobId, e.row_key, e.enqueued_at],
        );
        if (!gone.rowCount)
          await db.query(`UPDATE bauta.embedding_queue SET claimed_until = NULL WHERE job_id = $1 AND row_key = $2`, [
            jobId,
            e.row_key,
          ]);
      }
    };
    let texts: Map<string, string | null>;
    try {
      const { rows } = await db.query<{ k: string; t: string | null }>(
        `SELECT ${keyOf(job, 's')} AS k, s.${ident(job.column_name)}::text AS t FROM ${tableOf(job)} s WHERE ${keyLookup(job, 's', '$1')}`,
        [keys],
      );
      texts = new Map(rows.map((r) => [r.k, r.t]));
    } catch (e) {
      await this.failed(job, entries, `The table could not be read: ${(e as Error).message}`);
      return 0;
    }
    // Gone, or no text: nothing to search, so no vector.
    const empty = entries.filter((e) => !texts.get(e.row_key)?.trim());
    if (empty.length) {
      await db.query(`DELETE FROM bauta.embeddings WHERE job_id = $1 AND row_key = ANY($2)`, [
        jobId,
        empty.map((e) => e.row_key),
      ]);
      await done(empty);
    }
    const todo = entries.filter((e) => texts.get(e.row_key)?.trim());
    if (!todo.length) return 0;
    const { passage } = prefixesFor(job.model);
    let vectors: number[][];
    try {
      if (job.model !== this.cfg.model || job.dimensions !== this.cfg.dimensions)
        throw new EmbeddingServiceError(
          `This job was made with ${job.model} (${job.dimensions} dimensions) but the server now uses ${this.cfg.model} (${this.cfg.dimensions}). Re-create the job to switch models.`,
        );
      vectors = await embed(
        this.cfg,
        todo.map((e) => passage + (texts.get(e.row_key) as string)),
      );
    } catch (e) {
      await this.failed(job, todo, (e as Error).message);
      return 0;
    }
    for (let i = 0; i < todo.length; i++)
      await db.query(
        `INSERT INTO bauta.embeddings (job_id, row_key, embedding) VALUES ($1, $2, $3::real[])
         ON CONFLICT (job_id, row_key) DO UPDATE SET embedding = EXCLUDED.embedding, embedded_at = now()`,
        [jobId, todo[i].row_key, vectors[i]],
      );
    await done(todo);
    await db.query(
      `UPDATE bauta.embedding_jobs SET last_error = NULL, last_error_at = NULL WHERE id = $1 AND last_error IS NOT NULL`,
      [jobId],
    );
    this.lastError = null;
    this.lastSuccessAt = new Date();
    return todo.length;
  }

  /** Back off: 5 s, 10 s, 20 s … up to 10 minutes. Entries are never dropped for failing. */
  private async failed(job: Job, entries: { row_key: string }[], message: string) {
    const msg = message.slice(0, 500);
    this.lastError = msg;
    await this.ctx.db.query(
      `UPDATE bauta.embedding_queue SET attempts = attempts + 1, claimed_until = NULL, last_error = $3,
              next_at = now() + make_interval(secs => least(600, 5 * power(2, least(attempts, 10))))
        WHERE job_id = $1 AND row_key = ANY($2)`,
      [job.id, entries.map((e) => e.row_key), msg],
    );
    await this.ctx.db.query(`UPDATE bauta.embedding_jobs SET last_error = $2, last_error_at = now() WHERE id = $1`, [
      job.id,
      msg,
    ]);
  }
}

export interface SearchHit {
  key: string;
  score: number;
  /** Cosine similarity to the query, when the row was a semantic match. */
  similarity: number | null;
  semantic_rank: number | null;
  text_rank: number | null;
  row: Record<string, unknown>;
}

/**
 * Hybrid search over one job. The vector half runs on BautaBase's own tables (through HNSW when
 * pgvector is installed) and yields candidate keys at or above the close-match threshold; rows are
 * then read with the caller's own role, by primary key, so row level security decides what comes
 * back, exactly as with the REST API. The word half uses the full-text GIN index. Both rankings
 * are taken after the RLS filter, then fused with RRF.
 */
export async function search(
  ctx: Ctx,
  cfg: EmbeddingsConfig,
  indexes: SearchIndexes,
  job: Job,
  claims: Parameters<Ctx['db']['asUser']>[0],
  query: string,
  limit: number,
  minSimilarity = job.min_similarity,
): Promise<{ results: SearchHit[]; semantic: boolean; min_similarity: number; reason?: string }> {
  const candidates = Math.min(limit * 4, 400);
  let keys: string[] = [];
  const similarity = new Map<string, number>();
  let semantic = true;
  let reason: string | undefined;
  try {
    if (!cfg.url) throw new EmbeddingServiceError('No embedding service is configured');
    if (job.model !== cfg.model || job.dimensions !== cfg.dimensions)
      throw new EmbeddingServiceError('The job was made with another model');
    const [qv] = await embed(cfg, [prefixesFor(job.model).query + query]);
    const pgv = (await indexes.mode(job)) === 'hnsw' ? await indexes.pgvectorSchema() : null;
    let distance: string;
    if (pgv) {
      void indexes.ensure(job).catch(() => {});
      const v = `${ident(pgv)}.vector(${job.dimensions})`;
      distance = `(e.embedding::${v}) OPERATOR(${ident(pgv)}.<=>) ($1::real[]::${v})`;
    } else distance = `bauta.vec_cosine_distance(e.embedding, $1::real[])`;
    // The job id is a literal so the planner can match the partial HNSW index.
    const { rows } = await ctx.db.query<{ row_key: string; d: number }>(
      `SELECT row_key, d FROM (
         SELECT e.row_key, ${distance} AS d FROM bauta.embeddings e
          WHERE e.job_id = ${lit(job.id)}::uuid ORDER BY ${distance} LIMIT $2) x
        WHERE d <= $3 ORDER BY d, row_key`,
      [qv, candidates, 1 - minSimilarity],
    );
    keys = rows.map((r) => r.row_key);
    for (const r of rows) similarity.set(r.row_key, 1 - Number(r.d));
  } catch (e) {
    if (!(e instanceof EmbeddingServiceError)) throw e;
    semantic = false;
    reason = e.message;
  }
  const t = tableOf(job);
  const rows = await ctx.db.asUser(
    claims,
    async (c) =>
      (
        await c.query<{ k: string; vrank: string | null; trank: string | null; row: Record<string, unknown> }>(
          `WITH v AS (
             SELECT x.key, x.ord FROM unnest($1::text[]) WITH ORDINALITY AS x(key, ord)),
           vs AS (
             SELECT ${keyOf(job, 's')} AS key, to_jsonb(s) AS row FROM ${t} s WHERE ${keyLookup(job, 's', '$1')}),
           vv AS (
             SELECT vs.key, vs.row, row_number() OVER (ORDER BY v.ord) AS rank FROM vs JOIN v ON v.key = vs.key),
           q AS (SELECT websearch_to_tsquery(${lit(job.text_search_config)}::regconfig, $2) AS q),
           ts AS (
             SELECT ${keyOf(job, 's')} AS key, to_jsonb(s) AS row,
                    row_number() OVER (ORDER BY ts_rank_cd(${tsv(job, 's')}, q.q) DESC, ${keyOf(job, 's')}) AS rank
               FROM ${t} s, q
              WHERE ${tsv(job, 's')} @@ q.q
              ORDER BY rank LIMIT $3)
           SELECT coalesce(vv.key, ts.key) AS k, vv.rank AS vrank, ts.rank AS trank, coalesce(vv.row, ts.row) AS row
             FROM vv FULL JOIN ts ON ts.key = vv.key`,
          [keys, query, candidates],
        )
      ).rows,
    { readOnly: true },
  );
  const byKey = new Map(rows.map((r) => [r.k, r]));
  const rank = (field: 'vrank' | 'trank') =>
    rows
      .filter((r) => r[field] !== null)
      .sort((a, b) => Number(a[field]) - Number(b[field]))
      .map((r) => r.k);
  const results = rrf([rank('vrank'), rank('trank')])
    .slice(0, limit)
    .map(({ key: k, score }) => {
      const r = byKey.get(k)!;
      return {
        key: k,
        score,
        similarity: similarity.has(k) ? Math.round(similarity.get(k)! * 10000) / 10000 : null,
        semantic_rank: r.vrank === null ? null : Number(r.vrank),
        text_rank: r.trank === null ? null : Number(r.trank),
        row: r.row,
      };
    });
  return { results, semantic, min_similarity: minSimilarity, ...(reason ? { reason } : {}) };
}

export function embeddingRoutes(
  app: FastifyInstance,
  ctx: Ctx,
  cfg: EmbeddingsConfig,
  worker: EmbeddingWorker,
  indexes: SearchIndexes,
) {
  const { db } = ctx;
  const loadJob = async (by: { id?: string; name?: string }) => {
    const { rows } = by.id
      ? await db.query<Job>(`SELECT ${JOB_COLUMNS} FROM bauta.embedding_jobs WHERE id::text = $1`, [by.id])
      : await db.query<Job>(`SELECT ${JOB_COLUMNS} FROM bauta.embedding_jobs WHERE name = $1`, [by.name]);
    if (!rows[0]) throw new ApiError(404, 'No such search index', 'not_found');
    return rows[0];
  };
  const enqueueAll = async (j: Job) =>
    (
      await db.query(
        `INSERT INTO bauta.embedding_queue (job_id, row_key)
         SELECT $1, ${keyOf(j, 's')} FROM ${tableOf(j)} s
         ON CONFLICT (job_id, row_key) DO UPDATE SET enqueued_at = clock_timestamp(), next_at = clock_timestamp(), attempts = 0, last_error = NULL`,
        [j.id],
      )
    ).rowCount ?? 0;

  app.get('/admin/v1/embeddings', async (req) => {
    await requireService(ctx, req);
    const { rows } = await db.query(
      `SELECT j.id, j.name, j.schema_name AS schema, j.table_name AS table, j.column_name AS column, j.key_columns, j.key_types,
              j.text_search_config::text AS text_search_config, j.model, j.dimensions, j.min_similarity, j.created_at,
              j.last_error, j.last_error_at,
              (SELECT count(*)::int FROM bauta.embeddings e WHERE e.job_id = j.id) AS embedded,
              (SELECT count(*)::int FROM bauta.embedding_queue q WHERE q.job_id = j.id) AS queued,
              (SELECT count(*)::int FROM bauta.embedding_queue q WHERE q.job_id = j.id AND q.attempts > 0) AS retrying
         FROM bauta.embedding_jobs j ORDER BY j.name`,
    );
    for (const r of rows as Job[] & { vector_search?: string }[])
      (r as { vector_search?: string }).vector_search = await indexes.mode(r as Job);
    return {
      service: {
        configured: !!cfg.url,
        model: cfg.model,
        dimensions: cfg.dimensions,
        min_similarity: cfg.minSimilarity,
        pgvector: !!(await indexes.pgvectorSchema()),
        last_error: worker.lastError,
        last_success_at: worker.lastSuccessAt,
      },
      indexes: rows,
    };
  });

  const similarityOf = (v: unknown, fallback: number) => {
    if (v === undefined || v === null || v === '') return fallback;
    const n = Number(v);
    if (!Number.isFinite(n) || n < 0 || n > 1)
      throw new ApiError(400, 'min_similarity is a number from 0 to 1', 'bad_similarity');
    return n;
  };

  app.post<{
    Body: {
      name?: string;
      schema?: string;
      table?: string;
      column?: string;
      text_search_config?: string;
      min_similarity?: number;
    };
  }>('/admin/v1/embeddings', async (req, reply) => {
    const claims = await requireService(ctx, req);
    const b = req.body ?? {};
    const name = String(b.name ?? '');
    if (!NAME_RE.test(name))
      throw new ApiError(
        400,
        'The name is lower-case letters, digits and underscores, starting with a letter',
        'bad_name',
      );
    const schema = String(b.schema ?? 'public');
    const table = String(b.table ?? '');
    const column = String(b.column ?? '');
    if (['bauta', 'auth', 'storage', 'pg_catalog', 'information_schema'].includes(schema))
      throw new ApiError(400, 'Search indexes are for your own tables', 'bad_table');
    const { rows: cols } = await db.query<{ type: string }>(
      `SELECT format_type(a.atttypid, a.atttypmod) AS type FROM pg_attribute a
           JOIN pg_class c ON c.oid = a.attrelid JOIN pg_namespace n ON n.oid = c.relnamespace
          WHERE n.nspname = $1 AND c.relname = $2 AND a.attname = $3 AND a.attnum > 0 AND NOT a.attisdropped AND c.relkind IN ('r', 'p')`,
      [schema, table, column],
    );
    if (!cols[0]) throw new ApiError(404, `No column ${column} in table ${schema}.${table}`, 'not_found');
    if (!/^(text|character varying|character|citext|jsonb?)/.test(cols[0].type))
      throw new ApiError(400, `${column} is ${cols[0].type}; choose a text column`, 'bad_column');
    // The primary key's columns in key order, with their types.
    const { rows: pk } = await db.query<{ attname: string; type: string }>(
      `SELECT a.attname, format_type(a.atttypid, a.atttypmod) AS type
           FROM pg_index i, unnest(i.indkey) WITH ORDINALITY AS k(attnum, ord)
           JOIN pg_attribute a ON a.attnum = k.attnum
          WHERE i.indrelid = ($1 || '.' || $2)::regclass AND i.indisprimary AND a.attrelid = i.indrelid
          ORDER BY k.ord`,
      [ident(schema), ident(table)],
    );
    if (!pk.length) throw new ApiError(400, 'The table needs a primary key', 'no_primary_key');
    if (pk.length > 8) throw new ApiError(400, 'The primary key has more than 8 columns', 'no_primary_key');
    const minSimilarity = similarityOf(b.min_similarity, cfg.minSimilarity);
    const config = String(b.text_search_config ?? 'simple');
    const ok = await db.query(`SELECT 1 FROM pg_ts_config WHERE cfgname = $1`, [config]);
    if (!ok.rowCount) throw new ApiError(400, `PostgreSQL has no text search configuration ${config}`, 'bad_config');
    const client = await db.pool.connect();
    let job: Job;
    try {
      await client.query('BEGIN');
      job = (
        await client.query<Job>(
          `INSERT INTO bauta.embedding_jobs (name, schema_name, table_name, column_name, key_columns, key_types, text_search_config,
                                               model, dimensions, created_by, min_similarity)
             VALUES ($1, $2, $3, $4, $5, $6, $7::regconfig, $8, $9, $10, $11) RETURNING ${JOB_COLUMNS}`,
          [
            name,
            schema,
            table,
            column,
            pk.map((c) => c.attname),
            pk.map((c) => c.type),
            config,
            cfg.model,
            cfg.dimensions,
            (claims.actor as string) ?? claims.sub ?? 'service_role',
            minSimilarity,
          ],
        )
      ).rows[0];
      await client.query(
        `CREATE TRIGGER ${ident(triggerName(job))} AFTER INSERT OR UPDATE OR DELETE ON ${tableOf(job)}
             FOR EACH ROW EXECUTE FUNCTION bauta.embedding_enqueue(${client.escapeLiteral(job.id)}, ${client.escapeLiteral(arrayLiteral(job.key_columns))}, ${client.escapeLiteral(job.column_name)})`,
      );
      await client.query('COMMIT');
    } catch (e) {
      await client.query('ROLLBACK');
      if ((e as { code?: string }).code === '23505')
        throw new ApiError(409, 'That name or column already has a search index', 'exists');
      throw e;
    } finally {
      client.release();
    }
    const queued = await enqueueAll(job);
    // Indexes for large tables build in the background; search works (by scanning) meanwhile.
    void indexes.ensure(job).catch((e) => ctx.log.warn({ err: e }, 'search index build'));
    await audit(ctx, req, claims, 'embeddings.create', job.name, {
      table: `${schema}.${table}`,
      column,
      text_search_config: config,
      min_similarity: minSimilarity,
    });
    return reply.code(201).send({ id: job.id, name: job.name, queued });
  });

  app.patch<{ Params: { id: string }; Body: { min_similarity?: number } }>('/admin/v1/embeddings/:id', async (req) => {
    const claims = await requireService(ctx, req);
    const job = await loadJob({ id: req.params.id });
    const min = similarityOf(req.body?.min_similarity, job.min_similarity);
    await db.query(`UPDATE bauta.embedding_jobs SET min_similarity = $2 WHERE id = $1`, [job.id, min]);
    await audit(ctx, req, claims, 'embeddings.update', job.name, { min_similarity: min });
    return { id: job.id, min_similarity: min };
  });

  app.post<{ Params: { id: string } }>('/admin/v1/embeddings/:id/reembed', async (req) => {
    const claims = await requireService(ctx, req);
    const job = await loadJob({ id: req.params.id });
    const queued = await enqueueAll(job);
    await audit(ctx, req, claims, 'embeddings.reembed', job.name, { queued });
    return { queued };
  });

  app.delete<{ Params: { id: string } }>('/admin/v1/embeddings/:id', async (req, reply) => {
    const claims = await requireService(ctx, req);
    const job = await loadJob({ id: req.params.id });
    const client = await db.pool.connect();
    try {
      await client.query('BEGIN');
      await client.query(`DROP TRIGGER IF EXISTS ${ident(triggerName(job))} ON ${tableOf(job)}`);
      // Only BautaBase's derived vectors and queue go; the table and its rows are untouched.
      await client.query(`DELETE FROM bauta.embedding_jobs WHERE id = $1`, [job.id]);
      await client.query('COMMIT');
    } catch (e) {
      await client.query('ROLLBACK');
      throw e;
    } finally {
      client.release();
    }
    await indexes.drop(job);
    await audit(ctx, req, claims, 'embeddings.delete', job.name, {});
    return reply.code(204).send();
  });

  const searchBody = (req: FastifyRequest) => {
    const b = (req.body ?? {}) as { query?: unknown; limit?: unknown; min_similarity?: unknown };
    const query = typeof b.query === 'string' ? b.query.trim().slice(0, 1000) : '';
    if (!query) throw new ApiError(400, 'Send a query', 'bad_query');
    const limit = Math.min(Math.max(Number(b.limit) || 10, 1), MAX_LIMIT);
    return { query, limit, min: b.min_similarity };
  };

  // Studio's "try it": as the project owner (row level security does not apply).
  app.post<{ Params: { id: string } }>('/admin/v1/embeddings/:id/search', async (req) => {
    const claims = await requireService(ctx, req);
    const job = await loadJob({ id: req.params.id });
    const { query, limit, min } = searchBody(req);
    return search(ctx, cfg, indexes, job, claims, query, limit, similarityOf(min, job.min_similarity));
  });

  // The public search API: the caller's own role, so row level security applies.
  app.post<{ Params: { name: string } }>('/search/v1/:name', async (req) => {
    const claims = await claimsFor(ctx, req);
    if (!NAME_RE.test(req.params.name)) throw new ApiError(404, 'No such search index', 'not_found');
    const job = await loadJob({ name: req.params.name });
    const { query, limit, min } = searchBody(req);
    try {
      return await search(ctx, cfg, indexes, job, claims, query, limit, similarityOf(min, job.min_similarity));
    } catch (e) {
      if ((e as { code?: string }).code === '42501')
        throw new ApiError(403, 'Your role cannot read this table', 'forbidden');
      throw e;
    }
  });
}
