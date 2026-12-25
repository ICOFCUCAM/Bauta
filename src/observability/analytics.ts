import type { Database } from '../db/index.js';
import { ApiError } from '../rest/query.js';
import { LATENCY_BUCKETS, percentile } from './telemetry.js';

/**
 * Dashboards (design 07). Every view takes a time range, and the request views also return the
 * same figures for the previous period of equal length, for comparison.
 */

export interface Range {
  from: Date;
  to: Date;
  /** Bucket width for time series, in seconds. */
  step: number;
}

export const PRESETS: Record<string, number> = {
  '10m': 600,
  '15m': 900,
  '30m': 1800,
  '1h': 3600,
  '3h': 10800,
  '6h': 21600,
  '24h': 86400,
  '7d': 604800,
  '14d': 1209600,
  '28d': 2419200,
  '30d': 2592000,
  '90d': 7776000,
};

/** A range from ?range=24h, or ?from=&to= (ISO dates). The step gives about 60–100 points. */
export function parseRange(q: Record<string, unknown>): Range {
  let to = new Date();
  let from: Date;
  if (q.from || q.to) {
    from = new Date(String(q.from ?? ''));
    to = q.to ? new Date(String(q.to)) : to;
    if (!Number.isFinite(from.getTime()) || !Number.isFinite(to.getTime()) || from >= to)
      throw new ApiError(400, 'from and to must be dates, from before to');
    if (to.getTime() - from.getTime() > 400 * 86400_000) throw new ApiError(400, 'At most 400 days at a time');
  } else {
    const r = String(q.range ?? '24h');
    if (!PRESETS[r]) throw new ApiError(400, `range must be one of ${Object.keys(PRESETS).join(', ')}`);
    from = new Date(to.getTime() - PRESETS[r] * 1000);
  }
  const span = (to.getTime() - from.getTime()) / 1000;
  const steps = [60, 300, 900, 1800, 3600, 3 * 3600, 6 * 3600, 86400];
  const step = steps.find((s) => span / s <= 100) ?? 86400;
  return { from, to, step };
}

export const previous = (r: Range): Range => {
  const len = r.to.getTime() - r.from.getTime();
  return { from: new Date(r.from.getTime() - len), to: new Date(r.from.getTime()), step: r.step };
};

const sumBuckets = (rows: { buckets: (string | number)[] }[]) => {
  const out = new Array(LATENCY_BUCKETS.length + 1).fill(0);
  for (const r of rows) r.buckets.forEach((v, i) => (out[i] += Number(v)));
  return out;
};

const latency = (buckets: number[]) => ({
  p50: percentile(buckets, 0.5),
  p90: percentile(buckets, 0.9),
  p95: percentile(buckets, 0.95),
  p99: percentile(buckets, 0.99),
});

/** Totals of the request rollups in a range, optionally for one service. */
async function totals(db: Database, r: Range, service?: string) {
  const rows = (
    await db.query<{
      status_class: number;
      count: string;
      bytes_in: string;
      bytes_out: string;
      duration_sum: number;
      buckets: string[];
    }>(
      `SELECT status_class, sum(count) AS count, sum(bytes_in) AS bytes_in, sum(bytes_out) AS bytes_out,
              sum(duration_sum) AS duration_sum,
              ARRAY(SELECT sum(b) FROM bauta.request_stats s2, unnest(s2.buckets) WITH ORDINALITY AS u(b, i)
                     WHERE s2.minute >= $1 AND s2.minute < $2 AND ($3::text IS NULL OR s2.service = $3)
                       AND s2.status_class = s.status_class GROUP BY i ORDER BY i) AS buckets
         FROM bauta.request_stats s
        WHERE minute >= $1 AND minute < $2 AND ($3::text IS NULL OR service = $3)
        GROUP BY status_class`,
      [r.from, r.to, service ?? null],
    )
  ).rows;
  const count = rows.reduce((n, x) => n + Number(x.count), 0);
  const by = (c: number) => Number(rows.find((x) => x.status_class === c)?.count ?? 0);
  const buckets = sumBuckets(rows);
  return {
    requests: count,
    errors: by(5),
    client_errors: by(4),
    error_rate: count ? by(5) / count : 0,
    client_error_rate: count ? by(4) / count : 0,
    bytes_in: rows.reduce((n, x) => n + Number(x.bytes_in), 0),
    bytes_out: rows.reduce((n, x) => n + Number(x.bytes_out), 0),
    avg_ms: count ? Math.round((rows.reduce((n, x) => n + Number(x.duration_sum), 0) / count) * 10) / 10 : null,
    latency: latency(buckets),
    // Requests per latency bucket (M4.3): le_ms is the bucket's upper bound; null is "slower".
    histogram: buckets.map((n, i) => ({ le_ms: LATENCY_BUCKETS[i] ?? null, requests: n })),
  };
}

/** Requests, errors and p95 per time bucket. */
async function series(db: Database, r: Range, service?: string, routePrefix?: string) {
  const rows = (
    await db.query<{ t: Date; count: string; errors: string; client_errors: string; buckets: string[] }>(
      `SELECT to_timestamp(floor(extract(epoch FROM minute) / $4) * $4) AS t, sum(count) AS count,
              sum(count) FILTER (WHERE status_class = 5) AS errors, sum(count) FILTER (WHERE status_class = 4) AS client_errors,
              array_agg(buckets) AS buckets
         FROM bauta.request_stats
        WHERE minute >= $1 AND minute < $2 AND ($3::text IS NULL OR service = $3) AND ($5::text IS NULL OR starts_with(route, $5))
        GROUP BY 1 ORDER BY 1`,
      [r.from, r.to, service ?? null, r.step, routePrefix ?? null],
    )
  ).rows;
  return rows.map((x) => {
    const b = sumBuckets((x.buckets as unknown as (string | number)[][]).map((buckets) => ({ buckets })));
    return {
      t: x.t,
      requests: Number(x.count),
      errors: Number(x.errors ?? 0),
      client_errors: Number(x.client_errors ?? 0),
      p50: percentile(b, 0.5),
      p95: percentile(b, 0.95),
      p99: percentile(b, 0.99),
    };
  });
}

/** Per-service summary with comparison to the previous period. */
export async function overview(db: Database, r: Range) {
  const services = ['api', 'auth', 'storage', 'realtime', 'functions', 'admin', 'security', 'webhooks', 'system'];
  const [all, prev, ts] = await Promise.all([totals(db, r), totals(db, previous(r)), series(db, r)]);
  const per = await Promise.all(services.map(async (s) => ({ service: s, ...(await totals(db, r, s)) })));
  return { range: r, totals: all, previous: prev, series: ts, services: per.filter((s) => s.requests > 0) };
}

/** One service: series, routes with latency percentiles, status codes. */
export async function serviceDashboard(db: Database, r: Range, service: string) {
  const [all, prev, ts, routes, statuses] = await Promise.all([
    totals(db, r, service),
    totals(db, previous(r), service),
    series(db, r, service),
    db.query<{ route: string; method: string; count: string; errors: string; bytes_out: string; buckets: string[][] }>(
      `SELECT route, method, sum(count) AS count, sum(count) FILTER (WHERE status_class = 5) AS errors,
              sum(bytes_out) AS bytes_out, array_agg(buckets) AS buckets
         FROM bauta.request_stats WHERE minute >= $1 AND minute < $2 AND service = $3
        GROUP BY 1, 2 ORDER BY 3 DESC LIMIT 50`,
      [r.from, r.to, service],
    ),
    db.query<{ status_class: number; count: string }>(
      `SELECT status_class, sum(count) AS count FROM bauta.request_stats
        WHERE minute >= $1 AND minute < $2 AND service = $3 GROUP BY 1 ORDER BY 1`,
      [r.from, r.to, service],
    ),
  ]);
  return {
    range: r,
    service,
    totals: all,
    previous: prev,
    series: ts,
    routes: routes.rows.map((x) => {
      const b = sumBuckets(x.buckets.map((buckets) => ({ buckets })));
      return {
        route: x.route,
        method: x.method,
        requests: Number(x.count),
        errors: Number(x.errors ?? 0),
        error_rate: Number(x.errors ?? 0) / Number(x.count),
        bytes_out: Number(x.bytes_out),
        ...latency(b),
      };
    }),
    statuses: statuses.rows.map((x) => ({ class: `${x.status_class}xx`, requests: Number(x.count) })),
  };
}

/**
 * Storage report: what only Storage records (storage.access_log, one row per request, and the
 * bucket statistics): objects and bytes per bucket, upload and download volume over time, error
 * rate, operations with their latency, and the image transformation cache.
 */
export async function storageDashboard(db: Database, r: Range) {
  const q = async (sql: string, vals: unknown[] = []) => (await db.query(sql, vals)).rows;
  const where = `at >= $1 AND at < $2`;
  const up = `(operation IN ('upload', 's3:PutObject', 's3:UploadPart') OR operation LIKE 'resumable:%')`;
  const down = `operation IN ('download', 's3:GetObject', 'render')`;
  const [buckets, series, totals, operations] = await Promise.all([
    q(
      `SELECT b.id AS bucket, coalesce(s.objects, 0)::bigint AS objects, coalesce(s.bytes, 0)::bigint AS bytes,
              coalesce(t.uploaded, 0)::bigint AS bytes_uploaded, coalesce(t.downloaded, 0)::bigint AS bytes_downloaded,
              coalesce(t.requests, 0)::int AS requests
         FROM storage.buckets b LEFT JOIN storage.bucket_stats s ON s.bucket_id = b.id
         LEFT JOIN (SELECT bucket_id, count(*) AS requests, sum(bytes_in) FILTER (WHERE ${up}) AS uploaded,
                           sum(bytes_out) FILTER (WHERE ${down}) AS downloaded
                      FROM storage.access_log WHERE ${where} GROUP BY 1) t ON t.bucket_id = b.id
        ORDER BY 3 DESC, 1 LIMIT 25`,
      [r.from, r.to],
    ),
    q(
      `SELECT to_timestamp(floor(extract(epoch FROM at) / $3) * $3) AS t,
              count(*) FILTER (WHERE ${up})::int AS uploads, count(*) FILTER (WHERE ${down})::int AS downloads,
              coalesce(sum(bytes_in) FILTER (WHERE ${up}), 0)::bigint AS bytes_in,
              coalesce(sum(bytes_out) FILTER (WHERE ${down}), 0)::bigint AS bytes_out,
              count(*)::int AS requests, count(*) FILTER (WHERE status >= 500)::int AS errors,
              count(*) FILTER (WHERE operation = 'render' AND cache = 'hit')::int AS transform_hits,
              count(*) FILTER (WHERE operation = 'render' AND cache IN ('hit', 'miss'))::int AS transforms
         FROM storage.access_log WHERE ${where} GROUP BY 1 ORDER BY 1`,
      [r.from, r.to, r.step],
    ),
    q(
      `SELECT count(*)::int AS requests, count(*) FILTER (WHERE status >= 500)::int AS errors,
              count(*) FILTER (WHERE status BETWEEN 400 AND 499)::int AS client_errors,
              coalesce(sum(bytes_in) FILTER (WHERE ${up}), 0)::bigint AS bytes_in,
              coalesce(sum(bytes_out) FILTER (WHERE ${down}), 0)::bigint AS bytes_out,
              count(*) FILTER (WHERE operation = 'render' AND cache = 'hit')::int AS transform_hits,
              count(*) FILTER (WHERE operation = 'render' AND cache IN ('hit', 'miss'))::int AS transforms,
              count(*) FILTER (WHERE cache = 'revalidated')::int AS revalidated
         FROM storage.access_log WHERE ${where}`,
      [r.from, r.to],
    ),
    q(
      `SELECT operation, count(*)::int AS requests, count(*) FILTER (WHERE status >= 500)::int AS errors,
              percentile_disc(0.95) WITHIN GROUP (ORDER BY duration_ms) AS p95_ms
         FROM storage.access_log WHERE ${where} GROUP BY 1 ORDER BY 2 DESC LIMIT 15`,
      [r.from, r.to],
    ),
  ]);
  const t = totals[0] as Record<string, number | string>;
  const n = (k: string) => Number(t[k] ?? 0);
  return {
    range: r,
    totals: {
      requests: n('requests'),
      errors: n('errors'),
      client_errors: n('client_errors'),
      error_rate: n('requests') ? n('errors') / n('requests') : 0,
      bytes_uploaded: n('bytes_in'),
      bytes_downloaded: n('bytes_out'),
      revalidated: n('revalidated'),
      transform_cache: {
        hits: n('transform_hits'),
        renders: n('transforms'),
        hit_rate: n('transforms') ? n('transform_hits') / n('transforms') : null,
      },
    },
    buckets: buckets.map((b) => ({
      bucket: b.bucket,
      objects: Number(b.objects),
      bytes: Number(b.bytes),
      bytes_uploaded: Number(b.bytes_uploaded),
      bytes_downloaded: Number(b.bytes_downloaded),
      requests: b.requests,
    })),
    series: series.map((x) => ({
      t: x.t,
      uploads: x.uploads,
      downloads: x.downloads,
      bytes_in: Number(x.bytes_in),
      bytes_out: Number(x.bytes_out),
      requests: x.requests,
      errors: x.errors,
      transform_hits: x.transform_hits,
      transforms: x.transforms,
    })),
    operations: operations.map((o) => ({ ...o, p95_ms: o.p95_ms === null ? null : Number(o.p95_ms) })),
  };
}

/** Sign-ups, sign-ins by method (success and failure), refreshes, MFA, and the account funnel. */
export async function authDashboard(db: Database, r: Range) {
  const rows = (
    await db.query<{ route: string; status_class: number; count: string }>(
      `SELECT route, status_class, sum(count) AS count FROM bauta.request_stats
        WHERE minute >= $1 AND minute < $2 AND service = 'auth' AND method IN ('POST', 'GET')
        GROUP BY 1, 2`,
      [r.from, r.to],
    )
  ).rows;
  const sum = (match: (route: string) => boolean, cls?: number) =>
    rows
      .filter((x) => match(x.route) && (cls === undefined || x.status_class === cls))
      .reduce((n, x) => n + Number(x.count), 0);
  const grants = [
    ...new Set(rows.filter((x) => x.route.startsWith('/auth/v1/token?grant_type=')).map((x) => x.route.split('=')[1])),
  ];
  const logins = grants
    .filter((g) => g !== 'refresh_token')
    .map((g) => ({
      method: g || 'unknown',
      succeeded: sum((x) => x === `/auth/v1/token?grant_type=${g}`, 2),
      failed: sum((x) => x === `/auth/v1/token?grant_type=${g}`, 4),
    }));
  const providers = (
    await db.query<{ provider: string; users: number }>(
      `SELECT provider, count(DISTINCT user_id)::int AS users FROM auth.identities GROUP BY 1 ORDER BY 2 DESC`,
    )
  ).rows;
  const funnel = (
    await db
      .query(
        `SELECT count(*)::int AS signed_up,
              count(*) FILTER (WHERE email_confirmed_at IS NOT NULL OR phone_confirmed_at IS NOT NULL)::int AS confirmed,
              count(*) FILTER (WHERE last_sign_in_at IS NOT NULL)::int AS signed_in,
              count(*) FILTER (WHERE EXISTS (SELECT 1 FROM auth.mfa_factors f WHERE f.user_id = u.id))::int AS with_mfa
         FROM auth.users u WHERE created_at >= $1 AND created_at < $2`,
        [r.from, r.to],
      )
      .catch(async () =>
        db.query(
          `SELECT count(*)::int AS signed_up, count(*) FILTER (WHERE email_confirmed_at IS NOT NULL)::int AS confirmed,
                count(*) FILTER (WHERE last_sign_in_at IS NOT NULL)::int AS signed_in, 0 AS with_mfa
           FROM auth.users WHERE created_at >= $1 AND created_at < $2`,
          [r.from, r.to],
        ),
      )
  ).rows[0];
  const active = (
    await db.query(
      `SELECT count(*) FILTER (WHERE last_sign_in_at > now() - interval '1 day')::int AS dau,
              count(*) FILTER (WHERE last_sign_in_at > now() - interval '7 days')::int AS wau,
              count(*) FILTER (WHERE last_sign_in_at > now() - interval '30 days')::int AS mau,
              count(*)::int AS total
         FROM auth.users`,
    )
  ).rows[0];
  const signupSeries = (
    await db.query(
      `SELECT to_timestamp(floor(extract(epoch FROM created_at) / $3) * $3) AS t, count(*)::int AS signups
         FROM auth.users WHERE created_at >= $1 AND created_at < $2 GROUP BY 1 ORDER BY 1`,
      [r.from, r.to, r.step],
    )
  ).rows;
  return {
    range: r,
    signups: { succeeded: sum((x) => x === '/auth/v1/signup', 2), failed: sum((x) => x === '/auth/v1/signup', 4) },
    logins,
    failed_logins: logins.reduce((n, l) => n + l.failed, 0),
    refreshes: sum((x) => x === '/auth/v1/token?grant_type=refresh_token', 2),
    oauth: sum((x) => x.startsWith('/auth/v1/callback') || x.startsWith('/auth/v1/authorize')),
    mfa: {
      verified: sum((x) => x.startsWith('/auth/v1/factors') && x.endsWith('/verify'), 2),
      failed: sum((x) => x.startsWith('/auth/v1/factors') && x.endsWith('/verify'), 4),
    },
    recoveries: sum((x) => x === '/auth/v1/recover'),
    providers,
    funnel,
    active,
    series: signupSeries,
  };
}

/** Series of a sampled metric (summed over servers unless by_node), bucketed by the range's step. */
export async function metricSeries(
  db: Database,
  r: Range,
  name: string,
  opts: { byNode?: boolean; agg?: 'avg' | 'max' | 'sum'; labels?: Record<string, string> } = {},
) {
  if (!/^[a-z0-9_]{1,80}$/.test(name)) throw new ApiError(400, 'Invalid metric name');
  const agg = opts.agg ?? 'avg';
  // Per minute: sum over servers (or per server); then aggregate over the step.
  const rows = (
    await db.query<{ t: Date; node: string; labels: Record<string, string>; value: number }>(
      `WITH per_minute AS (
         SELECT date_trunc('minute', at) AS m, ${opts.byNode ? 'node' : "''::text"} AS node, labels, ${agg === 'max' ? 'max' : 'sum'}(value) AS value
           FROM bauta.metric_points
          WHERE name = $1 AND at >= $2 AND at < $3 AND ($5::jsonb IS NULL OR labels @> $5::jsonb)
          GROUP BY 1, 2, 3)
       SELECT to_timestamp(floor(extract(epoch FROM m) / $4) * $4) AS t, node, labels, ${agg === 'sum' ? 'sum' : agg}(value) AS value
         FROM per_minute GROUP BY 1, 2, 3 ORDER BY 1`,
      [name, r.from, r.to, r.step, opts.labels ? JSON.stringify(opts.labels) : null],
    )
  ).rows;
  return rows.map((x) => ({
    t: x.t,
    node: x.node || undefined,
    labels: x.labels,
    value: Math.round(Number(x.value) * 100) / 100,
  }));
}

/** Database: sampled series, plus what is happening right now. */
export async function databaseDashboard(db: Database, r: Range) {
  const names = [
    'db_connections_total',
    'db_connections_percent',
    'db_commits_per_min',
    'db_rollbacks_per_min',
    'db_cache_hit_percent',
    'db_lock_waits',
    'db_longest_query_seconds',
    'db_size_bytes',
    'db_deadlocks_per_min',
    'db_connections_by_client',
    // The database server's own work (M3.5).
    'db_wal_bytes_per_min',
    'db_wal_buffers_full_per_min',
    'db_checkpoints_timed_per_min',
    'db_checkpoints_requested_per_min',
    'db_io_read_bytes_per_min',
    'db_io_write_bytes_per_min',
    'db_temp_bytes_per_min',
    'db_xid_wraparound_percent',
    'db_dead_rows_percent',
    'pooler_clients',
    'pooler_clients_waiting',
    'pooler_server_connections',
    'pooler_transactions_per_min',
  ];
  const series = Object.fromEntries(await Promise.all(names.map(async (n) => [n, await metricSeries(db, r, n)])));
  const [active, blocking, states, statements] = await Promise.all([
    db.query(
      `SELECT pid, usename AS user, application_name AS app, state, wait_event_type, wait_event,
              round(extract(epoch FROM now() - query_start)::numeric, 2) AS seconds, left(query, 300) AS query
         FROM pg_stat_activity
        WHERE datname = current_database() AND pid <> pg_backend_pid() AND state <> 'idle'
        ORDER BY query_start NULLS LAST LIMIT 50`,
    ),
    db.query(
      `SELECT blocked.pid AS blocked_pid, left(blocked.query, 200) AS blocked_query,
              blocking.pid AS blocking_pid, left(blocking.query, 200) AS blocking_query,
              round(extract(epoch FROM now() - blocked.query_start)::numeric, 1) AS waiting_seconds
         FROM pg_stat_activity blocked
         JOIN LATERAL unnest(pg_blocking_pids(blocked.pid)) AS b(pid) ON true
         JOIN pg_stat_activity blocking ON blocking.pid = b.pid
        WHERE blocked.datname = current_database() LIMIT 50`,
    ),
    db.query(
      `SELECT coalesce(state, 'background') AS state, count(*)::int AS connections FROM pg_stat_activity
        WHERE datname = current_database() GROUP BY 1 ORDER BY 2 DESC`,
    ),
    topStatements(db, 20),
  ]);
  return { range: r, series, active: active.rows, blocking: blocking.rows, connections: states.rows, statements };
}

export type StatementSort = 'total' | 'mean' | 'calls' | 'rows' | 'max';
const STATEMENT_ORDER: Record<StatementSort, string> = {
  total: 'total_exec_time',
  mean: 'mean_exec_time',
  calls: 'calls',
  rows: 'rows',
  max: 'max_exec_time',
};

/** Top statements from pg_stat_statements, when the extension is installed. */
export async function topStatements(db: Database, limit: number, sort: StatementSort = 'total') {
  const ok = (await db.query(`SELECT 1 FROM pg_extension WHERE extname = 'pg_stat_statements'`)).rowCount;
  if (!ok) return { available: false, rows: [] as unknown[] };
  try {
    const rows = (
      await db.query(
        `SELECT left(query, 500) AS query, calls, round(total_exec_time::numeric, 1) AS total_ms,
                round(mean_exec_time::numeric, 2) AS mean_ms, round(max_exec_time::numeric, 2) AS max_ms, rows,
                round((100.0 * total_exec_time / nullif(sum(total_exec_time) OVER (), 0))::numeric, 1) AS time_percent,
                pg_get_userbyid(userid) AS role,
                round((100.0 * shared_blks_hit / nullif(shared_blks_hit + shared_blks_read, 0))::numeric, 1) AS cache_hit_percent
           FROM pg_stat_statements WHERE dbid = (SELECT oid FROM pg_database WHERE datname = current_database())
          ORDER BY ${STATEMENT_ORDER[sort]} DESC LIMIT $1`,
        [limit],
      )
    ).rows;
    return { available: true, rows };
  } catch {
    return { available: false, rows: [] as unknown[] };
  }
}

/** Functions: invocations, errors, durations, cold starts, per function. */
export async function functionsDashboard(db: Database, r: Range) {
  const [per, series, instances] = await Promise.all([
    db.query(
      `SELECT f.name AS function, f.memory_mb, count(l.id)::int AS invocations,
              count(l.id) FILTER (WHERE l.status >= 500 OR l.error IS NOT NULL)::int AS errors,
              count(l.id) FILTER (WHERE l.cold_start)::int AS cold_starts,
              round(percentile_cont(0.5) WITHIN GROUP (ORDER BY l.duration_ms)::numeric, 1) AS p50_ms,
              round(percentile_cont(0.95) WITHIN GROUP (ORDER BY l.duration_ms)::numeric, 1) AS p95_ms,
              max(l.duration_ms) AS max_ms
         FROM bauta.functions f
         LEFT JOIN bauta.function_logs l ON l.function = f.name AND l.at >= $1 AND l.at < $2
        GROUP BY 1, 2 ORDER BY 3 DESC`,
      [r.from, r.to],
    ),
    db.query(
      `SELECT to_timestamp(floor(extract(epoch FROM at) / $3) * $3) AS t, count(*)::int AS invocations,
              count(*) FILTER (WHERE status >= 500 OR error IS NOT NULL)::int AS errors,
              round(percentile_cont(0.95) WITHIN GROUP (ORDER BY duration_ms)::numeric, 1) AS p95_ms
         FROM bauta.function_logs WHERE at >= $1 AND at < $2 GROUP BY 1 ORDER BY 1`,
      [r.from, r.to, r.step],
    ),
    metricSeries(db, r, 'function_instances', { agg: 'max' }),
  ]);
  return { range: r, functions: per.rows, series: series.rows, concurrency: instances };
}

export async function realtimeDashboard(db: Database, r: Range) {
  const names = [
    'realtime_connections',
    'realtime_subscriptions',
    'realtime_messages_in_per_min',
    'realtime_messages_out_per_min',
    'realtime_joins_per_min',
    'realtime_errors_per_min',
    'realtime_connects_per_min',
    'realtime_changes_per_min',
    'realtime_connections_percent',
    'realtime_authz_per_min',
    'realtime_authz_p95_ms',
    'realtime_authz_denied_per_min',
  ];
  const series = Object.fromEntries(
    await Promise.all(
      names.map(async (n) => [n, await metricSeries(db, r, n, { agg: n.endsWith('per_min') ? 'avg' : 'max' })]),
    ),
  );
  return { range: r, series };
}

/** Webhooks: success rate, latency, retries, error codes, per destination, and the queue. */
export async function webhooksDashboard(db: Database, r: Range) {
  const [per, codes, queue, series] = await Promise.all([
    db.query(
      `SELECT w.name, w.url, count(d.id)::int AS deliveries,
              count(d.id) FILTER (WHERE d.status = 'delivered')::int AS delivered,
              count(d.id) FILTER (WHERE d.status = 'dead')::int AS dead,
              count(d.id) FILTER (WHERE d.attempts > 1)::int AS retried,
              round(avg(d.attempts)::numeric, 2) AS avg_attempts,
              round(percentile_cont(0.5) WITHIN GROUP (ORDER BY d.last_duration_ms)::numeric) AS p50_ms,
              round(percentile_cont(0.95) WITHIN GROUP (ORDER BY d.last_duration_ms)::numeric) AS p95_ms,
              max(d.delivered_at) AS last_success_at,
              (array_agg(d.last_error ORDER BY d.id DESC) FILTER (WHERE d.last_error IS NOT NULL))[1] AS last_error
         FROM bauta.webhooks w
         LEFT JOIN bauta.webhook_deliveries d ON d.webhook_id = w.id AND d.created_at >= $1 AND d.created_at < $2
        GROUP BY w.id ORDER BY 3 DESC`,
      [r.from, r.to],
    ),
    db.query(
      `SELECT coalesce(last_status::text, 'network error') AS code, count(*)::int AS deliveries
         FROM bauta.webhook_deliveries WHERE created_at >= $1 AND created_at < $2 AND last_error IS NOT NULL
        GROUP BY 1 ORDER BY 2 DESC LIMIT 20`,
      [r.from, r.to],
    ),
    db.query(
      `SELECT count(*) FILTER (WHERE status = 'pending' AND attempts = 0 AND next_attempt_at <= now())::int AS waiting,
              count(*) FILTER (WHERE status = 'pending' AND attempts > 0)::int AS retrying,
              count(*) FILTER (WHERE status = 'pending' AND next_attempt_at > now())::int AS delayed,
              count(*) FILTER (WHERE status = 'dead')::int AS dead,
              min(created_at) FILTER (WHERE status = 'pending') AS oldest_pending
         FROM bauta.webhook_deliveries`,
    ),
    db.query(
      `SELECT to_timestamp(floor(extract(epoch FROM created_at) / $3) * $3) AS t, count(*)::int AS deliveries,
              count(*) FILTER (WHERE status = 'delivered')::int AS delivered,
              count(*) FILTER (WHERE status = 'dead')::int AS dead
         FROM bauta.webhook_deliveries WHERE created_at >= $1 AND created_at < $2 GROUP BY 1 ORDER BY 1`,
      [r.from, r.to, r.step],
    ),
  ]);
  return {
    range: r,
    destinations: per.rows.map((x) => ({
      ...x,
      host: (() => {
        try {
          return new URL(x.url).host;
        } catch {
          return null;
        }
      })(),
      url: undefined,
      success_rate: x.deliveries ? x.delivered / x.deliveries : null,
    })),
    error_codes: codes.rows,
    queue: queue.rows[0],
    series: series.rows,
  };
}

/** Servers: each one's CPU, memory, event loop, pool and disks, plus who is alive. */
export async function infraDashboard(db: Database, r: Range) {
  const names = [
    'process_cpu_percent',
    'process_memory_rss_bytes',
    'event_loop_delay_p99_ms',
    'db_pool_waiting',
    'disk_free_percent',
  ];
  const series = Object.fromEntries(
    await Promise.all(
      names.map(async (n) => [
        n,
        await metricSeries(db, r, n, { byNode: true, agg: n === 'disk_free_percent' ? 'avg' : 'max' }),
      ]),
    ),
  );
  const nodes = (
    await db.query(
      `SELECT id, hostname, version, store, started_at, last_seen, sync_error, last_seen > now() - interval '1 minute' AS alive
         FROM sentinel.nodes ORDER BY last_seen DESC LIMIT 50`,
    )
  ).rows;
  const latest = (
    await db.query(
      `SELECT DISTINCT ON (node, name, labels) node, name, labels, value, at FROM bauta.metric_points
        WHERE at > now() - interval '5 minutes' AND node <> 'project' ORDER BY node, name, labels, at DESC`,
    )
  ).rows;
  return { range: r, nodes, series, latest };
}

/** A month's usage: requests, egress, storage, database size, active users, functions, realtime. */
export async function usageReport(db: Database, month?: string) {
  const m = month ?? new Date().toISOString().slice(0, 7);
  if (!/^\d{4}-\d{2}$/.test(m)) throw new ApiError(400, 'month must be YYYY-MM');
  const from = new Date(`${m}-01T00:00:00Z`);
  const to = new Date(Date.UTC(from.getUTCFullYear(), from.getUTCMonth() + 1, 1));
  const q = async (sql: string, vals: unknown[] = [from, to]) => (await db.query(sql, vals)).rows[0];
  const [req, fn, wh, peak, size, users, storage] = await Promise.all([
    q(`SELECT coalesce(sum(count), 0)::bigint AS requests, coalesce(sum(bytes_out), 0)::bigint AS egress_bytes,
              coalesce(sum(bytes_in), 0)::bigint AS ingress_bytes
         FROM bauta.request_stats WHERE minute >= $1 AND minute < $2`),
    q(
      `SELECT count(*)::int AS invocations, coalesce(sum(duration_ms), 0)::bigint AS duration_ms FROM bauta.function_logs WHERE at >= $1 AND at < $2`,
    ),
    q(`SELECT count(*)::int AS deliveries FROM bauta.webhook_deliveries WHERE created_at >= $1 AND created_at < $2`),
    q(
      `SELECT coalesce(max(value), 0) AS connections FROM bauta.metric_points WHERE name = 'realtime_connections' AND at >= $1 AND at < $2`,
    ),
    q(`SELECT pg_database_size(current_database())::bigint AS bytes`, []),
    q(`SELECT count(*) FILTER (WHERE last_sign_in_at >= $1 AND last_sign_in_at < $2)::int AS monthly_active,
              count(*) FILTER (WHERE created_at >= $1 AND created_at < $2)::int AS new_users, count(*)::int AS total
         FROM auth.users`),
    q(
      `SELECT coalesce(sum(bytes + versions_bytes), 0)::bigint AS bytes, coalesce(sum(objects), 0)::bigint AS objects FROM storage.bucket_stats`,
      [],
    ),
  ]);
  return {
    month: m,
    requests: Number(req.requests),
    egress_bytes: Number(req.egress_bytes),
    ingress_bytes: Number(req.ingress_bytes),
    function_invocations: fn.invocations,
    function_seconds: Math.round(Number(fn.duration_ms) / 1000),
    webhook_deliveries: wh.deliveries,
    realtime_peak_connections: Number(peak.connections),
    database_bytes: Number(size.bytes),
    storage_bytes: Number(storage.bytes),
    storage_objects: Number(storage.objects),
    monthly_active_users: users.monthly_active,
    new_users: users.new_users,
    total_users: users.total,
  };
}

/**
 * The Overview's service tiles (M4.4), each measured, never estimated: Edge Function invocations,
 * errors and the p95 over every invocation; realtime connections now and at their peak; event
 * throughput (webhook deliveries, the delivery queue, workflow runs); sign-ins; and the database's
 * own health read live from PostgreSQL. A figure with nothing to measure is null, not zero.
 */
export async function serviceKpis(db: Database, r: Range) {
  const [fn, rt, hooks, queue, runs, dbh, lag, auth] = await Promise.all([
    db.query<{ invocations: number; errors: number; p95_ms: number | null }>(
      `SELECT count(*)::int AS invocations,
              count(*) FILTER (WHERE status >= 500 OR error IS NOT NULL)::int AS errors,
              round(percentile_cont(0.95) WITHIN GROUP (ORDER BY duration_ms)::numeric, 1)::float AS p95_ms
         FROM bauta.function_logs WHERE at >= $1 AND at < $2`,
      [r.from, r.to],
    ),
    metricSeries(db, r, 'realtime_connections', { agg: 'max' }),
    db.query<{ deliveries: number; delivered: number; dead: number }>(
      `SELECT count(*)::int AS deliveries, count(*) FILTER (WHERE status = 'delivered')::int AS delivered,
              count(*) FILTER (WHERE status = 'dead')::int AS dead
         FROM bauta.webhook_deliveries WHERE created_at >= $1 AND created_at < $2`,
      [r.from, r.to],
    ),
    db.query<{ waiting: number }>(
      `SELECT count(*)::int AS waiting FROM bauta.webhook_deliveries WHERE status = 'pending'`,
    ),
    db.query<{ runs: number; failed: number }>(
      `SELECT count(*)::int AS runs, count(*) FILTER (WHERE status = 'failed')::int AS failed
         FROM bauta.workflow_runs WHERE created_at >= $1 AND created_at < $2`,
      [r.from, r.to],
    ),
    db.query<{ cache_hit_percent: number | null; wraparound_percent: number }>(
      `SELECT round((100.0 * blks_hit / nullif(blks_hit + blks_read, 0))::numeric, 2)::float AS cache_hit_percent,
              round((100.0 * age(d.datfrozenxid) / 2147483647)::numeric, 2)::float AS wraparound_percent
         FROM pg_stat_database s JOIN pg_database d ON d.oid = s.datid
        WHERE s.datname = current_database()`,
    ),
    // Streaming replicas only; none (or no right to read them) is null.
    db
      .query<{ replicas: number; lag_bytes: string | null }>(
        `SELECT count(*)::int AS replicas, max(pg_wal_lsn_diff(pg_current_wal_lsn(), replay_lsn))::bigint AS lag_bytes
           FROM pg_stat_replication`,
      )
      .catch(() => ({ rows: [{ replicas: 0, lag_bytes: null }] })),
    authDashboard(db, r),
  ]);
  const minutes = Math.max(1, (r.to.getTime() - r.from.getTime()) / 60_000);
  const last = rt.at(-1);
  // "Now" only when the newest sample is recent; an old sample is not the present.
  const fresh = last && Date.now() - new Date(last.t).getTime() < 5 * 60_000;
  const f = fn.rows[0];
  const signIns = auth.logins.reduce((n: number, l: { succeeded: number }) => n + l.succeeded, 0);
  return {
    range: r,
    functions: { invocations: f.invocations, errors: f.errors, p95_ms: f.invocations ? f.p95_ms : null },
    realtime: {
      connections_now: fresh ? last.value : null,
      connections_peak: rt.length ? Math.max(...rt.map((p) => p.value)) : null,
    },
    events: {
      deliveries: hooks.rows[0].deliveries,
      deliveries_per_minute: Math.round((hooks.rows[0].deliveries / minutes) * 100) / 100,
      failed_deliveries: hooks.rows[0].dead,
      queue_waiting: queue.rows[0].waiting,
      workflow_runs: runs.rows[0].runs,
      workflow_failed: runs.rows[0].failed,
    },
    auth: { sign_ins: signIns, failed_sign_ins: auth.failed_logins },
    database: {
      cache_hit_percent: dbh.rows[0]?.cache_hit_percent ?? null,
      wraparound_percent: dbh.rows[0]?.wraparound_percent ?? null,
      replicas: lag.rows[0].replicas,
      replica_lag_bytes: lag.rows[0].lag_bytes === null ? null : Number(lag.rows[0].lag_bytes),
    },
  };
}
