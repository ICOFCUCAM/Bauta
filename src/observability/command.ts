import type { Database } from '../db/index.js';
import type { Config } from '../config.js';
import { percentile, LATENCY_BUCKETS } from './telemetry.js';
import { REPLACED_SQL } from './replaced.js';

/**
 * The command centre (transformation plan, phase A): a live map of this installation and capacity
 * forecasts. Every status here is computed from something BautaBase measured (request statistics,
 * sampled metrics, the database itself, the servers' heartbeats); a part that has no measurement
 * says "unknown" rather than "ok".
 */

export type Status = 'ok' | 'warn' | 'fail' | 'idle' | 'off' | 'unknown';

export interface TopologyNode {
  id: string;
  label: string;
  /**
   * Column of the map: 0 entry, 1 services, 2 data, 3 recovery. Security and servers sit apart, as
   * do background jobs, external services and client applications (M4.5).
   */
  layer: 0 | 1 | 2 | 3 | 'security' | 'servers' | 'jobs' | 'external' | 'clients';
  status: Status;
  detail: string;
  metrics: { label: string; value: number | string | null; unit?: 'bytes' | 'percent' | 'ms' | 'per_min' | 's' }[];
  link?: string;
}

export interface TopologyEdge {
  from: string;
  to: string;
  /** Requests per minute over the window, where BautaBase counts them. */
  per_min?: number;
}

export interface TopologyProbes {
  realtimeListening: () => boolean;
  poolerEnabled: () => boolean;
  backups: () => { enabled: boolean; lastSuccessAt?: number | null; lastVerifyStatus?: string | null };
  pitr: () => { enabled: boolean; lastWalAt: number; slotActive: boolean };
  findings: () => { level: string }[];
  /** Whether Sentinel runs here (licence); unset means it does. */
  sentinelActive?: () => boolean;
  opalava: () => Promise<{ connected: boolean; status?: string }>;
}

/** The window the map's traffic covers. */
export const WINDOW_MINUTES = 15;

const SERVICES: [string, string, string][] = [
  ['api', 'REST API', '#/api'],
  ['auth', 'Authentication', '#/auth'],
  ['storage', 'Storage', '#/storage'],
  ['realtime', 'Realtime', '#/realtime'],
  ['functions', 'Edge Functions', '#/functions'],
  ['webhooks', 'Webhooks', '#/webhooks'],
  ['admin', 'Studio and admin API', '#/observability/~services'],
  ['system', 'GraphQL and other', '#/observability/~services'],
];

/** 5xx share of requests to a status: over 5% failing, over 1% a warning, no traffic idle. */
export function trafficStatus(requests: number, errors: number): Status {
  if (!requests) return 'idle';
  const rate = errors / requests;
  return rate > 0.05 ? 'fail' : rate > 0.01 ? 'warn' : 'ok';
}

const worst = (s: Status[]): Status => {
  for (const x of ['fail', 'warn', 'ok', 'idle', 'unknown', 'off'] as Status[]) if (s.includes(x)) return x;
  return 'unknown';
};

async function safely<T>(f: () => Promise<T>): Promise<T | undefined> {
  try {
    return await f();
  } catch {
    return undefined;
  }
}

export async function topology(
  db: Database,
  cfg: Config,
  probes: TopologyProbes,
  /** Which security consoles the caller may see (owners, admins and the security role). */
  sees: { sentinel: boolean; opalava: boolean } = { sentinel: true, opalava: true },
) {
  const nodes: TopologyNode[] = [];
  const edges: TopologyEdge[] = [];
  const add = (n: TopologyNode) => nodes.push(n);

  // ---------------------------------------------------------------- traffic per service
  const traffic = (
    await db.query<{ service: string; count: string; errors: string; buckets: string[] | null }>(
      `SELECT service, sum(count) AS count, coalesce(sum(count) FILTER (WHERE status_class = 5), 0) AS errors,
              ARRAY(SELECT sum(b) FROM bauta.request_stats s2, unnest(s2.buckets) WITH ORDINALITY AS u(b, i)
                     WHERE s2.minute >= now() - make_interval(mins => $1) AND s2.service = s.service
                     GROUP BY i ORDER BY i) AS buckets
         FROM bauta.request_stats s
        WHERE minute >= now() - make_interval(mins => $1)
        GROUP BY service`,
      [WINDOW_MINUTES],
    )
  ).rows;
  const byService = new Map(
    traffic.map((t) => {
      const b = (t.buckets ?? []).map(Number);
      while (b.length < LATENCY_BUCKETS.length + 1) b.push(0);
      return [t.service, { requests: Number(t.count), errors: Number(t.errors), buckets: b }];
    }),
  );
  const all = [...byService.values()];
  const total = all.reduce((n, s) => n + s.requests, 0);
  const totalErrors = all.reduce((n, s) => n + s.errors, 0);
  const allBuckets = all.reduce(
    (acc, s) => acc.map((v, i) => v + s.buckets[i]),
    new Array(LATENCY_BUCKETS.length + 1).fill(0) as number[],
  );
  const perMin = (n: number) => Math.round((n / WINDOW_MINUTES) * 10) / 10;

  add({
    id: 'gateway',
    label: 'API gateway',
    layer: 0,
    status: trafficStatus(total, totalErrors),
    detail: total
      ? `${total} requests in the last ${WINDOW_MINUTES} minutes`
      : `No requests in the last ${WINDOW_MINUTES} minutes`,
    metrics: [
      { label: 'Requests', value: perMin(total), unit: 'per_min' },
      { label: 'Server errors', value: total ? (totalErrors / total) * 100 : null, unit: 'percent' },
      { label: 'p95 latency', value: total ? percentile(allBuckets, 0.95) : null, unit: 'ms' },
    ],
    link: '#/observability',
  });

  // ---------------------------------------------------------------- latest sampled metrics
  const latest = (
    await db.query<{ node: string; name: string; labels: Record<string, string>; value: number }>(
      `SELECT DISTINCT ON (node, name, labels) node, name, labels, value FROM bauta.metric_points
        WHERE at > now() - interval '5 minutes' ORDER BY node, name, labels, at DESC`,
    )
  ).rows;
  const metric = (name: string, agg: 'sum' | 'max' | 'min' = 'sum', where?: (l: Record<string, string>) => boolean) => {
    const v = latest.filter((m) => m.name === name && (!where || where(m.labels ?? {}))).map((m) => Number(m.value));
    if (!v.length) return null;
    return agg === 'sum' ? v.reduce((a, b) => a + b, 0) : agg === 'max' ? Math.max(...v) : Math.min(...v);
  };

  for (const [id, label, link] of SERVICES) {
    const s = byService.get(id);
    const requests = s?.requests ?? 0;
    let status = trafficStatus(requests, s?.errors ?? 0);
    let detail = requests
      ? `${requests} requests, ${s!.errors} server errors (${WINDOW_MINUTES} min)`
      : `No requests (${WINDOW_MINUTES} min)`;
    const metrics: TopologyNode['metrics'] = [
      { label: 'Requests', value: perMin(requests), unit: 'per_min' },
      { label: 'p95 latency', value: requests ? percentile(s!.buckets, 0.95) : null, unit: 'ms' },
    ];
    if (id === 'realtime') {
      const listening = probes.realtimeListening();
      if (!listening) {
        status = 'fail';
        detail = 'The realtime server is not listening';
      }
      metrics.push({ label: 'Connections', value: metric('realtime_connections') });
    }
    if (id === 'functions') metrics.push({ label: 'Warm instances', value: metric('function_instances') });
    if (id === 'storage') metrics.push({ label: 'Stored', value: metric('storage_bytes', 'max'), unit: 'bytes' });
    if (id === 'auth') metrics.push({ label: 'Users', value: metric('auth_users', 'max') });
    add({ id, label, layer: 1, status, detail, metrics, link });
    edges.push({ from: 'gateway', to: id, per_min: perMin(requests) });
  }

  // ---------------------------------------------------------------- data layer
  const pooler = probes.poolerEnabled();
  if (pooler) {
    const clients = metric('pooler_clients');
    const timeouts = metric('pooler_wait_timeouts_per_min');
    add({
      id: 'pooler',
      label: 'Connection pooler',
      layer: 2,
      status: clients === null ? 'unknown' : timeouts && timeouts > 0 ? 'warn' : 'ok',
      detail:
        clients === null
          ? 'No sample in the last 5 minutes'
          : timeouts && timeouts > 0
            ? 'Clients are timing out waiting for a connection'
            : `${clients} client connections`,
      metrics: [
        { label: 'Clients', value: clients },
        { label: 'Transactions', value: metric('pooler_transactions_per_min'), unit: 'per_min' },
        { label: 'Wait timeouts', value: timeouts, unit: 'per_min' },
      ],
      link: '#/database/~pooler',
    });
  }

  const d = await safely(
    async () =>
      (
        await db.query<{
          version: string;
          recovery: boolean;
          size: string;
          conns: number;
          max: number;
          ro: boolean;
        }>(
          `SELECT current_setting('server_version') AS version, pg_is_in_recovery() AS recovery,
                  pg_database_size(current_database())::text AS size,
                  (SELECT count(*)::int FROM pg_stat_activity WHERE datname = current_database()) AS conns,
                  current_setting('max_connections')::int AS max,
                  current_setting('default_transaction_read_only') = 'on' AS ro`,
        )
      ).rows[0],
  );
  if (d) {
    const pct = (d.conns / Math.max(1, d.max)) * 100;
    add({
      id: 'database',
      label: 'PostgreSQL (primary)',
      layer: 2,
      status: d.recovery || d.ro ? 'fail' : pct > 95 ? 'fail' : pct > 80 ? 'warn' : 'ok',
      detail: d.recovery
        ? 'The database is a read-only standby'
        : d.ro
          ? 'The database is read-only'
          : `PostgreSQL ${d.version.split(' ')[0]}, up and writable`,
      metrics: [
        { label: 'Connections', value: `${d.conns} / ${d.max}` },
        { label: 'Connections used', value: pct, unit: 'percent' },
        { label: 'Size', value: Number(d.size), unit: 'bytes' },
      ],
      link: '#/database',
    });
  } else {
    add({
      id: 'database',
      label: 'PostgreSQL (primary)',
      layer: 2,
      status: 'fail',
      detail: 'The database is not answering',
      metrics: [],
      link: '#/database',
    });
  }
  for (const s of SERVICES) if (s[0] !== 'webhooks') edges.push({ from: s[0], to: pooler ? 'pooler' : 'database' });
  if (pooler) edges.push({ from: 'pooler', to: 'database' });

  const replicas =
    (await safely(
      async () =>
        (
          await db.query<{
            name: string;
            region: string | null;
            status: string;
            lag_seconds: number | null;
            checked_at: Date | null;
            serve_reads: boolean;
          }>(`SELECT name, region, status, lag_seconds, checked_at, serve_reads FROM bauta.read_replicas ORDER BY name`)
        ).rows,
    )) ?? [];
  for (const r of replicas) {
    add({
      id: `replica:${r.name}`,
      label: `Read replica ${r.name}`,
      layer: 2,
      status:
        r.status === 'healthy' ? 'ok' : r.status === 'lagging' ? 'warn' : r.status === 'unknown' ? 'unknown' : 'fail',
      detail: `${r.status}${r.region ? ` · ${r.region}` : ''}${r.serve_reads ? '' : ' · not serving reads'}`,
      metrics: [{ label: 'Lag', value: r.lag_seconds, unit: 's' }],
      link: '#/database/~replicas',
    });
    edges.push({ from: 'database', to: `replica:${r.name}` });
  }

  if (cfg.sentinel.store === 'redis') {
    const errs =
      (await safely(
        async () =>
          (
            await db.query<{ n: number }>(
              `SELECT count(*)::int AS n FROM sentinel.nodes WHERE sync_error IS NOT NULL AND last_seen > now() - interval '2 minutes'`,
            )
          ).rows[0].n,
      )) ?? null;
    add({
      id: 'redis',
      label: 'Redis (shared counters)',
      layer: 2,
      status: errs === null ? 'unknown' : errs ? 'warn' : 'ok',
      detail: errs ? `${errs} server(s) report a sync error` : 'Servers share rate limits and blocks through Redis',
      metrics: [],
      link: '#/security',
    });
  }

  const diskFree = metric('disk_free_percent', 'min', (l) => l.dir === 'storage');
  add({
    id: 'objects',
    label: cfg.storage.backend === 's3' ? 'Object store (S3)' : 'Object store (local disk)',
    layer: 2,
    status:
      cfg.storage.backend === 's3'
        ? 'unknown'
        : diskFree === null
          ? 'unknown'
          : diskFree < 3
            ? 'fail'
            : diskFree < 10
              ? 'warn'
              : 'ok',
    detail:
      cfg.storage.backend === 's3'
        ? 'Files are kept in an S3-compatible bucket; BautaBase does not measure its free space'
        : diskFree === null
          ? 'No disk sample in the last 5 minutes'
          : `${Math.round(diskFree)}% of the disk is free`,
    metrics: [
      { label: 'Stored', value: metric('storage_bytes', 'max'), unit: 'bytes' },
      { label: 'Objects', value: metric('storage_objects', 'max') },
      ...(cfg.storage.backend === 's3' ? [] : [{ label: 'Disk free', value: diskFree, unit: 'percent' as const }]),
    ],
    link: '#/storage',
  });
  edges.push({ from: 'storage', to: 'objects' });

  // ---------------------------------------------------------------- recovery
  const b = probes.backups();
  const ageH = b.lastSuccessAt ? (Date.now() - b.lastSuccessAt) / 3600_000 : null;
  add({
    id: 'backups',
    label: 'Backups',
    layer: 3,
    status: !b.enabled
      ? 'warn'
      : b.lastVerifyStatus === 'failed'
        ? 'fail'
        : ageH === null
          ? 'warn'
          : ageH > 48
            ? 'fail'
            : ageH > 26
              ? 'warn'
              : 'ok',
    detail: !b.enabled
      ? 'Scheduled backups are off'
      : ageH === null
        ? 'No successful backup yet'
        : `Last backup ${ageH < 1 ? 'under an hour' : `${Math.round(ageH)} hours`} ago` +
          (b.lastVerifyStatus === 'passed'
            ? ', restore tested'
            : b.lastVerifyStatus
              ? `, restore test ${b.lastVerifyStatus}`
              : ', restore not tested'),
    metrics: [{ label: 'Hours since last', value: ageH === null ? null : Math.round(ageH * 10) / 10 }],
    link: '#/backups',
  });
  edges.push({ from: 'database', to: 'backups' });
  if (cfg.backups.s3) {
    add({
      id: 'offsite',
      label: 'Off-site copy (S3)',
      layer: 3,
      status: b.lastSuccessAt ? 'unknown' : 'warn',
      detail: 'Each completed backup is copied to an S3-compatible bucket',
      metrics: [],
      link: '#/backups',
    });
    edges.push({ from: 'backups', to: 'offsite' });
  }
  const p = probes.pitr();
  if (p.enabled) {
    const walAge = p.lastWalAt ? (Date.now() - p.lastWalAt) / 1000 : null;
    add({
      id: 'pitr',
      label: 'Point-in-time recovery',
      layer: 3,
      status: !p.slotActive ? 'fail' : walAge === null ? 'unknown' : walAge > 900 ? 'warn' : 'ok',
      detail: !p.slotActive
        ? 'WAL streaming is not running'
        : walAge === null
          ? 'No WAL received yet'
          : `Last WAL received ${Math.round(walAge)} s ago`,
      metrics: [{ label: 'Seconds since WAL', value: walAge === null ? null : Math.round(walAge), unit: 's' }],
      link: '#/backups',
    });
    edges.push({ from: 'database', to: 'pitr' });
  }

  // ---------------------------------------------------------------- security
  const f = probes.findings();
  const crit = f.filter((x) => x.level === 'critical').length;
  const high = f.filter((x) => x.level === 'high').length;
  const blocks =
    (await safely(
      async () =>
        (await db.query<{ n: number }>(`SELECT count(*)::int AS n FROM sentinel.blocks WHERE expires_at > now()`))
          .rows[0].n,
    )) ?? null;
  const sentinelOff = probes.sentinelActive ? !probes.sentinelActive() : false;
  if (sees.sentinel)
    add({
      id: 'sentinel',
      label: 'Sentinel',
      layer: 'security',
      status: sentinelOff ? 'off' : crit ? 'fail' : high ? 'warn' : 'ok',
      detail: sentinelOff
        ? 'Off: needs a licence'
        : crit
          ? `${crit} critical findings`
          : high
            ? `${high} high findings`
            : 'No critical or high findings',
      metrics: [
        { label: 'Findings', value: f.length },
        { label: 'Blocked IPs', value: blocks },
      ],
      link: sentinelOff ? '#/licence' : '#/security',
    });
  const o = sees.opalava ? ((await safely(() => probes.opalava())) ?? null) : null;
  if (sees.opalava)
    add({
      id: 'opalava',
      label: 'OPALAVA',
      layer: 'security',
      status: o === null ? 'unknown' : !o.connected ? 'off' : o.status === 'active' ? 'ok' : 'warn',
      detail:
        o === null ? 'Status unavailable' : !o.connected ? 'Not connected' : `Connected · ${o.status ?? 'unknown'}`,
      metrics: [],
      link: '#/opalava',
    });

  // ---------------------------------------------------------------- servers
  const servers =
    (await safely(
      async () =>
        (
          await db.query<{ id: string; hostname: string; version: string; age: number; replaced: boolean }>(
            `SELECT id, hostname, version, extract(epoch FROM now() - last_seen)::float AS age,
                    (last_seen < now() - interval '2 minutes' AND ${REPLACED_SQL}) AS replaced
               FROM sentinel.nodes n
              WHERE last_seen > now() - interval '1 hour' ORDER BY hostname, id LIMIT 50`,
          )
        ).rows,
    )) ?? [];
  for (const s of servers) {
    const cpu = latest.find((m) => m.node === s.id && m.name === 'process_cpu_percent');
    const rss = latest.find((m) => m.node === s.id && m.name === 'process_memory_rss_bytes');
    add({
      id: `server:${s.id}`,
      label: s.hostname,
      layer: 'servers',
      status: s.replaced ? 'off' : s.age > 120 ? 'fail' : 'ok',
      detail: s.replaced
        ? `Replaced by a newer server ${Math.round(s.age / 60)} min ago (a deploy or restart)`
        : s.age > 120
          ? `Stopped reporting ${Math.round(s.age / 60)} min ago`
          : `BautaBase ${s.version}`,
      metrics: [
        { label: 'CPU (BautaBase)', value: cpu ? Number(cpu.value) : null, unit: 'percent' },
        { label: 'Memory (BautaBase)', value: rss ? Number(rss.value) : null, unit: 'bytes' },
      ],
      link: '#/observability/~infrastructure',
    });
  }

  // ---------------------------------------------------------------- jobs, external services, clients (M4.5)
  // Each part is shown only where it exists here; a table or extension that is missing leaves it out.
  const one = async <T extends Record<string, unknown>>(sql: string, vals: unknown[] = []) =>
    (await safely(async () => (await db.query<T>(sql, vals)).rows[0])) ?? null;

  const hasPgmq = await one<{ ok: boolean }>(`SELECT to_regnamespace('pgmq') IS NOT NULL AS ok`);
  if (hasPgmq?.ok) {
    const q = await one<{ queues: number; depth: string | null; oldest: number | null }>(
      `SELECT count(*)::int AS queues, sum(queue_length) AS depth, max(oldest_msg_age_sec)::int AS oldest
         FROM pgmq.metrics_all()`,
    );
    if (q && q.queues > 0) {
      const oldest = q.oldest ?? 0;
      add({
        id: 'queues',
        label: 'Queues',
        layer: 'jobs',
        status: oldest > 3600 ? 'warn' : 'ok',
        detail:
          oldest > 3600
            ? `A message has waited ${Math.round(oldest / 60)} min`
            : `${q.queues} queue${q.queues === 1 ? '' : 's'}`,
        metrics: [
          { label: 'Queues', value: q.queues },
          { label: 'Messages waiting', value: Number(q.depth ?? 0) },
          { label: 'Oldest message', value: q.oldest, unit: 's' },
        ],
        link: '#/database/~queues',
      });
    }
  }

  const cron = await one<{ jobs: number; failing: number; last: Date | null }>(
    `SELECT count(*) FILTER (WHERE enabled)::int AS jobs,
            count(*) FILTER (WHERE enabled AND last_status = 'failed')::int AS failing, max(last_run_at) AS last
       FROM bauta.cron_jobs`,
  );
  const sched = await one<{ jobs: number; failing: number }>(
    `SELECT count(*) FILTER (WHERE enabled)::int AS jobs,
            count(*) FILTER (WHERE enabled AND last_status >= 500)::int AS failing
       FROM bauta.function_schedules`,
  );
  if ((cron?.jobs ?? 0) + (sched?.jobs ?? 0) > 0) {
    const failing = (cron?.failing ?? 0) + (sched?.failing ?? 0);
    add({
      id: 'schedules',
      label: 'Scheduled jobs',
      layer: 'jobs',
      status: failing ? 'warn' : 'ok',
      detail: failing ? `${failing} failed on their last run` : 'Every job succeeded on its last run',
      metrics: [
        { label: 'Cron jobs', value: cron?.jobs ?? 0 },
        { label: 'Function schedules', value: sched?.jobs ?? 0 },
        { label: 'Failing', value: failing },
      ],
      link: cron?.jobs ? '#/database/~cron' : '#/functions',
    });
  }

  const wf = await one<{ workflows: number; runs: number; failed: number }>(
    `SELECT (SELECT count(*) FROM bauta.workflows WHERE enabled)::int AS workflows,
            count(r.id)::int AS runs, count(r.id) FILTER (WHERE r.status = 'failed')::int AS failed
       FROM bauta.workflow_runs r WHERE r.created_at > now() - interval '24 hours'`,
  );
  if (wf && wf.workflows > 0)
    add({
      id: 'workflows',
      label: 'Workflows',
      layer: 'jobs',
      status: wf.failed ? 'warn' : wf.runs ? 'ok' : 'idle',
      detail: wf.runs ? `${wf.runs} runs, ${wf.failed} failed (24 h)` : 'No runs in 24 hours',
      metrics: [
        { label: 'Workflows', value: wf.workflows },
        { label: 'Runs (24 h)', value: wf.runs },
        { label: 'Failed (24 h)', value: wf.failed },
      ],
      link: '#/workflows',
    });

  // External services: only the host is shown, never a credential or a full URL.
  const smtp = cfg.auth.mailTransport.startsWith('smtp')
    ? (() => {
        try {
          return new URL(cfg.auth.mailTransport).hostname;
        } catch {
          return null;
        }
      })()
    : null;
  add({
    id: 'smtp',
    label: 'Email (SMTP)',
    layer: 'external',
    status: smtp ? 'unknown' : 'off',
    detail: smtp ? `Sends through ${smtp}; delivery is not probed` : `Not configured (${cfg.auth.mailTransport})`,
    metrics: [],
    link: '#/auth/~settings?s=auth.email',
  });
  const providers = Object.keys(cfg.auth.oauth);
  if (providers.length)
    add({
      id: 'oauth-providers',
      label: 'Sign-in providers',
      layer: 'external',
      status: 'unknown',
      detail: providers.join(', '),
      metrics: [{ label: 'Providers', value: providers.length }],
      link: '#/auth/~settings?s=auth.thirdparty',
    });
  const fdw = await one<{ servers: number }>(`SELECT count(*)::int AS servers FROM pg_foreign_server`);
  if (fdw && fdw.servers > 0)
    add({
      id: 'wrappers',
      label: 'Foreign data wrappers',
      layer: 'external',
      status: 'unknown',
      detail: `${fdw.servers} foreign server${fdw.servers === 1 ? '' : 's'}; reached only when queried`,
      metrics: [{ label: 'Servers', value: fdw.servers }],
      link: '#/integrations/wrappers',
    });
  const pipes = await one<{ total: number; failed: number; retrying: number; paused: number }>(
    `SELECT count(*)::int AS total, count(*) FILTER (WHERE status = 'failed')::int AS failed,
            count(*) FILTER (WHERE status = 'retrying')::int AS retrying,
            count(*) FILTER (WHERE status = 'paused' OR NOT enabled)::int AS paused
       FROM bauta.pipelines`,
  );
  if (pipes && pipes.total > 0)
    add({
      id: 'pipelines',
      label: 'Pipelines',
      layer: 'external',
      status: pipes.failed ? 'fail' : pipes.retrying ? 'warn' : pipes.paused === pipes.total ? 'off' : 'ok',
      detail: pipes.failed
        ? `${pipes.failed} failed`
        : pipes.retrying
          ? `${pipes.retrying} retrying`
          : `${pipes.total - pipes.paused} streaming`,
      metrics: [
        { label: 'Pipelines', value: pipes.total },
        { label: 'Failed', value: pipes.failed },
        { label: 'Paused', value: pipes.paused },
      ],
      link: '#/integrations/pipelines',
    });
  const gh = await one<{ repo: string; last: string | null; at: Date | null }>(
    `SELECT c.repo, r.status AS last, r.started_at AS at FROM bauta.github_connection c
       LEFT JOIN LATERAL (SELECT status, started_at FROM bauta.github_runs ORDER BY started_at DESC LIMIT 1) r ON true`,
  );
  if (gh)
    add({
      id: 'github',
      label: 'GitHub',
      layer: 'external',
      status: gh.last === 'failure' ? 'warn' : 'ok',
      detail: `${gh.repo}${gh.last ? ` · last run ${gh.last}` : ''}`,
      metrics: [],
      link: '#/integrations/github',
    });
  const stripe = await one<{ events: string; last: Date | null }>(
    `SELECT events_received AS events, last_event_at AS last FROM bauta.stripe_sync`,
  );
  if (stripe)
    add({
      id: 'stripe',
      label: 'Stripe sync',
      layer: 'external',
      status: stripe.last ? 'ok' : 'idle',
      detail: stripe.last ? `Last event ${new Date(stripe.last).toISOString()}` : 'No events yet',
      metrics: [{ label: 'Events received', value: Number(stripe.events) }],
      link: '#/integrations/stripe-sync',
    });

  // Client applications: registered OAuth apps and access tokens used in the last 24 hours.
  const apps = await one<{ apps: number; active: number }>(
    `SELECT count(*)::int AS apps,
            (SELECT count(DISTINCT client_id) FROM auth.oauth_authorizations
              WHERE created_at > now() - interval '24 hours')::int AS active
       FROM auth.oauth_clients`,
  );
  if (apps && apps.apps > 0)
    add({
      id: 'oauth-apps',
      label: 'OAuth applications',
      layer: 'clients',
      status: apps.active ? 'ok' : 'idle',
      detail: `${apps.active} of ${apps.apps} signed users in during the last 24 hours`,
      metrics: [
        { label: 'Applications', value: apps.apps },
        { label: 'Active (24 h)', value: apps.active },
      ],
      link: '#/auth/~oauth-apps',
    });
  const tokens = await one<{ tokens: number; used: number }>(
    `SELECT count(*) FILTER (WHERE revoked_at IS NULL AND expires_at > now())::int AS tokens,
            count(*) FILTER (WHERE last_used_at > now() - interval '24 hours')::int AS used
       FROM bauta.access_tokens`,
  );
  if (tokens && tokens.tokens > 0)
    add({
      id: 'access-tokens',
      label: 'Access tokens',
      layer: 'clients',
      status: tokens.used ? 'ok' : 'idle',
      detail: `${tokens.used} of ${tokens.tokens} used in the last 24 hours`,
      metrics: [
        { label: 'Valid tokens', value: tokens.tokens },
        { label: 'Used (24 h)', value: tokens.used },
      ],
      link: '#/settings',
    });
  for (const n of nodes.filter((x) => x.layer === 'clients')) edges.push({ from: n.id, to: 'gateway' });

  const counted = nodes;
  return {
    window_minutes: WINDOW_MINUTES,
    generated_at: new Date().toISOString(),
    status: worst(counted.map((n) => n.status)),
    summary: {
      ok: counted.filter((n) => n.status === 'ok').length,
      warn: counted.filter((n) => n.status === 'warn').length,
      fail: counted.filter((n) => n.status === 'fail').length,
    },
    nodes,
    edges,
  };
}

// ==================================================================== capacity forecasts

export interface Point {
  /** Milliseconds since the epoch. */
  t: number;
  v: number;
}

/**
 * A least-squares line through the points, and when it reaches the limit.
 * Needs at least 24 hours between the first and last point and 12 points; otherwise it says why not.
 */
export function forecast(points: Point[], limit: number | null, now = Date.now()) {
  const pts = points.filter((p) => Number.isFinite(p.v) && Number.isFinite(p.t));
  const current = pts.length ? pts[pts.length - 1].v : null;
  const spanH = pts.length > 1 ? (pts[pts.length - 1].t - pts[0].t) / 3600_000 : 0;
  if (pts.length < 12 || spanH < 24)
    return {
      current,
      per_day: null,
      days_left: null,
      projected_30d: null,
      history_hours: Math.round(spanH),
      reason: 'Needs at least 24 hours of history',
    };
  const x = pts.map((p) => p.t / 86400_000);
  const n = pts.length;
  const mx = x.reduce((a, b) => a + b, 0) / n;
  const my = pts.reduce((a, p) => a + p.v, 0) / n;
  let sxy = 0;
  let sxx = 0;
  for (let i = 0; i < n; i++) {
    sxy += (x[i] - mx) * (pts[i].v - my);
    sxx += (x[i] - mx) ** 2;
  }
  const slope = sxx ? sxy / sxx : 0;
  const at = (day: number) => my + slope * (day - mx);
  const today = now / 86400_000;
  const projected = at(today + 30);
  let days: number | null = null;
  let reason: string | null = null;
  if (limit !== null) {
    const fromLine = at(today);
    const rising = limit > fromLine;
    if (slope === 0 || (rising && slope < 0) || (!rising && slope > 0)) reason = 'Not moving toward the limit';
    else days = Math.max(0, (limit - fromLine) / slope);
  }
  return {
    current,
    per_day: slope,
    days_left: days === null ? null : Math.round(days * 10) / 10,
    projected_30d: projected,
    history_hours: Math.round(spanH),
    reason,
  };
}

export const forecastStatus = (daysLeft: number | null, hasLine: boolean): Status =>
  !hasLine ? 'unknown' : daysLeft === null ? 'ok' : daysLeft < 7 ? 'fail' : daysLeft < 30 ? 'warn' : 'ok';

export async function capacity(db: Database, cfg: Config) {
  const days = Math.max(1, Math.min(14, cfg.observability.metricsRetentionDays));
  const rows = (
    await db.query<{ node: string; name: string; labels: Record<string, string>; h: Date; avg: number; max: number }>(
      `SELECT node, name, labels, date_trunc('hour', at) AS h, avg(value)::float AS avg, max(value)::float AS max
         FROM bauta.metric_points
        WHERE at > now() - make_interval(days => $1)
          AND name = ANY($2)
        GROUP BY 1, 2, 3, 4 ORDER BY 4`,
      [
        days,
        [
          'disk_free_bytes',
          'disk_free_percent',
          'db_size_bytes',
          'db_connections_total',
          'db_connections_max',
          'storage_bytes',
          'auth_users',
          'realtime_connections',
        ],
      ],
    )
  ).rows;
  const hostnames = new Map(
    (
      (await safely(
        async () => (await db.query<{ id: string; hostname: string }>(`SELECT id, hostname FROM sentinel.nodes`)).rows,
      )) ?? []
    ).map((r) => [r.id, r.hostname]),
  );
  const pick = (name: string, filter: (r: (typeof rows)[number]) => boolean = () => true, use: 'avg' | 'max' = 'avg') =>
    rows.filter((r) => r.name === name && filter(r)).map((r) => ({ t: new Date(r.h).getTime(), v: r[use] }));

  const items: (ReturnType<typeof forecast> & {
    id: string;
    title: string;
    unit: 'bytes' | 'count';
    limit: number | null;
    limit_label: string | null;
    status: Status;
    series: Point[];
  })[] = [];
  const push = (
    id: string,
    title: string,
    unit: 'bytes' | 'count',
    series: Point[],
    limit: number | null,
    limitLabel: string | null,
  ) => {
    const f = forecast(series, limit);
    items.push({
      id,
      title,
      unit,
      limit,
      limit_label: limitLabel,
      ...f,
      status: forecastStatus(f.days_left, f.per_day !== null),
      series,
    });
  };

  // Disk: free bytes per server and folder, falling toward zero.
  const disks = new Map<string, { node: string; dir: string }>();
  for (const r of rows)
    if (r.name === 'disk_free_bytes') disks.set(`${r.node}|${r.labels?.dir}`, { node: r.node, dir: r.labels?.dir });
  for (const { node, dir } of disks.values())
    push(
      `disk:${node}:${dir}`,
      `Free disk (${dir}) on ${hostnames.get(node) ?? node}`,
      'bytes',
      pick('disk_free_bytes', (r) => r.node === node && r.labels?.dir === dir),
      0,
      'Disk full',
    );

  const maxConns = pick('db_connections_max');
  const maxC = maxConns.length ? maxConns[maxConns.length - 1].v : null;
  push(
    'db_connections',
    'Database connections (hourly peak)',
    'count',
    pick('db_connections_total', undefined, 'max'),
    maxC,
    maxC === null ? null : `max_connections (${maxC})`,
  );
  push('db_size', 'Database size', 'bytes', pick('db_size_bytes'), null, null);
  push('storage', 'Stored files', 'bytes', pick('storage_bytes'), null, null);
  push('users', 'Users', 'count', pick('auth_users'), null, null);
  const rtMax = cfg.realtime.maxConnections || null;
  push(
    'realtime',
    'Realtime connections (hourly peak, busiest server)',
    'count',
    maxByHour(pick('realtime_connections', undefined, 'max')),
    rtMax,
    rtMax === null ? null : `REALTIME_MAX_CONNECTIONS (${rtMax}) per server`,
  );

  return {
    method:
      `A straight line fitted by least squares through hourly averages of the last ${days} days ` +
      '(hourly peaks for connections). It needs at least 24 hours of history. A forecast is a trend, ' +
      'not a promise: a launch, an import or a clean-up changes it.',
    days,
    items,
  };
}

/** Points sharing an hour (one per server): the highest. */
function maxByHour(points: Point[]): Point[] {
  const m = new Map<number, number>();
  for (const p of points) m.set(p.t, Math.max(m.get(p.t) ?? -Infinity, p.v));
  return [...m.entries()].sort((a, b) => a[0] - b[0]).map(([t, v]) => ({ t, v }));
}
