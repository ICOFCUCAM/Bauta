import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { claimsFor, requireService, type Ctx } from '../context.js';
import { ident } from '../db/index.js';
import {
  ApiError,
  Params,
  insertSql,
  limitClause,
  orderClause,
  qualified,
  selectList,
  updateSet,
  whereClause,
} from './query.js';

type Query = Record<string, string | string[]>;

function single(q: Query, key: string): string | undefined {
  const v = q[key];
  return Array.isArray(v) ? v[v.length - 1] : v;
}

function prefer(req: FastifyRequest): Record<string, string> {
  const out: Record<string, string> = {};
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

/** Single-object responses (Accept: application/vnd.pgrst.object+json) like PostgREST. */
function respond(req: FastifyRequest, reply: FastifyReply, rows: unknown[], status = 200) {
  if (String(req.headers.accept ?? '').includes('application/vnd.pgrst.object+json')) {
    if (rows.length !== 1) throw new ApiError(406, `Expected exactly one row, got ${rows.length}`, 'not_single');
    return reply.code(status).send(rows[0]);
  }
  return reply.code(status).send(rows);
}

export function restRoutes(app: FastifyInstance, ctx: Ctx) {
  const { db, schema } = ctx;

  async function tableOr404(name: string) {
    const t = await schema.table(name);
    if (!t) throw new ApiError(404, `Relation "${name}" does not exist`, 'unknown_relation');
    return t;
  }

  // OpenAPI-ish description of what is exposed (service role only — avoids handing attackers a map).
  app.get('/rest/v1/', async (req) => {
    await requireService(ctx, req);
    await schema.load();
    return {
      tables: [...schema.tables.values()].map((t) => ({
        name: t.name,
        kind: t.kind,
        primary_key: t.primaryKey,
        columns: [...t.columns.values()],
      })),
      functions: [...schema.functions.values()],
    };
  });

  app.post('/rest/v1/_reload', async (req) => {
    await requireService(ctx, req);
    await schema.load();
    return { tables: schema.tables.size, functions: schema.functions.size };
  });

  app.get('/rest/v1/:table', { exposeHeadRoute: false }, async (req, reply) => {
    const claims = await claimsFor(ctx, req);
    const t = await tableOr404((req.params as { table: string }).table);
    const q = req.query as Query;
    const p = new Params();
    const where = whereClause(t, q, p);
    const sql = `SELECT ${selectList(t, single(q, 'select'))} FROM ${qualified(t)}${where}${orderClause(t, single(q, 'order'))}${limitClause(single(q, 'limit'), single(q, 'offset'))}`;
    const countMode = prefer(req).count;
    const { rows, total } = await db.asUser(claims, async (c) => {
      const r = await c.query(sql, p.values);
      let total: number | undefined;
      if (countMode === 'exact') {
        const cp = new Params();
        const cw = whereClause(t, q, cp);
        total = Number((await c.query(`SELECT count(*) AS n FROM ${qualified(t)}${cw}`, cp.values)).rows[0].n);
      }
      return { rows: r.rows, total };
    });
    const offset = Number(single(q, 'offset') ?? 0);
    reply.header('Content-Range', `${rows.length ? `${offset}-${offset + rows.length - 1}` : '*'}/${total ?? '*'}`);
    return respond(req, reply, rows);
  });

  app.head('/rest/v1/:table', async (req, reply) => {
    const claims = await claimsFor(ctx, req);
    const t = await tableOr404((req.params as { table: string }).table);
    const p = new Params();
    const where = whereClause(t, req.query as Query, p);
    const n = await db.asUser(
      claims,
      async (c) => (await c.query(`SELECT count(*) AS n FROM ${qualified(t)}${where}`, p.values)).rows[0].n,
    );
    reply.header('Content-Range', `*/${n}`);
    return reply.code(200).send();
  });

  app.post('/rest/v1/:table', async (req, reply) => {
    const claims = await claimsFor(ctx, req);
    const t = await tableOr404((req.params as { table: string }).table);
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
    const sql = insertSql(t, rows, p, {
      upsert: resolution === 'merge-duplicates' || resolution === 'ignore-duplicates',
      ignoreDuplicates: resolution === 'ignore-duplicates',
      onConflict: single(q, 'on_conflict'),
      returning: selectList(t, single(q, 'select')),
    });
    const result = await db.asUser(claims, (c) => c.query(sql, p.values));
    if (pref.return === 'representation') return respond(req, reply, result.rows, 201);
    return reply.code(201).send();
  });

  app.patch('/rest/v1/:table', async (req, reply) => {
    const claims = await claimsFor(ctx, req);
    const t = await tableOr404((req.params as { table: string }).table);
    const q = req.query as Query;
    if (!hasFilter(q))
      throw new ApiError(400, 'PATCH requires at least one filter (refusing to update every row)', 'missing_filter');
    const body = req.body as Record<string, unknown>;
    if (!body || typeof body !== 'object' || Array.isArray(body)) throw new ApiError(400, 'Body must be a JSON object');
    const p = new Params();
    const set = updateSet(t, body, p);
    const sql = `UPDATE ${qualified(t)} SET ${set}${whereClause(t, q, p)} RETURNING ${selectList(t, single(q, 'select'))}`;
    const result = await db.asUser(claims, (c) => c.query(sql, p.values));
    if (prefer(req).return === 'representation') return respond(req, reply, result.rows);
    return reply.code(204).send();
  });

  app.delete('/rest/v1/:table', async (req, reply) => {
    const claims = await claimsFor(ctx, req);
    const t = await tableOr404((req.params as { table: string }).table);
    const q = req.query as Query;
    if (!hasFilter(q))
      throw new ApiError(400, 'DELETE requires at least one filter (refusing to delete every row)', 'missing_filter');
    const p = new Params();
    const sql = `DELETE FROM ${qualified(t)}${whereClause(t, q, p)} RETURNING ${selectList(t, single(q, 'select'))}`;
    const result = await db.asUser(claims, (c) => c.query(sql, p.values));
    if (prefer(req).return === 'representation') return respond(req, reply, result.rows);
    return reply.code(204).send();
  });

  // Remote procedure calls: POST /rest/v1/rpc/fn {"arg": value}
  const rpc = async (req: FastifyRequest, reply: FastifyReply) => {
    const claims = await claimsFor(ctx, req);
    const name = (req.params as { fn: string }).fn;
    const fn = await schema.fn(name);
    if (!fn) throw new ApiError(404, `Function "${name}" does not exist`, 'unknown_function');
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
    const result = await db.asUser(claims, (c) => c.query(sql, p.values));
    // Scalar functions come back as a single column named after the function.
    if (!fn.returnsSet && result.rows.length === 1 && result.fields.length === 1 && result.fields[0].name === fn.name) {
      return reply.type('application/json').send(JSON.stringify(result.rows[0][fn.name]));
    }
    return reply.send(result.rows);
  };
  app.post('/rest/v1/rpc/:fn', rpc);
  app.get('/rest/v1/rpc/:fn', rpc);
}
