import type pg from 'pg';
import { branchSchema } from '../branches/scope.js';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { claimsFor as resolveClaims, requireService, type Ctx } from '../context.js';
import { ident, ownerMode, runAsOwner } from '../db/index.js';
import { SERVICE_KEY_ACTOR } from '../admin/access.js';
import { hiddenSchema, readOnlySchema } from './studio-schemas.js';
import type { Claims, Database } from '../db/index.js';
import { API_TYPES, ApiError, Params, setMaxRows, insertSql, qualified, updateSet, whereClause } from './query.js';
import { planRead, topLevelQuery } from './embed.js';
import { generateTypes } from './typegen.js';
import { tablesOpenApi } from './openapi-tables.js';
import { generateTypesFor, TYPE_LANGS, type TypeLang } from './typegen-langs.js';
import { deprecationHeaders, type SchemaCache, type Table } from './schema.js';

type Query = Record<string, string | string[]>;

function single(q: Query, key: string): string | undefined {
  const v = q[key];
  return Array.isArray(v) ? v[v.length - 1] : v;
}

type CountMode = 'exact' | 'planned' | 'estimated';
/** With Prefer: count=estimated, totals under this many rows (by the planner's estimate) are counted exactly. */
export const ESTIMATE_EXACT_BELOW = 10_000;
const countMode = (v: string | undefined): CountMode | false =>
  v === 'exact' || v === 'planned' || v === 'estimated' ? v : false;

function prefer(req: FastifyRequest): Record<string, string> {
  // No prototype: a header can't name __proto__ or constructor into it.
  const out: Record<string, string> = Object.create(null);
  const h = req.headers.prefer;
  const raw = Array.isArray(h) ? h.join(',') : (h ?? '');
  for (const part of raw.split(',')) {
    const [k, v] = part.trim().split('=');
    if (k) out[k.trim()] = (v ?? '').trim();
  }
  return out;
}

function hasFilter(q: Query) {
  return Object.keys(q).some((k) => !['select', 'order', 'limit', 'offset', 'on_conflict', 'columns'].includes(k));
}

/** A CSV cell (RFC 4180); objects and arrays as JSON, NULL as an empty cell. */
function csvCell(v: unknown): string {
  if (v === null || v === undefined) return '';
  const s = v instanceof Date ? v.toISOString() : typeof v === 'object' ? JSON.stringify(v) : String(v);
  return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

export function toCsv(rows: Record<string, unknown>[], columns?: string[]): string {
  const cols = columns ?? (rows[0] ? Object.keys(rows[0]) : []);
  if (!cols.length) return '';
  return (
    [cols.map(csvCell).join(','), ...rows.map((r) => cols.map((c) => csvCell(r[c])).join(','))].join('\r\n') + '\r\n'
  );
}

/**
 * Single-object responses (Accept: application/vnd.pgrst.object+json) and CSV (Accept: text/csv),
 * like PostgREST.
 */
function respond(req: FastifyRequest, reply: FastifyReply, rows: unknown[], status = 200, columns?: string[]) {
  const accept = String(req.headers.accept ?? '');
  if (accept.includes('application/vnd.pgrst.object+json')) {
    if (rows.length !== 1) throw new ApiError(406, `Expected exactly one row, got ${rows.length}`, 'not_single');
    return reply.code(status).send(rows[0]);
  }
  if (/\btext\/csv\b/.test(accept))
    return reply
      .code(status)
      .type('text/csv; charset=utf-8')
      .send(toCsv(rows as Record<string, unknown>[], columns));
  return reply.code(status).send(rows);
}

/** `Range: 0-24` (PostgREST pagination): the offset and limit it asks for. */
export function parseRange(header: string | string[] | undefined): { offset: number; limit?: number } | undefined {
  const raw = Array.isArray(header) ? header[0] : header;
  if (!raw) return undefined;
  const m = /^\s*(?:items=)?(\d+)-(\d*)\s*$/.exec(raw);
  if (!m) throw new ApiError(416, 'Range must look like 0-24', 'invalid_range');
  const from = Number(m[1]);
  if (m[2] === '') return { offset: from };
  const to = Number(m[2]);
  if (to < from) throw new ApiError(416, 'Range end is before its start', 'invalid_range');
  return { offset: from, limit: to - from + 1 };
}

export function restRoutes(app: FastifyInstance, ctx: Ctx) {
  const { db } = ctx;
  /** The schema cache: the branch's inside a request on a branch (Studio's branch switcher). */
  const schemaNow = () => branchSchema() ?? ctx.schema;
  const aggregates = ctx.cfg.apiAggregates;

  /**
   * The request's claims, once the Data API settings allow it: with API_ENABLED off only the
   * service role (secret keys, Studio) gets through. Applies the live API_MAX_ROWS as well.
   */
  async function claimsFor(c: Ctx, req: FastifyRequest): Promise<Claims> {
    setMaxRows(c.cfg.dataApi.maxRows);
    const claims = await resolveClaims(c, req);
    if (!c.cfg.dataApi.enabled && claims.role !== 'service_role')
      throw new ApiError(503, 'The Data API is turned off for this project', 'data_api_disabled');
    return claims;
  }
  /** search_path for a statement on `schema`: it, then API_EXTRA_SEARCH_PATH (as in PostgREST). */
  const searchPath = (schema: string, readOnly?: boolean) => {
    const extra = ctx.cfg.dataApi.extraSearchPath;
    return { readOnly, searchPath: extra.length ? [schema, ...extra.filter((x) => x !== schema)] : undefined };
  };

  /**
   * The schema a request works on: Accept-Profile for reads, Content-Profile for writes (as in
   * PostgREST); the first exposed schema by default. The answer names it in Content-Profile.
   */
  function profile(req: FastifyRequest, reply: FastifyReply, write: boolean): SchemaCache {
    const name = profileName(req, write);
    if (!name) return schemaNow();
    const cache = schemaNow().profiles.get(name);
    if (!cache)
      throw new ApiError(
        406,
        `The schema must be one of the following: ${[...schemaNow().profiles.keys()].join(', ')}`,
        'unknown_schema',
      );
    reply.header('Content-Profile', name);
    return cache;
  }

  function profileName(req: FastifyRequest, write: boolean): string | undefined {
    const h = req.headers[write ? 'content-profile' : 'accept-profile'];
    return (Array.isArray(h) ? h[0] : h)?.trim() || undefined;
  }

  /**
   * Tables: like profile(), and Studio's table editor may also name a schema the API doesn't
   * expose (gap batch 9). That works only for the service role, with the SQL permission the same
   * access would take in the SQL editor (sql:read to browse, sql:write to change rows), and runs
   * as the database owner, as the SQL editor does. BautaBase's own schemas never open; platform
   * schemas (auth, storage...) are read-only.
   */
  async function tableProfile(
    req: FastifyRequest,
    reply: FastifyReply,
    write: boolean,
    claims: Claims,
  ): Promise<[SchemaCache, Claims]> {
    const name = profileName(req, write);
    if (!name || schemaNow().profiles.has(name)) return [profile(req, reply, write), claims];
    const unknown = () =>
      new ApiError(
        406,
        `The schema must be one of the following: ${[...schemaNow().profiles.keys()].join(', ')}`,
        'unknown_schema',
      );
    if (claims.role !== 'service_role' || hiddenSchema(name)) throw unknown();
    const need = write ? 'sql:write' : 'sql:read';
    if (!(req.adminActor ?? SERVICE_KEY_ACTOR).permissions.has(need))
      throw new ApiError(
        403,
        `Tables outside the API's schemas need the ${need} permission`,
        'insufficient_permission',
      );
    if (write && readOnlySchema(name))
      throw new ApiError(403, `The ${name} schema is managed by BautaBase and is read-only here`, 'read_only_schema');
    const cache = await schemaNow().studioProfile(name);
    if (!cache) throw unknown();
    reply.header('Content-Profile', name);
    return [cache, runAsOwner(claims, write ? 'write' : 'read')];
  }

  async function tableOr404(cache: SchemaCache, name: string, reply?: FastifyReply) {
    const t = await cache.table(name);
    if (!t) throw new ApiError(404, `Relation "${name}" does not exist`, 'unknown_relation');
    // A deprecated table or view says so on every answer (D-12).
    if (reply && t.deprecation) reply.headers(deprecationHeaders(t.deprecation));
    return t;
  }

  // OpenAPI-ish description of what is exposed (service role only — avoids handing attackers a map).
  app.get('/rest/v1/', async (req, reply) => {
    await requireService(ctx, req);
    await schemaNow().load();
    // OpenAPI 3.1 for the tables, views and functions, when asked for as PostgREST does (M5.5).
    if (/application\/openapi\+json/.test(String(req.headers.accept ?? '')))
      return reply.type('application/openapi+json; charset=utf-8').send(tablesOpenApi(schemaNow()));
    return {
      tables: [...schemaNow().tables.values()].map((t) => ({
        name: t.name,
        kind: t.kind,
        primary_key: t.primaryKey,
        columns: [...t.columns.values()],
      })),
      functions: [...schemaNow().functions.values()],
    };
  });

  // Types for the exposed schema (like `supabase gen types typescript`); ?lang= python, dart,
  // swift, kotlin or csharp for the other clients (M5.4). TypeScript stays the default.
  app.get('/rest/v1/_types', async (req, reply) => {
    await requireService(ctx, req);
    const lang = String((req.query as { lang?: string }).lang ?? 'typescript').toLowerCase() as TypeLang;
    if (!TYPE_LANGS.includes(lang))
      throw new ApiError(400, `lang must be one of ${TYPE_LANGS.join(', ')}`, 'invalid_lang');
    await schemaNow().load();
    const text = lang === 'typescript' ? generateTypes(schemaNow()) : generateTypesFor(lang, schemaNow());
    return reply.type('text/plain; charset=utf-8').send(text);
  });

  app.post('/rest/v1/_reload', async (req) => {
    await requireService(ctx, req);
    await schemaNow().load();
    return { tables: schemaNow().tables.size, functions: schemaNow().functions.size };
  });

  /**
   * Run a read plan; `count` adds a total computed with the same filters: exact (count(*)), planned
   * (the planner's estimate, no scan), or estimated (exact when the estimate is under ESTIMATE_EXACT_BELOW
   * rows, the estimate otherwise), as PostgREST's Prefer: count= does.
   */
  async function read(
    cache: SchemaCache,
    claims: Claims,
    t: Table,
    q: Query,
    withCount: CountMode | false,
    route?: { req: FastifyRequest; reply: FastifyReply },
  ) {
    const p = new Params();
    const plan = planRead(cache, t, q, p, { aggregates });
    const where = plan.conditions.length ? ` WHERE ${plan.conditions.join(' AND ')}` : '';
    const from = `${qualified(t)} AS t0`;
    const sql = `SELECT ${plan.select} FROM ${from}${where}${plan.group}${plan.order}${plan.limit}`;
    // The count reuses the same select (and therefore the same bind parameters), without paging.
    const inner = `SELECT ${plan.select} FROM ${from}${where}${plan.group}`;
    const countSql = `SELECT count(*) AS n FROM (${inner}) AS counted`;
    const planned = async (c: pg.PoolClient) =>
      Number(
        (
          (await c.query(`EXPLAIN (FORMAT JSON) ${inner}`, p.values)).rows[0]['QUERY PLAN'] as {
            Plan: { 'Plan Rows': number };
          }[]
        )[0].Plan['Plan Rows'],
      );
    const count = async (c: pg.PoolClient) => {
      if (withCount === 'planned') return planned(c);
      if (withCount === 'estimated') {
        const estimate = await planned(c);
        if (estimate >= ESTIMATE_EXACT_BELOW) return estimate;
      }
      return Number((await c.query(countSql, p.values)).rows[0].n);
    };
    const run = (via: Database) =>
      via.asUser(
        claims,
        async (c) => {
          const r = await c.query({ text: sql, values: p.values, types: API_TYPES });
          const total = withCount ? await count(c) : undefined;
          return { rows: r.rows, columns: r.fields.map((f) => f.name), total };
        },
        searchPath(t.schema),
      );
    // A read replica answers when one is healthy; it falls back to the primary on its own errors.
    const replicas = ctx.replicas;
    // Studio's owner reads (gap batch 9) stay on the primary.
    if (!route || !replicas || ownerMode(claims)) return run(db);
    return replicas.read(replicas.route(route.req, route.reply), route.reply, run);
  }

  /** Wrap a data-modifying statement so the response can embed related resources. */
  function returning(cache: SchemaCache, t: Table, q: Query, p: Params, mutation: string) {
    const plan = planRead(cache, t, q, p, { topFilters: false });
    return `WITH t0 AS (${mutation} RETURNING *) SELECT ${plan.select} FROM t0`;
  }

  app.get('/rest/v1/:table', { exposeHeadRoute: false }, async (req, reply) => {
    const [cache, claims] = await tableProfile(req, reply, false, await claimsFor(ctx, req));
    const t = await tableOr404(cache, (req.params as { table: string }).table, reply);
    const q = { ...(req.query as Query) };
    // Range: 0-24 pages like limit/offset; explicit limit and offset win.
    const range = parseRange(req.headers.range);
    if (range) {
      if (q.offset === undefined) q.offset = String(range.offset);
      if (q.limit === undefined && range.limit !== undefined) q.limit = String(range.limit);
    }
    const mode = countMode(prefer(req).count);
    const { rows, columns, total } = await read(cache, claims, t, q, mode, { req, reply });
    const offset = Number(single(q, 'offset') ?? 0);
    // Only an exact count can say a range is past the end; an estimate may be wrong.
    if (mode === 'exact' && total !== undefined && offset > 0 && offset >= total) {
      reply.header('Content-Range', `*/${total}`);
      throw new ApiError(416, `Requested range starts at ${offset}, past the ${total} rows`, 'range_not_satisfiable');
    }
    reply.header('Content-Range', `${rows.length ? `${offset}-${offset + rows.length - 1}` : '*'}/${total ?? '*'}`);
    // 206 when the answer is a known part of the whole.
    const partial = total !== undefined && rows.length < total;
    return respond(req, reply, rows, partial ? 206 : 200, columns);
  });

  app.head('/rest/v1/:table', async (req, reply) => {
    const [cache, claims] = await tableProfile(req, reply, false, await claimsFor(ctx, req));
    const t = await tableOr404(cache, (req.params as { table: string }).table, reply);
    const mode = countMode(prefer(req).count) || 'exact';
    const { total } = await read(cache, claims, t, { ...(req.query as Query), limit: '0' }, mode, { req, reply });
    reply.header('Content-Range', `*/${total}`);
    return reply.code(200).send();
  });

  app.post('/rest/v1/:table', async (req, reply) => {
    const [cache, claims] = await tableProfile(req, reply, true, await claimsFor(ctx, req));
    const t = await tableOr404(cache, (req.params as { table: string }).table, reply);
    if (t.kind !== 'table') throw new ApiError(405, 'Cannot insert into a view');
    const body = req.body;
    const rows = (Array.isArray(body) ? body : [body]) as Record<string, unknown>[];
    if (rows.length === 0 || rows.some((r) => !r || typeof r !== 'object' || Array.isArray(r))) {
      throw new ApiError(400, 'Body must be a JSON object or an array of objects');
    }
    if (rows.length > 1000) throw new ApiError(413, 'At most 1000 rows per request');
    const pref = prefer(req);
    const q = req.query as Query;
    const p = new Params();
    const resolution = pref.resolution;
    const insert = insertSql(t, rows, p, {
      upsert: resolution === 'merge-duplicates' || resolution === 'ignore-duplicates',
      ignoreDuplicates: resolution === 'ignore-duplicates',
      onConflict: single(q, 'on_conflict'),
    });
    const representation = pref.return === 'representation';
    const sql = representation ? returning(cache, t, q, p, insert) : insert;
    const result = await db.asUser(
      claims,
      (c) => c.query({ text: sql, values: p.values, types: API_TYPES }),
      searchPath(t.schema),
    );
    if (representation)
      return respond(
        req,
        reply,
        result.rows,
        201,
        result.fields.map((f) => f.name),
      );
    return reply.code(201).send();
  });

  app.patch('/rest/v1/:table', async (req, reply) => {
    const [cache, claims] = await tableProfile(req, reply, true, await claimsFor(ctx, req));
    const t = await tableOr404(cache, (req.params as { table: string }).table, reply);
    const q = req.query as Query;
    const top = topLevelQuery(q);
    if (!hasFilter(top))
      throw new ApiError(400, 'PATCH requires at least one filter (refusing to update every row)', 'missing_filter');
    const body = req.body as Record<string, unknown>;
    if (!body || typeof body !== 'object' || Array.isArray(body)) throw new ApiError(400, 'Body must be a JSON object');
    const p = new Params();
    const update = `UPDATE ${qualified(t)} SET ${updateSet(t, body, p)}${whereClause(t, top, p)}`;
    const representation = prefer(req).return === 'representation';
    const sql = representation ? returning(cache, t, q, p, update) : update;
    const result = await db.asUser(
      claims,
      (c) => c.query({ text: sql, values: p.values, types: API_TYPES }),
      searchPath(t.schema),
    );
    if (representation) return respond(req, reply, result.rows);
    return reply.code(204).send();
  });

  app.delete('/rest/v1/:table', async (req, reply) => {
    const [cache, claims] = await tableProfile(req, reply, true, await claimsFor(ctx, req));
    const t = await tableOr404(cache, (req.params as { table: string }).table, reply);
    const q = req.query as Query;
    const top = topLevelQuery(q);
    if (!hasFilter(top))
      throw new ApiError(400, 'DELETE requires at least one filter (refusing to delete every row)', 'missing_filter');
    const p = new Params();
    const del = `DELETE FROM ${qualified(t)}${whereClause(t, top, p)}`;
    const representation = prefer(req).return === 'representation';
    const sql = representation ? returning(cache, t, q, p, del) : del;
    const result = await db.asUser(
      claims,
      (c) => c.query({ text: sql, values: p.values, types: API_TYPES }),
      searchPath(t.schema),
    );
    if (representation) return respond(req, reply, result.rows);
    return reply.code(204).send();
  });

  // Remote procedure calls: POST /rest/v1/rpc/fn {"arg": value}
  const rpc = async (req: FastifyRequest, reply: FastifyReply) => {
    const claims = await claimsFor(ctx, req);
    const name = (req.params as { fn: string }).fn;
    // A GET rpc reads (Accept-Profile); a POST may write (Content-Profile).
    const fn = await profile(req, reply, req.method !== 'GET').fn(name);
    if (!fn) throw new ApiError(404, `Function "${name}" does not exist`, 'unknown_function');
    if (fn.deprecation) reply.headers(deprecationHeaders(fn.deprecation));
    const args = (req.method === 'GET' ? req.query : (req.body ?? {})) as Record<string, unknown>;
    if (typeof args !== 'object' || Array.isArray(args)) throw new ApiError(400, 'Arguments must be a JSON object');
    const known = new Map(fn.args.map((a) => [a.name, a]));
    const p = new Params();
    const named = Object.entries(args).map(([k, v]) => {
      const a = known.get(k);
      if (!a) throw new ApiError(400, `Function "${name}" has no argument "${k}"`);
      const val = v !== null && typeof v === 'object' && !a.type.endsWith('[]') ? JSON.stringify(v) : v;
      return `${ident(k)} => ${p.add(val)}::${a.type}`;
    });
    // a.type comes from pg's format_type() for this function, not from the request.
    const sql = `SELECT * FROM ${ident(fn.schema)}.${ident(fn.name)}(${named.join(', ')})`;
    // As in PostgREST, a GET (or HEAD) call runs in a READ ONLY transaction: reading never changes
    // data, whatever the function does (read-only credentials, such as a read-only impersonation,
    // are otherwise only checked by HTTP method).
    const readOnly = req.method === 'GET' || req.method === 'HEAD';
    const run = (via: Database) =>
      via.asUser(
        claims,
        (c) => c.query({ text: sql, values: p.values, types: API_TYPES }),
        searchPath(fn.schema, readOnly),
      );
    // A GET call is read-only, so a healthy read replica may answer it (M6.5), as for table reads;
    // a function that tries to write fails there and is answered by the primary, which refuses it
    // the same way (READ ONLY). Studio's owner calls stay on the primary.
    const replicas = ctx.replicas;
    const result =
      readOnly && replicas && !ownerMode(claims)
        ? await replicas.read(replicas.route(req, reply), reply, run)
        : await run(db);
    // Scalar functions come back as a single column named after the function.
    if (!fn.returnsSet && result.rows.length === 1 && result.fields.length === 1 && result.fields[0].name === fn.name) {
      return reply.type('application/json').send(JSON.stringify(result.rows[0][fn.name]));
    }
    return reply.send(result.rows);
  };
  app.post('/rest/v1/rpc/:fn', rpc);
  app.get('/rest/v1/rpc/:fn', rpc);
}
