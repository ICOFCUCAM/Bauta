import type { FastifyInstance, FastifyRequest } from 'fastify';
import { SERVICE_KEY_ACTOR } from '../admin/access.js';
import { audit, requireService, type Ctx } from '../context.js';
import { ApiError } from '../rest/query.js';
import { metricSeries, parseRange, type Range } from './analytics.js';
import { logQuery, type LogFilter } from './explorer.js';
import { LOG_TEMPLATES, LOG_VIEWS, runLogSql } from './log-sql.js';
import type { PgLogCollector } from './pglogs.js';
import { LEVELS } from './telemetry.js';

/**
 * Logs and reports (gap batch 5): SQL over logs with templates and saved queries, the top values
 * of a log field, where PostgreSQL's server log comes from, and custom reports (saved pages of
 * charts built from metrics, request statistics or log queries).
 */

const TOP_FIELDS = ['path', 'route', 'ip', 'user_id', 'status', 'event', 'service', 'user_agent', 'role', 'method'];
const UUID = /^[0-9a-f-]{36}$/i;

/** A block of a custom report. */
export interface ReportBlock {
  title: string;
  kind: 'metric' | 'requests' | 'sql';
  chart?: 'bar' | 'table';
  metric?: string;
  agg?: 'avg' | 'max' | 'sum';
  service?: string;
  measure?: 'requests' | 'errors' | 'error_rate' | 'avg_ms' | 'bytes_out';
  sql?: string;
}

export function validateBlocks(raw: unknown): ReportBlock[] {
  if (!Array.isArray(raw)) throw new ApiError(400, 'blocks must be an array');
  if (raw.length > 30) throw new ApiError(400, 'At most 30 blocks in a report');
  return raw.map((b, i) => {
    const x = (b ?? {}) as Record<string, unknown>;
    const at = `blocks[${i}]`;
    const title = String(x.title ?? '').trim();
    if (!title || title.length > 100) throw new ApiError(400, `${at}.title is required (up to 100 characters)`);
    const chart = x.chart === 'table' ? 'table' : 'bar';
    switch (x.kind) {
      case 'metric': {
        const metric = String(x.metric ?? '');
        if (!/^[a-z0-9_]{1,80}$/.test(metric)) throw new ApiError(400, `${at}.metric is a metric name`);
        const agg = x.agg === 'max' || x.agg === 'sum' ? x.agg : 'avg';
        return { title, kind: 'metric', chart, metric, agg };
      }
      case 'requests': {
        const measures = ['requests', 'errors', 'error_rate', 'avg_ms', 'bytes_out'] as const;
        const measure = measures.includes(x.measure as never) ? (x.measure as ReportBlock['measure']) : 'requests';
        const service = x.service ? String(x.service) : undefined;
        if (service && !/^[a-z]{1,30}$/.test(service)) throw new ApiError(400, `${at}.service is a service name`);
        return { title, kind: 'requests', chart, measure, ...(service && { service }) };
      }
      case 'sql': {
        const sql = String(x.sql ?? '').trim();
        if (!sql || sql.length > 20_000) throw new ApiError(400, `${at}.sql is required`);
        return { title, kind: 'sql', chart, sql };
      }
      default:
        throw new ApiError(400, `${at}.kind must be metric, requests or sql`);
    }
  });
}

export function logsRoutes(app: FastifyInstance, ctx: Ctx, collector: PgLogCollector) {
  const { db } = ctx;
  const q = async (sql: string, values: unknown[] = []) => (await db.query(sql, values)).rows;
  const range = (req: FastifyRequest) => parseRange(req.query as Record<string, unknown>);
  // Requests with the service key carry no actor: they may do everything.
  const can = (req: FastifyRequest, p: string) =>
    (req.adminActor?.permissions ?? SERVICE_KEY_ACTOR.permissions).has(p as never);
  const by = (req: FastifyRequest, claims: Record<string, unknown>) =>
    req.adminActor?.label ?? String(claims.actor ?? claims.sub ?? claims.role);

  // ------------------------------------------------------------------ SQL over logs

  app.post('/admin/v1/logs/sql', async (req) => {
    await requireService(ctx, req);
    const b = (req.body ?? {}) as { sql?: unknown; range?: unknown; from?: unknown; to?: unknown; limit?: unknown };
    const r = parseRange({ range: b.range, from: b.from, to: b.to });
    return runLogSql(db, String(b.sql ?? ''), {
      since: r.from,
      until: r.to,
      limit: Number(b.limit) || 1000,
      allowUnrestricted: can(req, 'sql:read'),
    });
  });

  // The logs warehouse: apps send their own events, then query them with SQL (view custom_logs).
  app.post('/admin/v1/logs/events', async (req, reply) => {
    await requireService(ctx, req);
    const b = (req.body ?? {}) as { collection?: unknown; events?: unknown };
    const collection = String(b.collection ?? '');
    if (!/^[a-z][a-z0-9_]{0,39}$/.test(collection))
      throw new ApiError(400, 'collection must be 1-40 lowercase letters, digits or underscores', 'invalid_collection');
    const list = Array.isArray(b.events) ? b.events : b.events && typeof b.events === 'object' ? [b.events] : [];
    if (!list.length) throw new ApiError(400, 'events must be an event or a list of events', 'invalid_events');
    if (list.length > 1000) throw new ApiError(413, 'At most 1000 events per request', 'too_many_events');
    if (!ctx.telemetry) throw new ApiError(503, 'Logging is off', 'logs_off');
    const now = Date.now();
    const rows = list.map((raw, i) => {
      const e = (raw && typeof raw === 'object' ? raw : { message: String(raw) }) as Record<string, unknown>;
      const level = e.level === undefined ? 'info' : String(e.level);
      if (!LEVELS.includes(level as never))
        throw new ApiError(400, `events[${i}].level must be one of ${LEVELS.join(', ')}`, 'invalid_events');
      const event = e.event === undefined ? collection : String(e.event);
      if (!/^[A-Za-z0-9_.:-]{1,80}$/.test(event))
        throw new ApiError(400, `events[${i}].event must be 1-80 letters, digits or . _ : -`, 'invalid_events');
      let at: Date | undefined;
      if (e.at !== undefined) {
        at = new Date(String(e.at));
        // Within the log retention and not in the future (a few minutes of clock skew allowed).
        if (Number.isNaN(at.getTime()) || at.getTime() > now + 300_000 || at.getTime() < now - 30 * 86_400_000)
          throw new ApiError(400, `events[${i}].at must be a time in the last 30 days`, 'invalid_events');
      }
      const data = e.data === undefined ? {} : e.data;
      if (!data || typeof data !== 'object' || Array.isArray(data))
        throw new ApiError(400, `events[${i}].data must be an object`, 'invalid_events');
      if (JSON.stringify(data).length > 32_768)
        throw new ApiError(413, `events[${i}].data is over 32 KiB`, 'invalid_events');
      const message = e.message === undefined ? '' : String(e.message).slice(0, 10_000);
      return { at, level, event, message, data: { ...(data as object), collection } };
    });
    for (const r of rows)
      ctx.telemetry.log({
        service: 'custom',
        level: r.level as never,
        event: r.event,
        message: r.message,
        data: r.data,
        ...(r.at && { at: r.at }),
        ip: req.ip,
      });
    reply.code(202);
    return { accepted: rows.length, collection, view: 'custom_logs' };
  });

  app.get('/admin/v1/logs/templates', async (req) => {
    await requireService(ctx, req);
    return { views: LOG_VIEWS, templates: LOG_TEMPLATES };
  });

  app.get('/admin/v1/logs/queries', async (req) => {
    await requireService(ctx, req);
    return q(
      `SELECT id, name, description, sql, created_by, created_at, updated_at FROM bauta.log_queries ORDER BY name`,
    );
  });

  const queryBody = (b: Record<string, unknown>) => {
    const name = String(b.name ?? '').trim();
    const sql = String(b.sql ?? '').trim();
    if (!name || name.length > 100) throw new ApiError(400, 'name is required (up to 100 characters)');
    if (!sql || sql.length > 20_000) throw new ApiError(400, 'sql is required');
    return { name, sql, description: b.description ? String(b.description).slice(0, 500) : null };
  };
  const conflict = (e: unknown) => {
    if ((e as { code?: string }).code === '23505') throw new ApiError(409, 'That name is taken', 'conflict');
    throw e;
  };

  app.post('/admin/v1/logs/queries', async (req, reply) => {
    const claims = await requireService(ctx, req);
    const v = queryBody((req.body ?? {}) as Record<string, unknown>);
    const row = (
      await q(
        `INSERT INTO bauta.log_queries (name, sql, description, created_by) VALUES ($1, $2, $3, $4) RETURNING *`,
        [v.name, v.sql, v.description, by(req, claims)],
      ).catch(conflict)
    )[0];
    await audit(ctx, req, claims, 'logs.query.save', v.name);
    reply.code(201);
    return row;
  });

  app.put('/admin/v1/logs/queries/:id', async (req) => {
    const claims = await requireService(ctx, req);
    const { id } = req.params as { id: string };
    if (!UUID.test(id)) throw new ApiError(404, 'Query not found', 'not_found');
    const v = queryBody((req.body ?? {}) as Record<string, unknown>);
    const row = (
      await q(
        `UPDATE bauta.log_queries SET name = $2, sql = $3, description = $4, updated_at = now() WHERE id = $1 RETURNING *`,
        [id, v.name, v.sql, v.description],
      ).catch(conflict)
    )[0];
    if (!row) throw new ApiError(404, 'Query not found', 'not_found');
    await audit(ctx, req, claims, 'logs.query.update', v.name);
    return row;
  });

  app.delete('/admin/v1/logs/queries/:id', async (req, reply) => {
    const claims = await requireService(ctx, req);
    const { id } = req.params as { id: string };
    if (!UUID.test(id)) throw new ApiError(404, 'Query not found', 'not_found');
    const row = (await q(`DELETE FROM bauta.log_queries WHERE id = $1 RETURNING name`, [id]))[0];
    if (!row) throw new ApiError(404, 'Query not found', 'not_found');
    await audit(ctx, req, claims, 'logs.query.delete', row.name as string);
    reply.code(204);
  });

  // ------------------------------------------------------------------ top values, sources

  /** The most frequent values of a field over the filtered log (group by), with error counts and bytes. */
  app.get('/admin/v1/logs/top', async (req) => {
    await requireService(ctx, req);
    const qs = req.query as LogFilter & { by?: string; range?: string; from?: string; to?: string };
    const field = String(qs.by ?? 'path');
    if (!TOP_FIELDS.includes(field)) throw new ApiError(400, `by must be one of ${TOP_FIELDS.join(', ')}`);
    const r = range(req);
    const { where, values } = logQuery({
      ...qs,
      since: qs.since ?? r.from.toISOString(),
      until: qs.until ?? r.to.toISOString(),
      before_id: undefined,
      after_id: undefined,
    });
    const col = field === 'status' || field === 'user_id' ? `${field}::text` : field;
    return {
      by: field,
      rows: await q(
        `SELECT ${col} AS value, count(*)::int AS count,
                count(*) FILTER (WHERE level = 'error' OR status >= 500)::int AS errors,
                coalesce(sum(bytes_out), 0)::bigint AS bytes_out,
                round(avg(duration_ms)::numeric, 1) AS avg_ms
           FROM bauta.logs ${where} ${where ? 'AND' : 'WHERE'} ${field} IS NOT NULL
          GROUP BY 1 ORDER BY count DESC LIMIT 25`,
        values,
      ),
    };
  });

  /** Where PostgreSQL's server log comes from, and the log views SQL can read. */
  app.get('/admin/v1/logs/sources', async (req) => {
    await requireService(ctx, req);
    const [files, counts] = await Promise.all([
      q(`SELECT name, "offset", updated_at FROM bauta.log_sources ORDER BY updated_at DESC LIMIT 20`),
      q(
        `SELECT service, count(*)::int AS entries, max(at) AS last FROM bauta.logs
          WHERE at > now() - interval '1 day' GROUP BY 1 ORDER BY 1`,
      ),
    ]);
    return { postgres: { ...collector.status, files }, services: counts, views: LOG_VIEWS };
  });

  /** Read PostgreSQL's server log now (instead of waiting up to 10 seconds). */
  app.post('/admin/v1/logs/sources/postgres/read', async (req) => {
    await requireService(ctx, req);
    return { stored: await collector.tick(), status: collector.status };
  });

  // ------------------------------------------------------------------ reports

  app.get('/admin/v1/reports', async (req) => {
    await requireService(ctx, req);
    return q(
      `SELECT id, name, description, jsonb_array_length(blocks) AS blocks, created_by, created_at, updated_at
         FROM bauta.reports ORDER BY name`,
    );
  });

  const getReport = async (id: string) => {
    if (!UUID.test(id)) throw new ApiError(404, 'Report not found', 'not_found');
    const r = (await q(`SELECT * FROM bauta.reports WHERE id = $1`, [id]))[0];
    if (!r) throw new ApiError(404, 'Report not found', 'not_found');
    return r;
  };

  app.post('/admin/v1/reports', async (req, reply) => {
    const claims = await requireService(ctx, req);
    const b = (req.body ?? {}) as Record<string, unknown>;
    const name = String(b.name ?? '').trim();
    if (!name || name.length > 100) throw new ApiError(400, 'name is required (up to 100 characters)');
    const blocks = validateBlocks(b.blocks ?? []);
    const row = (
      await q(`INSERT INTO bauta.reports (name, description, blocks, created_by) VALUES ($1, $2, $3, $4) RETURNING *`, [
        name,
        b.description ? String(b.description).slice(0, 500) : null,
        JSON.stringify(blocks),
        by(req, claims),
      ]).catch(conflict)
    )[0];
    await audit(ctx, req, claims, 'report.create', name);
    reply.code(201);
    return row;
  });

  app.get('/admin/v1/reports/:id', async (req) => {
    await requireService(ctx, req);
    return getReport((req.params as { id: string }).id);
  });

  app.put('/admin/v1/reports/:id', async (req) => {
    const claims = await requireService(ctx, req);
    const cur = await getReport((req.params as { id: string }).id);
    const b = (req.body ?? {}) as Record<string, unknown>;
    const name = b.name === undefined ? (cur.name as string) : String(b.name).trim();
    if (!name || name.length > 100) throw new ApiError(400, 'name is required (up to 100 characters)');
    const blocks = b.blocks === undefined ? cur.blocks : validateBlocks(b.blocks);
    const description = b.description === undefined ? cur.description : b.description ? String(b.description) : null;
    const row = (
      await q(
        `UPDATE bauta.reports SET name = $2, description = $3, blocks = $4, updated_at = now() WHERE id = $1 RETURNING *`,
        [cur.id, name, description, JSON.stringify(blocks)],
      ).catch(conflict)
    )[0];
    await audit(ctx, req, claims, 'report.update', name);
    return row;
  });

  app.delete('/admin/v1/reports/:id', async (req, reply) => {
    const claims = await requireService(ctx, req);
    const cur = await getReport((req.params as { id: string }).id);
    await q(`DELETE FROM bauta.reports WHERE id = $1`, [cur.id]);
    await audit(ctx, req, claims, 'report.delete', cur.name as string);
    reply.code(204);
  });

  /** Every block of a report computed over a time range. */
  app.get('/admin/v1/reports/:id/data', async (req) => {
    await requireService(ctx, req);
    const report = await getReport((req.params as { id: string }).id);
    const r = range(req);
    const blocks = await Promise.all(
      (report.blocks as ReportBlock[]).map(async (b) => {
        try {
          return { ...b, ...(await blockData(b, r, req)) };
        } catch (e) {
          return { ...b, error: (e as Error).message };
        }
      }),
    );
    return { report: { id: report.id, name: report.name, description: report.description }, range: r, blocks };
  });

  async function blockData(b: ReportBlock, r: Range, req: FastifyRequest) {
    if (b.kind === 'metric') {
      const pts = await metricSeries(db, r, b.metric!, { agg: b.agg });
      return { points: pts.map((p) => ({ label: new Date(p.t).toISOString(), value: p.value })) };
    }
    if (b.kind === 'requests') {
      const expr = {
        requests: 'sum(count)',
        errors: 'sum(count) FILTER (WHERE status_class = 5)',
        error_rate: 'round(100.0 * coalesce(sum(count) FILTER (WHERE status_class = 5), 0) / nullif(sum(count), 0), 2)',
        avg_ms: 'round((sum(duration_sum) / nullif(sum(count), 0))::numeric, 1)',
        bytes_out: 'sum(bytes_out)',
      }[b.measure ?? 'requests'];
      const rows = await q(
        `SELECT to_timestamp(floor(extract(epoch FROM minute) / $3) * $3) AS t, coalesce(${expr}, 0) AS v
           FROM bauta.request_stats WHERE minute >= $1 AND minute < $2 AND ($4::text IS NULL OR service = $4)
          GROUP BY 1 ORDER BY 1`,
        [r.from, r.to, r.step, b.service ?? null],
      );
      return { points: rows.map((x) => ({ label: new Date(x.t as Date).toISOString(), value: Number(x.v) })) };
    }
    if (!can(req, 'logs:read')) throw new ApiError(403, 'This block reads logs: it needs the logs:read permission');
    const res = await runLogSql(db, b.sql!, {
      since: r.from,
      until: r.to,
      limit: 500,
      allowUnrestricted: can(req, 'sql:read'),
    });
    const [labelCol, valueCol] = res.columns.map((c) => c.name);
    return {
      columns: res.columns.map((c) => c.name),
      rows: res.rows,
      points:
        valueCol === undefined
          ? []
          : res.rows.map((x) => ({
              label: x[labelCol] instanceof Date ? (x[labelCol] as Date).toISOString() : String(x[labelCol]),
              value: Number(x[valueCol]) || 0,
            })),
    };
  }
}
