import type { FastifyInstance, FastifyRequest } from 'fastify';
import { audit, claimsFor, requireService, type Ctx } from '../context.js';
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
}

/** RRF's constant: ranks are added as 1 / (k + rank). 60 is the value from the original paper. */
export const RRF_K = 60;
const LEASE_SEC = 120;
const MAX_TEXT = 4000;
const MAX_LIMIT = 100;
const NAME_RE = /^[a-z][a-z0-9_]{0,47}$/;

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
  key_column: string;
  text_search_config: string;
  model: string;
  dimensions: number;
}

const tableOf = (j: Job) => `${ident(j.schema_name)}.${ident(j.table_name)}`;
const triggerName = (j: { id: string }) => `bauta_embed_${j.id.replace(/-/g, '').slice(0, 16)}`;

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
    const job = (await db.query<Job>(`SELECT * FROM bauta.embedding_jobs WHERE id = $1`, [jobId])).rows[0];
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
        `SELECT ${ident(job.key_column)}::text AS k, ${ident(job.column_name)}::text AS t FROM ${tableOf(job)} WHERE ${ident(job.key_column)}::text = ANY($1)`,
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
  semantic_rank: number | null;
  text_rank: number | null;
  row: Record<string, unknown>;
}

/**
 * Hybrid search over one job. The vector half runs on Bauta's own tables and yields candidate keys
 * only; rows are then read with the caller's own role, so row level security decides what comes
 * back, exactly as with the REST API. Both rankings are taken after that filter, then fused.
 */
export async function search(
  ctx: Ctx,
  cfg: EmbeddingsConfig,
  job: Job,
  claims: Parameters<Ctx['db']['asUser']>[0],
  query: string,
  limit: number,
): Promise<{ results: SearchHit[]; semantic: boolean; reason?: string }> {
  const candidates = Math.min(limit * 4, 400);
  let keys: string[] = [];
  let semantic = true;
  let reason: string | undefined;
  try {
    if (!cfg.url) throw new EmbeddingServiceError('No embedding service is configured');
    if (job.model !== cfg.model || job.dimensions !== cfg.dimensions)
      throw new EmbeddingServiceError('The job was made with another model');
    const [qv] = await embed(cfg, [prefixesFor(job.model).query + query]);
    const { rows } = await ctx.db.query<{ row_key: string }>(
      `SELECT row_key FROM bauta.embeddings WHERE job_id = $1 ORDER BY bauta.vec_cosine_distance(embedding, $2::real[]), row_key LIMIT $3`,
      [job.id, qv, candidates],
    );
    keys = rows.map((r) => r.row_key);
  } catch (e) {
    if (!(e instanceof EmbeddingServiceError)) throw e;
    semantic = false;
    reason = e.message;
  }
  const t = tableOf(job);
  const key = ident(job.key_column);
  const col = ident(job.column_name);
  const rows = await ctx.db.asUser(
    claims,
    async (c) =>
      (
        await c.query<{ k: string; vrank: string | null; trank: string | null; row: Record<string, unknown> }>(
          `WITH v AS (
             SELECT x.key, x.ord FROM unnest($1::text[]) WITH ORDINALITY AS x(key, ord)),
           vv AS (
             SELECT v.key, row_number() OVER (ORDER BY v.ord) AS rank FROM v JOIN ${t} s ON s.${key}::text = v.key),
           tt AS (
             SELECT s.${key}::text AS key,
                    row_number() OVER (ORDER BY ts_rank_cd(to_tsvector($2::regconfig, s.${col}::text), q) DESC, s.${key}::text) AS rank
               FROM ${t} s, websearch_to_tsquery($2::regconfig, $3) q
              WHERE to_tsvector($2::regconfig, s.${col}::text) @@ q
              LIMIT $4)
           SELECT s.${key}::text AS k, vv.rank AS vrank, tt.rank AS trank, to_jsonb(s) AS row
             FROM ${t} s LEFT JOIN vv ON vv.key = s.${key}::text LEFT JOIN tt ON tt.key = s.${key}::text
            WHERE vv.key IS NOT NULL OR tt.key IS NOT NULL`,
          [keys, job.text_search_config, query, candidates],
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
        semantic_rank: r.vrank === null ? null : Number(r.vrank),
        text_rank: r.trank === null ? null : Number(r.trank),
        row: r.row,
      };
    });
  return { results, semantic, ...(reason ? { reason } : {}) };
}

export function embeddingRoutes(app: FastifyInstance, ctx: Ctx, cfg: EmbeddingsConfig, worker: EmbeddingWorker) {
  const { db } = ctx;
  const loadJob = async (by: { id?: string; name?: string }) => {
    const { rows } = by.id
      ? await db.query<Job>(`SELECT * FROM bauta.embedding_jobs WHERE id::text = $1`, [by.id])
      : await db.query<Job>(`SELECT * FROM bauta.embedding_jobs WHERE name = $1`, [by.name]);
    if (!rows[0]) throw new ApiError(404, 'No such search index', 'not_found');
    return rows[0];
  };
  const enqueueAll = async (j: Job) =>
    (
      await db.query(
        `INSERT INTO bauta.embedding_queue (job_id, row_key)
         SELECT $1, ${ident(j.key_column)}::text FROM ${tableOf(j)} WHERE ${ident(j.key_column)} IS NOT NULL
         ON CONFLICT (job_id, row_key) DO UPDATE SET enqueued_at = clock_timestamp(), next_at = clock_timestamp(), attempts = 0, last_error = NULL`,
        [j.id],
      )
    ).rowCount ?? 0;

  app.get('/admin/v1/embeddings', async (req) => {
    await requireService(ctx, req);
    const { rows } = await db.query(
      `SELECT j.id, j.name, j.schema_name AS schema, j.table_name AS table, j.column_name AS column, j.key_column,
              j.text_search_config::text AS text_search_config, j.model, j.dimensions, j.created_at, j.last_error, j.last_error_at,
              (SELECT count(*)::int FROM bauta.embeddings e WHERE e.job_id = j.id) AS embedded,
              (SELECT count(*)::int FROM bauta.embedding_queue q WHERE q.job_id = j.id) AS queued,
              (SELECT count(*)::int FROM bauta.embedding_queue q WHERE q.job_id = j.id AND q.attempts > 0) AS retrying
         FROM bauta.embedding_jobs j ORDER BY j.name`,
    );
    return {
      service: {
        configured: !!cfg.url,
        model: cfg.model,
        dimensions: cfg.dimensions,
        last_error: worker.lastError,
        last_success_at: worker.lastSuccessAt,
      },
      indexes: rows,
    };
  });

  app.post<{ Body: { name?: string; schema?: string; table?: string; column?: string; text_search_config?: string } }>(
    '/admin/v1/embeddings',
    async (req, reply) => {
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
      const { rows: pk } = await db.query<{ attname: string }>(
        `SELECT a.attname FROM pg_index i JOIN pg_attribute a ON a.attrelid = i.indrelid AND a.attnum = ANY(i.indkey)
          WHERE i.indrelid = ($1 || '.' || $2)::regclass AND i.indisprimary`,
        [ident(schema), ident(table)],
      );
      if (pk.length !== 1) throw new ApiError(400, 'The table needs a primary key of one column', 'no_primary_key');
      const config = String(b.text_search_config ?? 'simple');
      const ok = await db.query(`SELECT 1 FROM pg_ts_config WHERE cfgname = $1`, [config]);
      if (!ok.rowCount) throw new ApiError(400, `PostgreSQL has no text search configuration ${config}`, 'bad_config');
      const client = await db.pool.connect();
      let job: Job;
      try {
        await client.query('BEGIN');
        job = (
          await client.query<Job>(
            `INSERT INTO bauta.embedding_jobs (name, schema_name, table_name, column_name, key_column, text_search_config, model, dimensions, created_by)
             VALUES ($1, $2, $3, $4, $5, $6::regconfig, $7, $8, $9) RETURNING *`,
            [
              name,
              schema,
              table,
              column,
              pk[0].attname,
              config,
              cfg.model,
              cfg.dimensions,
              (claims.actor as string) ?? claims.sub ?? 'service_role',
            ],
          )
        ).rows[0];
        await client.query(
          `CREATE TRIGGER ${ident(triggerName(job))} AFTER INSERT OR UPDATE OR DELETE ON ${tableOf(job)}
             FOR EACH ROW EXECUTE FUNCTION bauta.embedding_enqueue(${client.escapeLiteral(job.id)}, ${client.escapeLiteral(job.key_column)}, ${client.escapeLiteral(job.column_name)})`,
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
      await audit(ctx, req, claims, 'embeddings.create', job.name, {
        table: `${schema}.${table}`,
        column,
        text_search_config: config,
      });
      return reply.code(201).send({ id: job.id, name: job.name, queued });
    },
  );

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
      // Only Bauta's derived vectors and queue go; the table and its rows are untouched.
      await client.query(`DELETE FROM bauta.embedding_jobs WHERE id = $1`, [job.id]);
      await client.query('COMMIT');
    } catch (e) {
      await client.query('ROLLBACK');
      throw e;
    } finally {
      client.release();
    }
    await audit(ctx, req, claims, 'embeddings.delete', job.name, {});
    return reply.code(204).send();
  });

  const searchBody = (req: FastifyRequest) => {
    const b = (req.body ?? {}) as { query?: unknown; limit?: unknown };
    const query = typeof b.query === 'string' ? b.query.trim().slice(0, 1000) : '';
    if (!query) throw new ApiError(400, 'Send a query', 'bad_query');
    const limit = Math.min(Math.max(Number(b.limit) || 10, 1), MAX_LIMIT);
    return { query, limit };
  };

  // Studio's "try it": as the project owner (row level security does not apply).
  app.post<{ Params: { id: string } }>('/admin/v1/embeddings/:id/search', async (req) => {
    const claims = await requireService(ctx, req);
    const job = await loadJob({ id: req.params.id });
    const { query, limit } = searchBody(req);
    return search(ctx, cfg, job, claims, query, limit);
  });

  // The public search API: the caller's own role, so row level security applies.
  app.post<{ Params: { name: string } }>('/search/v1/:name', async (req) => {
    const claims = await claimsFor(ctx, req);
    if (!NAME_RE.test(req.params.name)) throw new ApiError(404, 'No such search index', 'not_found');
    const job = await loadJob({ name: req.params.name });
    const { query, limit } = searchBody(req);
    try {
      return await search(ctx, cfg, job, claims, query, limit);
    } catch (e) {
      if ((e as { code?: string }).code === '42501')
        throw new ApiError(403, 'Your role cannot read this table', 'forbidden');
      throw e;
    }
  });
}
