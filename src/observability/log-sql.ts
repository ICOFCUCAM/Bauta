import type pg from 'pg';
import type { Database } from '../db/index.js';
import { ApiError } from '../rest/query.js';
import { splitStatements, stripComments } from '../schema/risk.js';

/**
 * SQL over logs (gap batch 5): one read-only SELECT over the views in bauta_logs (logs, api_logs,
 * auth_logs, storage_logs, realtime_logs, postgres_logs, security_logs, webhook_logs, admin_logs,
 * function_logs, requests, metrics, spans, cron_runs, pipeline_logs, replica_logs, pooler_logs, custom_logs,
 * auth_audit, storage_access). It runs as bauta_log_reader, a role that can
 * read those views and nothing else of BautaBase's, in a READ ONLY transaction with a timeout.
 * `:since` and `:until` stand for the chosen time range.
 */

export const LOG_VIEWS = [
  'logs',
  'api_logs',
  'auth_logs',
  'storage_logs',
  'realtime_logs',
  'postgres_logs',
  'security_logs',
  'webhook_logs',
  'admin_logs',
  'function_logs',
  'requests',
  'metrics',
  'spans',
  'cron_runs',
  'pipeline_logs',
  'replica_logs',
  'pooler_logs',
  'custom_logs',
  'auth_audit',
  'storage_access',
];

export interface LogSqlResult {
  columns: { name: string; type: number }[];
  rows: Record<string, unknown>[];
  truncated: boolean;
  duration_ms: number;
  /** True when the query ran as bauta_log_reader (it could only see the log views). */
  restricted: boolean;
}

/** Replace :since and :until with parameters; returns the text and the values used. */
export function bindRange(sql: string, since: Date, until: Date) {
  const values: Date[] = [];
  const index: Record<string, number> = {};
  const text = sql.replace(/(?<![:\w]):(since|until)\b/g, (_m, k: 'since' | 'until') => {
    if (!index[k]) {
      values.push(k === 'since' ? since : until);
      index[k] = values.length;
    }
    return `$${index[k]}::timestamptz`;
  });
  return { text, values };
}

export async function runLogSql(
  db: Database,
  sql: string,
  opts: { since: Date; until: Date; limit?: number; allowUnrestricted: boolean },
): Promise<LogSqlResult> {
  const body = String(sql ?? '')
    .trim()
    .replace(/;\s*$/, '');
  if (!body) throw new ApiError(400, 'sql is required');
  if (body.length > 20_000) throw new ApiError(400, 'sql is too long');
  if (splitStatements(body).length !== 1) throw new ApiError(400, 'One statement at a time');
  if (!/^\s*(select|with|values|table)\b/i.test(stripComments(body)))
    throw new ApiError(400, 'Only SELECT queries can run over logs', 'not_a_query');
  const limit = Math.min(Math.max(opts.limit ?? 1000, 1), 10_000);
  const { text, values } = bindRange(body, opts.since, opts.until);
  const c: pg.PoolClient = await db.pool.connect();
  const started = performance.now();
  try {
    await c.query('BEGIN READ ONLY');
    await c.query(`SET LOCAL statement_timeout = '15s'`);
    let restricted = true;
    try {
      await c.query('SAVEPOINT role');
      await c.query('SET LOCAL ROLE bauta_log_reader');
    } catch {
      await c.query('ROLLBACK TO SAVEPOINT role');
      restricted = false;
    }
    if (!restricted && !opts.allowUnrestricted)
      throw new ApiError(
        403,
        'SQL over logs needs the bauta_log_reader role (created by the migrations when the database role has CREATEROLE), or the sql:read permission',
        'log_reader_missing',
      );
    await c.query(`SET LOCAL search_path = bauta_logs, pg_catalog`);
    let r: pg.QueryResult;
    try {
      // The extended protocol takes exactly one statement.
      r = await c.query({
        text: `SELECT * FROM (${text}\n) AS q LIMIT ${limit + 1}`,
        values,
        queryMode: 'extended',
      } as pg.QueryConfig);
    } catch (e) {
      const err = e as { message: string; position?: string };
      throw new ApiError(400, err.message, 'query_failed');
    }
    return {
      columns: r.fields.map((f) => ({ name: f.name, type: f.dataTypeID })),
      rows: r.rows.slice(0, limit),
      truncated: r.rows.length > limit,
      duration_ms: Math.round(performance.now() - started),
      restricted,
    };
  } finally {
    await c.query('ROLLBACK').catch(() => {});
    c.release();
  }
}

/** Ready-made log queries (the Templates gallery in Studio). */
export const LOG_TEMPLATES: { id: string; title: string; description: string; chart?: 'bar'; sql: string }[] = [
  {
    id: 'recent-errors',
    title: 'Recent errors',
    description: 'Errors from every service, newest first.',
    sql: `select at, service, event, status, path, message
from logs
where level = 'error' and at between :since and :until
order by at desc
limit 100`,
  },
  {
    id: 'errors-by-service',
    title: 'Errors by service',
    description: 'Where errors come from in the period.',
    chart: 'bar',
    sql: `select service, count(*) as errors
from logs
where level = 'error' and at between :since and :until
group by service
order by errors desc`,
  },
  {
    id: 'requests-per-hour',
    title: 'Requests per hour',
    description: 'API traffic over time, from the request statistics.',
    chart: 'bar',
    sql: `select date_trunc('hour', minute) as hour, sum(count) as requests
from requests
where minute between :since and :until
group by 1
order by 1`,
  },
  {
    id: 'slowest-routes',
    title: 'Slowest routes',
    description: 'Average duration per route (at least 10 requests).',
    sql: `select service, method, route, sum(count) as requests,
       round((sum(duration_sum) / nullif(sum(count), 0))::numeric, 1) as avg_ms
from requests
where minute between :since and :until
group by 1, 2, 3
having sum(count) >= 10
order by avg_ms desc
limit 25`,
  },
  {
    id: 'status-codes',
    title: 'Status codes',
    description: 'How many requests ended in each status.',
    chart: 'bar',
    sql: `select status::text as status, count(*) as requests
from logs
where status is not null and at between :since and :until
group by status
order by requests desc`,
  },
  {
    id: 'server-errors',
    title: '5xx responses',
    description: 'Requests that ended in a server error (status 500 to 599), by service, path and status.',
    sql: `select service, status, method, path, count(*) as requests, max(at) as last
from logs
where status between 500 and 599 and at between :since and :until
group by service, status, method, path
order by requests desc
limit 100`,
  },
  {
    id: 'rest-requests',
    title: 'REST requests',
    description: 'Data API traffic under /rest/v1 only: requests, errors and duration per table.',
    sql: `select method, split_part(split_part(path, '?', 1), '/', 4) as resource, count(*) as requests,
       count(*) filter (where status >= 400) as errors,
       round(avg(duration_ms)::numeric, 1) as avg_ms
from api_logs
where path like '/rest/v1/%' and at between :since and :until
group by 1, 2
order by requests desc
limit 50`,
  },
  {
    id: 'top-paths',
    title: 'Most requested paths',
    description: 'The busiest paths and their error share.',
    sql: `select path, count(*) as requests,
       round(100.0 * count(*) filter (where status >= 500) / count(*), 2) as error_percent
from logs
where path is not null and at between :since and :until
group by path
order by requests desc
limit 25`,
  },
  {
    id: 'top-ips',
    title: 'Top client addresses',
    description: 'Which IPs send the most requests.',
    sql: `select ip, count(*) as requests, count(distinct user_id) as users,
       count(*) filter (where status = 429) as rate_limited
from logs
where ip is not null and at between :since and :until
group by ip
order by requests desc
limit 25`,
  },
  {
    id: 'egress',
    title: 'Egress by path',
    description: 'Which paths send the most data.',
    sql: `select path, count(*) as requests, pg_size_pretty(sum(bytes_out)) as sent, sum(bytes_out) as bytes
from logs
where bytes_out is not null and at between :since and :until
group by path
order by bytes desc
limit 25`,
  },
  {
    id: 'failed-sign-ins',
    title: 'Failed sign-ins',
    description: 'Sign-in failures by address, a sign of password guessing.',
    sql: `select ip, count(*) as failures, max(at) as last
from auth_logs
where event like 'auth.login.%' and status >= 400 and at between :since and :until
group by ip
order by failures desc
limit 25`,
  },
  {
    id: 'sign-ups-per-day',
    title: 'Sign-ups per day',
    description: 'New accounts over time.',
    chart: 'bar',
    sql: `select date_trunc('day', at) as day, count(*) as sign_ups
from auth_logs
where event = 'auth.signup' and status < 400 and at between :since and :until
group by 1
order by 1`,
  },
  {
    id: 'storage-downloads',
    title: 'Most downloaded files',
    description: 'Storage objects read most often.',
    sql: `select path, count(*) as downloads, pg_size_pretty(sum(bytes_out)) as sent
from storage_logs
where method = 'GET' and status < 400 and at between :since and :until
group by path
order by downloads desc
limit 25`,
  },
  {
    id: 'function-errors',
    title: 'Function errors',
    description: 'Edge Function invocations that failed.',
    sql: `select at, function, status, duration_ms, error
from function_logs
where (status >= 500 or error is not null) and at between :since and :until
order by at desc
limit 100`,
  },
  {
    id: 'function-durations',
    title: 'Function durations',
    description: 'Invocations, p50 and p95 per function.',
    sql: `select function, count(*) as invocations,
       percentile_cont(0.5) within group (order by duration_ms) as p50_ms,
       percentile_cont(0.95) within group (order by duration_ms) as p95_ms
from function_logs
where at between :since and :until
group by function
order by invocations desc`,
  },
  {
    id: 'postgres-errors',
    title: 'Database errors',
    description: 'Errors from the PostgreSQL server log, grouped by SQLSTATE.',
    sql: `select data->>'sqlstate' as sqlstate, count(*) as errors, max(at) as last, min(message) as example
from postgres_logs
where level = 'error' and at between :since and :until
group by 1
order by errors desc`,
  },
  {
    id: 'slow-queries',
    title: 'Slow statements',
    description: 'Statements PostgreSQL logged as slow (log_min_duration_statement).',
    sql: `select at, duration_ms, role, data->>'database' as database, message
from postgres_logs
where event = 'postgres.slow_query' and at between :since and :until
order by duration_ms desc
limit 50`,
  },
  {
    id: 'commits',
    title: 'Commits',
    description:
      'Transactions committed, from statement logging (log_statement = all, or log_min_duration_statement = 0).',
    sql: `select at, role, data->>'database' as database, data->>'application' as application, message
from postgres_logs
where data->>'command' = 'COMMIT' and at between :since and :until
order by at desc
limit 100`,
  },
  {
    id: 'commits-by-user',
    title: 'Commits by user',
    description: 'Committed transactions per database role, from statement logging.',
    chart: 'bar',
    sql: `select coalesce(role, '(unknown)') as role, count(*) as commits
from postgres_logs
where data->>'command' = 'COMMIT' and at between :since and :until
group by 1
order by commits desc`,
  },
  {
    id: 'statements-by-command',
    title: 'Statements by command',
    description: 'What the database ran, by SQL command, from statement logging.',
    chart: 'bar',
    sql: `select data->>'command' as command, count(*) as statements
from postgres_logs
where data->>'command' is not null and at between :since and :until
group by 1
order by statements desc`,
  },
  {
    id: 'error-count-by-user',
    title: 'Error count by user',
    description: 'Failed requests per signed-in user, across every service.',
    sql: `select user_id, count(*) as errors, count(distinct path) as paths, max(at) as last, min(status) as lowest_status
from logs
where user_id is not null and status >= 400 and at between :since and :until
group by user_id
order by errors desc
limit 50`,
  },
  {
    id: 'requests-by-geography',
    title: 'Requests by geography',
    description:
      'Requests per country. Needs the country header setting (Settings → Logs), filled in by your CDN or proxy.',
    chart: 'bar',
    sql: `select coalesce(data->>'country', '(unknown)') as country, count(*) as requests,
       count(*) filter (where status >= 500) as errors
from logs
where method is not null and at between :since and :until
group by 1
order by requests desc
limit 50`,
  },
  {
    id: 'storage-cache-misses',
    title: 'Storage top cache misses',
    description: 'Objects served in full from storage most often: candidates for a longer cache-control or a CDN.',
    sql: `select bucket_id, name, count(*) as misses, pg_size_pretty(sum(bytes_out)) as sent,
       count(*) filter (where cache = 'hit') as hits
from storage_access
where cache in ('miss', 'hit') and at between :since and :until
group by bucket_id, name
having count(*) filter (where cache = 'miss') > 0
order by misses desc
limit 25`,
  },
  {
    id: 'pipeline-events',
    title: 'Pipeline events',
    description: 'Starts, stops, status changes, copies, errors and retries of every pipeline.',
    sql: `select at, data->>'pipeline' as pipeline, level, event, message
from pipeline_logs
where event <> 'pipeline.batch' and at between :since and :until
order by at desc
limit 200`,
  },
  {
    id: 'pipeline-throughput',
    title: 'Pipeline throughput',
    description: 'Changes delivered per pipeline and hour, with the slowest batch.',
    chart: 'bar',
    sql: `select date_trunc('hour', at) as hour, data->>'pipeline' as pipeline,
       sum((data->>'changes')::int) as changes, max(duration_ms) as slowest_batch_ms
from pipeline_logs
where event = 'pipeline.batch' and at between :since and :until
group by 1, 2
order by 1, 2`,
  },
  {
    id: 'replica-events',
    title: 'Replication events',
    description:
      'Read replicas falling behind, becoming unreachable, recovering and failing reads, with replication messages from the PostgreSQL log (slots, WAL senders, logical decoding).',
    sql: `select at, data->>'replica' as source, level, event, message
from replica_logs
where at between :since and :until
union all
select at, 'postgres', level, event, message
from postgres_logs
where event = 'postgres.replication' and at between :since and :until
order by at desc
limit 200`,
  },
  {
    id: 'pooler-events',
    title: 'Pooler events',
    description:
      'Connection pooler logins that failed, refused connections (bans, TLS, network restrictions, too many clients), wait timeouts and database errors, by pool.',
    sql: `select coalesce(data->>'user', '') || '@' || coalesce(data->>'database', '') as pool, event, level,
       count(*) as events, count(distinct data->>'ip') as addresses, max(at) as last
from pooler_logs
where event <> 'pooler.client_connected' and event <> 'pooler.client_disconnected'
  and at between :since and :until
group by 1, 2, 3
order by events desc`,
  },
  {
    id: 'pooler-clients',
    title: 'Pooler clients',
    description: 'Client connections through the pooler by role, database and address, with how long they stayed.',
    sql: `select data->>'user' as role, data->>'database' as database, data->>'ip' as ip,
       count(*) filter (where event = 'pooler.client_connected') as connects,
       round(avg((data->>'seconds')::numeric) filter (where event = 'pooler.client_disconnected')) as avg_seconds
from pooler_logs
where event in ('pooler.client_connected', 'pooler.client_disconnected') and at between :since and :until
group by 1, 2, 3
order by connects desc
limit 100`,
  },
  {
    id: 'custom-events',
    title: 'Your own events',
    description: 'Events your apps sent to POST /admin/v1/logs/events, by collection and event.',
    chart: 'bar',
    sql: `select collection, event, count(*) as events, max(at) as last
from custom_logs
where at between :since and :until
group by 1, 2
order by events desc`,
  },
  {
    id: 'auth-audit',
    title: 'Auth audit logs',
    description: 'Sign-ins, sign-ups, token refreshes and account changes from the auth audit trail.',
    sql: `select at, action, actor, log_type, ip
from auth_audit
where at between :since and :until
order by at desc
limit 200`,
  },
  {
    id: 'security-events',
    title: 'Security events',
    description: 'What Sentinel blocked or flagged.',
    sql: `select event, count(*) as events, count(distinct ip) as addresses, max(at) as last
from security_logs
where at between :since and :until
group by event
order by events desc`,
  },
  {
    id: 'realtime-errors',
    title: 'Realtime errors',
    description: 'Refused joins, unauthorized channels and dropped clients.',
    sql: `select event, count(*) as events, max(at) as last
from realtime_logs
where level in ('warn', 'error') and at between :since and :until
group by event
order by events desc`,
  },
  {
    id: 'cron-failures',
    title: 'Failed cron runs',
    description: 'SQL cron jobs and scheduled functions that failed.',
    sql: `select started_at, kind, job, duration_ms, message
from cron_runs
where status = 'failed' and started_at between :since and :until
order by started_at desc
limit 100`,
  },
];
