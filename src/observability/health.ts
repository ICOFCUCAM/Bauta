import type { Database } from '../db/index.js';
import { percentile } from './telemetry.js';

/**
 * Project health (design 07): a score from 0 to 100 with the reasons behind it, an advisor that
 * spots services failing more than usual, a performance advisor for the database, and the data of
 * the public status page.
 */

export interface HealthCheck {
  id: string;
  status: 'ok' | 'warn' | 'fail';
  title: string;
  detail?: string;
  link?: string;
}

export interface HealthInputs {
  findings: () => { level: string }[];
  backups: () => { lastSuccessAt?: number | null; lastVerifyStatus?: string | null; enabled: boolean };
  diagnostics: () => Promise<{ status: string }[]>;
  /** Whether a standby is ready for a database failover (null: no standbys set up). */
  failover?: () => { status: 'ok' | 'warn' | 'fail'; title: string } | null;
}

const PENALTY = { ok: 0, warn: 8, fail: 25 };

async function errorRate(db: Database, minutes: number, service?: string, offsetMinutes = 0) {
  const r = (
    await db.query(
      `SELECT coalesce(sum(count), 0) AS total, coalesce(sum(count) FILTER (WHERE status_class = 5), 0) AS errors
         FROM bauta.request_stats
        WHERE minute >= now() - make_interval(mins => $1::int + $3::int) AND minute < now() - make_interval(mins => $3::int)
          AND ($2::text IS NULL OR service = $2)`,
      [minutes, service ?? null, offsetMinutes],
    )
  ).rows[0];
  const total = Number(r.total);
  return { total, errors: Number(r.errors), rate: total ? Number(r.errors) / total : 0 };
}

export async function healthReport(db: Database, inputs: HealthInputs) {
  const checks: HealthCheck[] = [];
  const add = (c: HealthCheck) => checks.push(c);

  // Checks that read BautaBase's own tables are skipped when the database doesn't answer: the
  // database check below then reports that, instead of the whole report failing.
  const safely = async <T>(fn: () => Promise<T>): Promise<T | undefined> => {
    try {
      return await fn();
    } catch {
      return undefined;
    }
  };
  const incidents = await safely(
    async () =>
      (
        await db.query(
          `SELECT rule_name, severity, started_at, message FROM bauta.alert_incidents WHERE resolved_at IS NULL ORDER BY started_at`,
        )
      ).rows,
  );
  if (incidents)
    add(
      incidents.length
        ? {
            id: 'incidents',
            status: incidents.some((i) => i.severity === 'critical') ? 'fail' : 'warn',
            title: `${incidents.length} alert${incidents.length === 1 ? '' : 's'} firing`,
            detail: incidents.map((i) => i.message).join('; '),
            link: '#/observability/~alerts',
          }
        : { id: 'incidents', status: 'ok', title: 'No alerts firing' },
    );

  const er = await safely(() => errorRate(db, 15));
  if (er)
    add({
      id: 'error-rate',
      status: er.total < 20 ? 'ok' : er.rate > 0.05 ? 'fail' : er.rate > 0.01 ? 'warn' : 'ok',
      title: er.total
        ? `Server errors: ${(er.rate * 100).toFixed(2)}% of ${er.total} requests (15 min)`
        : 'No traffic in the last 15 minutes',
      link: '#/observability/~logs?level=error',
    });

  const lat =
    (await safely(
      async () =>
        (
          await db.query<{ buckets: string[] }>(
            `SELECT buckets FROM bauta.request_stats WHERE minute > now() - interval '15 minutes' AND service <> 'admin'`,
          )
        ).rows,
    )) ?? [];
  const sum: number[] = [];
  for (const r of lat) r.buckets.forEach((v, i) => (sum[i] = (sum[i] ?? 0) + Number(v)));
  const p95 = percentile(sum, 0.95);
  if (p95 !== null)
    add({
      id: 'latency',
      status: p95 > 5000 ? 'fail' : p95 > 1500 ? 'warn' : 'ok',
      title: `p95 latency ${p95} ms (15 min)`,
      link: '#/observability/~api',
    });

  const b = inputs.backups();
  if (!b.enabled) add({ id: 'backups', status: 'warn', title: 'Scheduled backups are off', link: '#/backups' });
  else if (!b.lastSuccessAt)
    add({ id: 'backups', status: 'warn', title: 'No successful backup yet', link: '#/backups' });
  else {
    const hours = (Date.now() - b.lastSuccessAt) / 3_600_000;
    add({
      id: 'backups',
      status: b.lastVerifyStatus === 'failed' ? 'fail' : hours > 48 ? 'warn' : 'ok',
      title:
        b.lastVerifyStatus === 'failed'
          ? 'The last backup failed its restore test'
          : `Last backup ${Math.round(hours)} h ago`,
      link: '#/backups',
    });
  }

  const f = inputs.findings();
  const critical = f.filter((x) => x.level === 'critical').length;
  const high = f.filter((x) => x.level === 'high').length;
  add({
    id: 'security',
    status: critical ? 'fail' : high ? 'warn' : 'ok',
    title:
      critical || high
        ? `Security: ${critical} critical and ${high} high findings`
        : 'No critical or high security findings',
    link: '#/security',
  });

  // Is the database usable: reachable, writable, far from transaction ID wraparound.
  try {
    const d = (
      await db.query(
        `SELECT pg_is_in_recovery() AS recovery, current_setting('default_transaction_read_only') = 'on' AS ro,
                (SELECT max(age(datfrozenxid)) FROM pg_database)::bigint AS xid_age`,
      )
    ).rows[0];
    const age = Number(d.xid_age);
    add({
      id: 'database',
      status: d.recovery || d.ro || age > 1_600_000_000 ? 'fail' : age > 1_000_000_000 ? 'warn' : 'ok',
      title: d.recovery
        ? 'The database is a read-only standby'
        : d.ro
          ? 'The database is read-only (default_transaction_read_only)'
          : age > 1_000_000_000
            ? `Transaction IDs are ${Math.round((age / 2_147_483_648) * 100)}% of the way to wraparound: vacuum the oldest tables`
            : 'The database is up and writable',
      link: '#/observability/~logs?service=postgres',
    });
  } catch (e) {
    add({
      id: 'database',
      status: 'fail',
      title: `The database is not answering: ${(e as Error).message}`,
      link: '#/observability/~logs?service=postgres',
    });
  }

  const diag = await inputs.diagnostics().catch(() => []);
  const dFail = diag.filter((d) => d.status === 'fail').length;
  const dWarn = diag.filter((d) => d.status === 'warn').length;
  add({
    id: 'diagnostics',
    status: dFail ? 'fail' : dWarn ? 'warn' : 'ok',
    title: dFail || dWarn ? `Diagnostics: ${dFail} failing, ${dWarn} warnings` : 'Diagnostics pass',
    link: '#/observability/~diagnostics',
  });

  const metric = async (name: string, agg: 'min' | 'max') =>
    (
      await db.query<{ v: number | null }>(
        `SELECT ${agg}(value) AS v FROM (SELECT DISTINCT ON (node, labels) value FROM bauta.metric_points
           WHERE name = $1 AND at > now() - interval '5 minutes' ORDER BY node, labels, at DESC) x`,
        [name],
      )
    ).rows[0].v;
  const disk = (await safely(() => metric('disk_free_percent', 'min'))) ?? null;
  if (disk !== null)
    add({
      id: 'disk',
      status: disk < 3 ? 'fail' : disk < 10 ? 'warn' : 'ok',
      title: `Lowest free disk space: ${Math.round(disk)}%`,
      link: '#/observability/~infrastructure',
    });
  const conns = (await safely(() => metric('db_connections_percent', 'max'))) ?? null;
  if (conns !== null)
    add({
      id: 'db-connections',
      status: conns > 95 ? 'fail' : conns > 80 ? 'warn' : 'ok',
      title: `Database connections: ${Math.round(conns)}% of the maximum`,
      link: '#/observability/~database',
    });
  const fo = inputs.failover?.();
  if (fo) add({ id: 'failover', ...fo, link: '#/database/~failover' });
  const down = Number(
    (await safely(
      async () =>
        (
          await db.query(
            `SELECT count(*) AS n FROM sentinel.nodes WHERE last_seen < now() - interval '2 minutes' AND last_seen > now() - interval '1 hour'`,
          )
        ).rows[0].n,
    )) ?? 0,
  );
  if (down)
    add({
      id: 'servers',
      status: 'warn',
      title: `${down} server${down === 1 ? '' : 's'} stopped reporting in the last hour`,
      link: '#/observability/~infrastructure',
    });
  const dead = await safely(async () =>
    Number(
      (
        await db.query(
          `SELECT count(*) AS n FROM bauta.webhook_deliveries WHERE status = 'dead' AND created_at > now() - interval '24 hours'`,
        )
      ).rows[0].n,
    ),
  );
  if (dead !== undefined)
    add({
      id: 'webhooks',
      status: dead ? 'warn' : 'ok',
      title: dead ? `${dead} webhook deliveries gave up (24 h)` : 'Webhook deliveries are succeeding',
      link: '#/observability/~webhooks',
    });

  const score = Math.max(0, 100 - checks.reduce((n, c) => n + PENALTY[c.status], 0));
  return {
    score,
    grade: score >= 90 ? 'healthy' : score >= 70 ? 'attention' : 'unhealthy',
    checks,
    incidents: incidents ?? [],
    advice: (await safely(() => healthAdvisor(db))) ?? [],
  };
}

/** Services whose error rate in the last hour is well above their usual (previous 24 h). */
export async function healthAdvisor(db: Database) {
  const services = (
    await db.query<{ service: string }>(
      `SELECT DISTINCT service FROM bauta.request_stats WHERE minute > now() - interval '1 hour'`,
    )
  ).rows;
  const advice = [];
  for (const { service } of services) {
    const now = await errorRate(db, 60, service);
    const usual = await errorRate(db, 24 * 60, service, 60);
    if (now.total < 20 || now.rate < 0.01) continue;
    if (now.rate < Math.max(usual.rate * 3, 0.01)) continue;
    const routes = (
      await db.query(
        `SELECT route, method, sum(count) FILTER (WHERE status_class = 5)::int AS errors, sum(count)::int AS requests
           FROM bauta.request_stats WHERE minute > now() - interval '1 hour' AND service = $1
          GROUP BY 1, 2 HAVING sum(count) FILTER (WHERE status_class = 5) > 0 ORDER BY 3 DESC LIMIT 5`,
        [service],
      )
    ).rows;
    const samples = (
      await db.query(
        `SELECT request_id, path, status, message, at FROM bauta.logs
          WHERE service = $1 AND level = 'error' AND at > now() - interval '1 hour' ORDER BY id DESC LIMIT 5`,
        [service],
      )
    ).rows;
    advice.push({
      service,
      error_rate: now.rate,
      usual_error_rate: usual.rate,
      message: `${service}: ${(now.rate * 100).toFixed(1)}% of requests failed in the last hour (usually ${(usual.rate * 100).toFixed(2)}%)`,
      routes,
      samples,
    });
  }
  return advice;
}

/** Database performance advice: slow statements, missing indexes on foreign keys, unused indexes, scans, bloat. */
export async function performanceAdvisor(db: Database) {
  const items: {
    kind: string;
    level: 'info' | 'warn';
    title: string;
    detail?: string;
    sql?: string;
    table?: string;
  }[] = [];
  const statements = await db
    .query(
      `SELECT left(query, 300) AS query, calls, round(mean_exec_time::numeric, 1) AS mean_ms, round(total_exec_time::numeric) AS total_ms
         FROM pg_stat_statements WHERE dbid = (SELECT oid FROM pg_database WHERE datname = current_database())
           AND mean_exec_time > 100 AND calls > 10 ORDER BY total_exec_time DESC LIMIT 10`,
    )
    .then((r) => r.rows)
    .catch(() => null);
  if (statements === null)
    items.push({
      kind: 'pg_stat_statements',
      level: 'info',
      title: 'Install pg_stat_statements to see your slowest queries',
      detail: 'It needs shared_preload_libraries = pg_stat_statements on the database server, then CREATE EXTENSION.',
      sql: 'CREATE EXTENSION IF NOT EXISTS pg_stat_statements;',
    });
  else
    for (const s of statements)
      items.push({
        kind: 'slow_query',
        level: 'warn',
        title: `Slow query: ${s.mean_ms} ms on average over ${s.calls} calls`,
        detail: s.query,
      });

  const fks = (
    await db.query(
      `SELECT c.conrelid::regclass::text AS tbl, c.conname, string_agg(quote_ident(a.attname), ', ' ORDER BY k.n) AS cols,
              (SELECT n_live_tup FROM pg_stat_user_tables t WHERE t.relid = c.conrelid) AS rows
         FROM pg_constraint c
         CROSS JOIN LATERAL unnest(c.conkey) WITH ORDINALITY AS k(attnum, n)
         JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = k.attnum
         JOIN pg_namespace ns ON ns.oid = (SELECT relnamespace FROM pg_class WHERE oid = c.conrelid)
        WHERE c.contype = 'f' AND ns.nspname NOT IN ('pg_catalog', 'information_schema', 'auth', 'storage', 'realtime', 'bauta', 'sentinel')
          AND NOT EXISTS (
            SELECT 1 FROM pg_index i WHERE i.indrelid = c.conrelid
               AND (i.indkey::int2[])[0:array_length(c.conkey, 1) - 1] @> c.conkey AND (i.indkey::int2[])[0:array_length(c.conkey, 1) - 1] <@ c.conkey)
        GROUP BY 1, 2, c.conrelid ORDER BY 4 DESC NULLS LAST LIMIT 101`,
    )
  ).rows;
  // Up to 100, biggest tables first; past that, one line says how to see the rest.
  for (const f of fks.slice(0, 100))
    items.push({
      kind: 'unindexed_foreign_key',
      level: Number(f.rows) > 10_000 ? 'warn' : 'info',
      table: f.tbl,
      title: `Foreign key ${f.conname} on ${f.tbl} (${f.cols}) has no index`,
      detail: 'Joins on it, and deletes in the table it references, scan the whole table.',
      sql: `CREATE INDEX CONCURRENTLY ON ${f.tbl} (${f.cols});`,
    });
  if (fks.length > 100)
    items.push({
      kind: 'unindexed_foreign_key',
      level: 'info',
      title: 'More than 100 foreign keys have no index',
      detail:
        'The 100 on the largest tables are listed. Advisors → Performance lists every one (unindexed_foreign_key).',
    });

  const scans = (
    await db.query(
      `SELECT schemaname || '.' || relname AS tbl, seq_scan, seq_tup_read, idx_scan, n_live_tup
         FROM pg_stat_user_tables
        WHERE n_live_tup > 10000 AND seq_scan > 50 AND seq_tup_read / greatest(seq_scan, 1) > 10000
          AND coalesce(idx_scan, 0) < seq_scan
        ORDER BY seq_tup_read DESC LIMIT 10`,
    )
  ).rows;
  for (const t of scans)
    items.push({
      kind: 'sequential_scans',
      level: 'warn',
      table: t.tbl,
      title: `${t.tbl} is mostly read by full scans (${t.seq_scan} scans, ${t.idx_scan ?? 0} index scans, ${t.n_live_tup} rows)`,
      detail:
        'Find the queries filtering this table (logs, pg_stat_statements) and index the columns they filter or sort on.',
    });

  const unused = (
    await db.query(
      `SELECT s.schemaname || '.' || s.indexrelname AS idx, s.schemaname || '.' || s.relname AS tbl,
              pg_relation_size(s.indexrelid) AS bytes
         FROM pg_stat_user_indexes s JOIN pg_index i ON i.indexrelid = s.indexrelid
        WHERE s.idx_scan = 0 AND NOT i.indisunique AND NOT i.indisprimary AND pg_relation_size(s.indexrelid) > 1048576
          AND s.schemaname NOT IN ('auth', 'storage', 'bauta', 'sentinel')
        ORDER BY 3 DESC LIMIT 51`,
    )
  ).rows;
  for (const u of unused.slice(0, 50))
    items.push({
      kind: 'unused_index',
      level: 'info',
      table: u.tbl,
      title: `Index ${u.idx} has never been used (${Math.round(Number(u.bytes) / 1048576)} MB)`,
      detail: 'It slows down every write. Check it is not needed on another server or for rare reports, then drop it.',
      sql: `DROP INDEX CONCURRENTLY ${u.idx};`,
    });
  if (unused.length > 50)
    items.push({
      kind: 'unused_index',
      level: 'info',
      title: 'More than 50 indexes over 1 MB have never been used',
      detail: 'The 50 largest are listed. Advisors → Performance lists every one (unused_index).',
    });

  const bloat = (
    await db.query(
      `SELECT schemaname || '.' || relname AS tbl, n_dead_tup, n_live_tup, last_autovacuum
         FROM pg_stat_user_tables WHERE n_dead_tup > 10000 AND n_dead_tup > n_live_tup * 0.2 ORDER BY n_dead_tup DESC LIMIT 10`,
    )
  ).rows;
  for (const b of bloat)
    items.push({
      kind: 'dead_rows',
      level: 'warn',
      table: b.tbl,
      title: `${b.tbl} has ${b.n_dead_tup} dead rows (${b.n_live_tup} live)`,
      detail: `Autovacuum ${b.last_autovacuum ? `last ran ${new Date(b.last_autovacuum).toISOString()}` : 'has not run'}; it may be falling behind.`,
      sql: `VACUUM (ANALYZE) ${b.tbl};`,
    });

  const routes = (
    await db.query<{ route: string; method: string; count: string; buckets: string[][] }>(
      `SELECT route, method, sum(count) AS count, array_agg(buckets) AS buckets FROM bauta.request_stats
        WHERE minute > now() - interval '24 hours' AND service IN ('api', 'storage', 'auth', 'functions')
        GROUP BY 1, 2 HAVING sum(count) > 20`,
    )
  ).rows
    .map((r) => {
      const sum: number[] = [];
      for (const b of r.buckets) b.forEach((v, i) => (sum[i] = (sum[i] ?? 0) + Number(v)));
      return { route: r.route, method: r.method, requests: Number(r.count), p95: percentile(sum, 0.95) ?? 0 };
    })
    .filter((r) => r.p95 >= 500)
    .sort((a, b) => b.p95 - a.p95)
    .slice(0, 5);
  for (const r of routes)
    items.push({
      kind: 'slow_route',
      level: 'warn',
      title: `${r.method} ${r.route}: p95 ${r.p95} ms over ${r.requests} requests (24 h)`,
      detail: 'Open a slow request’s trace in the logs explorer to see where the time goes.',
    });
  return { items, pg_stat_statements: statements !== null };
}

/** The public status page: each component's state and public incidents. Nothing sensitive. */
export async function statusPage(db: Database, ready: () => Promise<Record<string, boolean>>) {
  const comps: [string, string][] = [
    ['api', 'Database API'],
    ['auth', 'Authentication'],
    ['storage', 'Storage'],
    ['realtime', 'Realtime'],
    ['functions', 'Edge Functions'],
  ];
  const checks = await ready().catch(() => ({ database: false }) as Record<string, boolean>);
  const components = [];
  for (const [service, name] of comps) {
    const er = await errorRate(db, 15, service);
    let status: 'operational' | 'degraded' | 'outage' =
      er.total >= 20 && er.rate > 0.25 ? 'outage' : er.total >= 20 && er.rate > 0.02 ? 'degraded' : 'operational';
    if (service === 'realtime' && checks.realtime === false) status = 'degraded';
    if (!checks.database) status = 'outage';
    components.push({ name, status });
  }
  components.push({ name: 'Database', status: checks.database ? 'operational' : 'outage' });
  const incidents = (
    await db.query(
      `SELECT i.rule_name AS title, i.severity, i.started_at, i.resolved_at FROM bauta.alert_incidents i
         JOIN bauta.alert_rules r ON r.id = i.rule_id
        WHERE r.public AND (i.resolved_at IS NULL OR i.resolved_at > now() - interval '7 days')
        ORDER BY i.started_at DESC LIMIT 20`,
    )
  ).rows;
  const worst = components.some((c) => c.status === 'outage')
    ? 'outage'
    : components.some((c) => c.status === 'degraded') || incidents.some((i) => !i.resolved_at)
      ? 'degraded'
      : 'operational';
  return { status: worst, components, incidents, updated_at: new Date().toISOString() };
}
