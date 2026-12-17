import type { Database } from '../db/index.js';
import { ApiError } from '../rest/query.js';
import { LEVELS } from './telemetry.js';

/**
 * The logs explorer (design 07): one search over every service's log, filtered by time, service,
 * level, event, status, request id, trace id, user, IP and free text; newest first, paged by id.
 */

export interface LogFilter {
  since?: string;
  until?: string;
  service?: string | string[];
  level?: string;
  event?: string;
  status?: string;
  request_id?: string;
  trace_id?: string;
  user_id?: string;
  ip?: string;
  q?: string;
  before_id?: string | number;
  after_id?: string | number;
  limit?: string | number;
  /** Only entries that took at least this long. */
  min_duration_ms?: string | number;
  /** newest (default) or duration (slowest first). */
  sort?: string;
}

const like = (s: string) => `%${s.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;

export function logQuery(f: LogFilter): { where: string; values: unknown[]; limit: number } {
  const where: string[] = [];
  const values: unknown[] = [];
  const add = (sql: string, v: unknown) => {
    values.push(v);
    where.push(sql.replace(/\?/g, `$${values.length}`));
  };
  const date = (k: 'since' | 'until') => {
    const v = f[k];
    if (v === undefined || v === '') return;
    if (!Number.isFinite(Date.parse(v))) throw new ApiError(400, `${k} must be a date`);
    add(k === 'since' ? 'at >= ?' : 'at < ?', v);
  };
  date('since');
  date('until');
  const services = (Array.isArray(f.service) ? f.service : String(f.service ?? '').split(','))
    .map((s) => s.trim())
    .filter(Boolean);
  if (services.length) add('service = ANY(?)', services);
  if (f.level) {
    if (!LEVELS.includes(f.level as (typeof LEVELS)[number]))
      throw new ApiError(400, `level must be one of ${LEVELS.join(', ')}`);
    // "warn" means warnings and worse.
    add('level = ANY(?)', LEVELS.slice(LEVELS.indexOf(f.level as (typeof LEVELS)[number])));
  }
  if (f.event) add(f.event.endsWith('*') ? 'starts_with(event, ?)' : 'event = ?', f.event.replace(/\*$/, ''));
  if (f.status) {
    if (/^[1-5]xx$/.test(f.status)) add('status / 100 = ?', Number(f.status[0]));
    else if (/^\d{3}$/.test(f.status)) add('status = ?', Number(f.status));
    else throw new ApiError(400, 'status is a code (404) or a class (5xx)');
  }
  if (f.request_id) add('request_id = ?', f.request_id);
  if (f.trace_id) add('trace_id = ?', f.trace_id);
  if (f.user_id) {
    if (!/^[0-9a-f-]{36}$/.test(f.user_id)) throw new ApiError(400, 'user_id must be a UUID');
    add('user_id = ?', f.user_id);
  }
  if (f.ip) add('ip = ?', f.ip);
  if (f.min_duration_ms !== undefined && f.min_duration_ms !== '') {
    const d = Number(f.min_duration_ms);
    if (!Number.isFinite(d) || d < 0) throw new ApiError(400, 'min_duration_ms must be a number of milliseconds');
    add('duration_ms >= ?', d);
  }
  if (f.q) add(`(path ILIKE ? OR message ILIKE ? OR event ILIKE ? OR data::text ILIKE ?)`, like(f.q));
  if (f.before_id) add('id < ?', Number(f.before_id));
  if (f.after_id) add('id > ?', Number(f.after_id));
  const limit = Math.min(Math.max(Number(f.limit) || 100, 1), 1000);
  return { where: where.length ? `WHERE ${where.join(' AND ')}` : '', values, limit };
}

export async function searchLogs(db: Database, f: LogFilter) {
  const { where, values, limit } = logQuery(f);
  // Live tail asks for what came after an id: oldest first, so it can be appended.
  const order = f.after_id ? 'id ASC' : f.sort === 'duration' ? 'duration_ms DESC NULLS LAST, id DESC' : 'id DESC';
  const rows = (
    await db.query(
      `SELECT id, at, service, level, event, request_id, trace_id, method, route, path, status, duration_ms, bytes_in,
              bytes_out, user_id, role, ip, user_agent, message, data
         FROM bauta.logs ${where} ORDER BY ${order} LIMIT ${limit}`,
      values,
    )
  ).rows;
  return rows;
}

/** Counts per level and service over the filtered range (for the explorer's summary bar). */
export async function logHistogram(db: Database, f: LogFilter, step: number) {
  const { where, values } = logQuery({ ...f, before_id: undefined, after_id: undefined });
  values.push(step);
  return (
    await db.query(
      `SELECT to_timestamp(floor(extract(epoch FROM at) / $${values.length}) * $${values.length}) AS t, level, count(*)::int AS n
         FROM bauta.logs ${where} GROUP BY 1, 2 ORDER BY 1`,
      values,
    )
  ).rows;
}

/** Everything known about one request or trace: its spans (a timeline) and its log entries. */
export async function traceView(db: Database, id: string) {
  if (!/^[\w.-]{1,100}$/.test(id)) throw new ApiError(400, 'Invalid trace or request id');
  let traceId = /^[0-9a-f]{32}$/.test(id) ? id : null;
  if (!traceId) {
    const r = await db.query<{ trace_id: string | null }>(
      `SELECT trace_id FROM bauta.logs WHERE request_id = $1 AND trace_id IS NOT NULL LIMIT 1`,
      [id],
    );
    traceId = r.rows[0]?.trace_id ?? null;
  }
  const [spans, logs] = await Promise.all([
    traceId
      ? db.query(
          `SELECT span_id, parent_id, name, service, start_at, duration_ms, status, attrs FROM bauta.spans
            WHERE trace_id = $1 ORDER BY start_at, span_id`,
          [traceId],
        )
      : { rows: [] },
    db.query(
      `SELECT id, at, service, level, event, request_id, method, route, path, status, duration_ms, message, data
         FROM bauta.logs WHERE ${traceId ? 'trace_id = $2 OR request_id = $1' : 'request_id = $1'} ORDER BY at, id LIMIT 500`,
      traceId ? [id, traceId] : [id],
    ),
  ]);
  if (!spans.rows.length && !logs.rows.length)
    throw new ApiError(
      404,
      'Nothing recorded for this id (traces of fast, successful requests are sampled)',
      'not_found',
    );
  return { trace_id: traceId, spans: spans.rows, logs: logs.rows };
}

/** CSV or NDJSON of a filtered log (up to 10,000 rows). */
export async function exportLogs(db: Database, f: LogFilter, format: 'csv' | 'ndjson') {
  const rows = await searchLogs(db, { ...f, limit: 1000 });
  // Page past the first 1,000.
  for (let i = 0; i < 9 && rows.length === 1000 * (i + 1); i++) {
    rows.push(...(await searchLogs(db, { ...f, limit: 1000, before_id: rows[rows.length - 1].id })));
  }
  if (format === 'ndjson') return rows.map((r) => JSON.stringify(r)).join('\n') + (rows.length ? '\n' : '');
  const cols = [
    'at',
    'service',
    'level',
    'event',
    'request_id',
    'trace_id',
    'method',
    'path',
    'status',
    'duration_ms',
    'bytes_out',
    'user_id',
    'role',
    'ip',
    'message',
  ];
  const cell = (v: unknown) => {
    const s = v instanceof Date ? v.toISOString() : v === null || v === undefined ? '' : String(v);
    return `"${(/^[=+\-@]/.test(s) ? `'${s}` : s).replace(/"/g, '""')}"`;
  };
  return [cols.join(','), ...rows.map((r) => cols.map((c) => cell((r as Record<string, unknown>)[c])).join(','))].join(
    '\n',
  );
}
