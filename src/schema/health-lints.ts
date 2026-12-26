import type { Config } from '../config.js';
import type { Finding } from './advisor.js';
import type { Rule } from './lints.js';

/**
 * Advisor checks added in gap batch 9: password rules, GraphQL visibility for signed-in users,
 * PostgreSQL patch releases, secret keys seen in browsers, and built-in health rules over the
 * metrics BautaBase already records (per-service error rates, realtime authorization, change volume
 * and connections). Health rules need no alert to be set up; alerts remain for paging someone.
 */

type Add = (f: Omit<Finding, 'key'> & { key?: string }) => void;
type Query = <T = Record<string, unknown>>(sql: string, values?: unknown[]) => Promise<T[]>;
type Check = (name: string, fn: () => Promise<void>) => Promise<void>;

/**
 * The newest patch release of each supported major version when this release of BautaBase was made.
 * Patch releases carry security fixes; a server older than these has known, fixed problems.
 */
export const LATEST_PATCH: Record<number, string> = { 14: '14.25', 15: '15.20', 16: '16.16', 17: '17.12', 18: '18.7' };
/** Majors no longer maintained by the PostgreSQL project: below this, no more fixes come. */
export const OLDEST_SUPPORTED_MAJOR = 15;

/** Per-service error rate: share of 5xx answers, checked in three 5-minute windows. */
const ERROR_RATE = 0.05;
const MIN_REQUESTS = 20;
/** Checks of what is happening right now: the advisor re-runs them every minute (Advisor.runLive). */
export const LIVE_CHECKS = new Set(['service error rates', 'realtime health', 'database usable', 'alerts firing']);
/**
 * The database did not answer: no finding can be stored while it is down, so the advisor keeps the
 * outage in memory (Issues shows it from there) and records it as a resolved finding when it is back.
 */
export const DB_UNREACHABLE = 'database_unreachable';
export const LIVE_KINDS = [
  'database_not_usable',
  'alerts_firing',
  'api_error_rate_high',
  'auth_error_rate_high',
  'storage_error_rate_high',
  'functions_error_rate_high',
  'realtime_authz_slow',
  'realtime_changes_spike',
  'realtime_clients_near_limit',
];

const SERVICES: [string, string, string][] = [
  ['api', 'Data API', 'api_error_rate_high'],
  ['auth', 'Auth', 'auth_error_rate_high'],
  ['storage', 'Storage', 'storage_error_rate_high'],
  ['functions', 'Edge Functions', 'functions_error_rate_high'],
];

const rule = (
  kind: string,
  type: Rule['type'],
  category: Rule['category'],
  level: Rule['level'],
  title: string,
  description: string,
): Rule => ({ kind, type, category, level, title, description });

export const BATCH9_RULES: Rule[] = [
  rule(
    DB_UNREACHABLE,
    'health',
    'configuration',
    'error',
    'Database process is down',
    'BautaBase could not reach PostgreSQL: every API, sign-in and storage request that needs the database fails. Checked every minute; while it lasts, Issues shows it, and the outage is kept as a resolved finding when the database is back. Look at the database server’s own logs and whether it is running.',
  ),
  rule(
    'database_not_usable',
    'health',
    'configuration',
    'error',
    'Database not usable',
    'PostgreSQL answers but cannot take writes (a read-only standby, or default_transaction_read_only on), or transaction IDs are close to wraparound, after which PostgreSQL stops accepting writes to protect the data. Checked every minute.',
  ),
  rule(
    'alerts_firing',
    'health',
    'performance',
    'warn',
    'Infrastructure alerts firing',
    'An alert rule under Observability → Alerts is firing (disk, memory, CPU, replication lag, error rate or another measure crossed its threshold). Turning this rule off also keeps firing alerts out of Issues; alerts still notify their channels. Checked every minute.',
  ),
  rule(
    'pitr_disabled',
    'security',
    'configuration',
    'info',
    'Point-in-time recovery is off',
    'Scheduled backups can lose the changes made since the last one. Point-in-time recovery streams every change, so the database can be restored to any second. Turn it on in Backups → Point-in-time recovery (PITR_ENABLED; the database role needs REPLICATION), or at your managed PostgreSQL provider.',
  ),
  rule(
    'db_connection_budget',
    'performance',
    'configuration',
    'warn',
    'Connection pools can exceed max_connections',
    'Each BautaBase server opens up to DB_POOL_MAX database connections, and the built-in pooler up to its pool size per role and database. When they add up to more than max_connections allows, new connections fail at busy times. Lower DB_POOL_MAX, raise max_connections, or send apps through the pooler.',
  ),
  rule(
    'auth_password_min_length',
    'security',
    'configuration',
    'warn',
    'Minimum password length below 8',
    'Short passwords are guessed quickly. Authentication → Settings → Attack protection → Minimum password length: 8 or more.',
  ),
  rule(
    'auth_password_policy_missing',
    'security',
    'configuration',
    'info',
    'Password policy missing',
    'Passwords need no particular characters, so "aaaaaaaa" is accepted. Require letters and digits, or more, under Authentication → Settings → Attack protection → Password requirements.',
  ),
  rule(
    'graphql_authenticated_table_exposed',
    'security',
    'security',
    'info',
    'Table visible in GraphQL to signed-in users',
    'With GraphQL introspection on, every signed-in user sees the table’s name and columns in the schema, even if row level security hides its rows.',
  ),
  rule(
    'secret_key_exposed',
    'security',
    'security',
    'error',
    'Secret key sent from a browser',
    'A web page on another site sent a secret API key. BautaBase refused it, but the key is in that page’s code and anyone can copy it: replace it with a new secret key and revoke it.',
  ),
  rule(
    'postgres_patch_available',
    'security',
    'configuration',
    'warn',
    'PostgreSQL has security patches available',
    'The server runs an older patch release of its major version. Patch releases fix security issues and bugs, and need no data migration.',
  ),
  rule(
    'postgres_major_unsupported',
    'security',
    'configuration',
    'error',
    'PostgreSQL version no longer supported',
    'The PostgreSQL project no longer fixes security issues in this major version. Upgrade to a supported major version.',
  ),
  ...SERVICES.map(([, label, kind]) =>
    rule(
      kind,
      'health',
      'performance',
      'warn',
      `${label} error rate is persistently high`,
      `At least ${ERROR_RATE * 100}% of ${label} requests failed with a server error in each of the last three 5-minute windows. Open Logs filtered on the service and status 5xx to see why.`,
    ),
  ),
  rule(
    'realtime_authz_slow',
    'health',
    'performance',
    'warn',
    'Realtime authorization checks are slow',
    'Joining private channels waits on the policies of realtime.messages. Slow policies delay every join: index the columns they use, and wrap auth functions in subqueries.',
  ),
  rule(
    'realtime_changes_spike',
    'health',
    'performance',
    'info',
    'Realtime Postgres Changes volume increased sharply',
    'Many more database changes than usual are being sent to subscribers. Each one is checked against the subscriber’s policies, which loads the database.',
  ),
  rule(
    'realtime_clients_near_limit',
    'health',
    'configuration',
    'warn',
    'Realtime concurrent clients are close to the limit',
    'New realtime connections will soon be refused. Raise REALTIME_MAX_CONNECTIONS, or add servers.',
  ),
];

/** `16.4 (Ubuntu...)` -> [16, 4]. */
export function parseVersion(v: string): [number, number] | undefined {
  const m = /^(\d+)(?:\.(\d+))?/.exec(v.trim());
  return m ? [Number(m[1]), Number(m[2] ?? 0)] : undefined;
}

/** What the patch rule says about a server version, or nothing. */
export function patchFinding(version: string): Pick<Finding, 'kind' | 'level' | 'title' | 'detail'> | undefined {
  const v = parseVersion(version);
  if (!v) return undefined;
  const [major, minor] = v;
  if (major < OLDEST_SUPPORTED_MAJOR)
    return {
      kind: 'postgres_major_unsupported',
      level: 'error',
      title: `PostgreSQL ${major} no longer receives security fixes`,
      detail: `The server runs ${major}.${minor}. Upgrade to PostgreSQL ${OLDEST_SUPPORTED_MAJOR} or later (dump and restore, or pg_upgrade).`,
    };
  const latest = LATEST_PATCH[major];
  if (!latest) return undefined;
  const latestMinor = Number(latest.split('.')[1]);
  if (minor >= latestMinor) return undefined;
  return {
    kind: 'postgres_patch_available',
    level: 'warn',
    title: `PostgreSQL ${major}.${minor} is behind the ${latest} patch release`,
    detail: `${latestMinor - minor} patch release${latestMinor - minor === 1 ? '' : 's'} with security and bug fixes. Install ${latest} or later from your PostgreSQL packages and restart the server; no data migration is needed.`,
  };
}

export async function batch9Lints(q: Query, add: Add, check: Check, cfg?: Config) {
  if (cfg)
    await check('connection budget', async () => {
      // Supabase's "absolute connection management" advice: fixed pool sizes don't follow the
      // database's size, so add up what every server may open and compare it with max_connections.
      const [d] = await q<{ max: number; reserved: number; servers: number }>(
        `SELECT current_setting('max_connections')::int AS max,
                current_setting('superuser_reserved_connections')::int AS reserved,
                greatest(1, (SELECT count(*) FROM sentinel.nodes WHERE last_seen > now() - interval '2 minutes'))::int AS servers`,
      );
      if (!d) return;
      const pooler = cfg.pooler.port !== undefined || cfg.pooler.sessionPort !== undefined ? cfg.pooler.poolSize : 0;
      // Per server: the API pool, Auth's own pool if it has one, a few listeners (realtime,
      // notifications), and one pooler pool at least.
      const authPool = cfg.authDbPoolMax ?? 0;
      const perServer = cfg.dbPoolMax + authPool + 3 + pooler;
      const budget = perServer * d.servers;
      const usable = d.max - d.reserved;
      if (budget > usable * 0.9)
        add({
          kind: 'db_connection_budget',
          object: 'connections',
          category: 'configuration',
          level: budget > usable ? 'warn' : 'info',
          title: `${d.servers} server${d.servers === 1 ? '' : 's'} may open ${budget} database connections; ${usable} are available`,
          detail: `Each server: DB_POOL_MAX ${cfg.dbPoolMax}${authPool ? `, AUTH_DB_POOL_MAX ${authPool}` : ''}${pooler ? `, pooler pool size ${pooler} per role and database` : ''} and 3 listeners. max_connections is ${d.max}, ${d.reserved} reserved for superusers. Lower DB_POOL_MAX (Project settings → Database), raise max_connections, or send apps through the pooler.`,
        });
    });
  if (cfg && !cfg.backups.pitr.enabled)
    add({
      kind: 'pitr_disabled',
      object: 'backups',
      category: 'configuration',
      level: 'info',
      title: 'Point-in-time recovery is off',
      detail: cfg.backups.enabled
        ? 'Scheduled backups are on, but a restore loses what changed since the last one. Backups → Point-in-time recovery (PITR_ENABLED=true; the database role needs REPLICATION), or turn on PITR at your managed PostgreSQL provider.'
        : 'Scheduled backups and point-in-time recovery are both off. Backups → turn on scheduled backups and point-in-time recovery (PITR_ENABLED=true), or use your managed PostgreSQL provider’s.',
    });
  if (cfg) {
    const p = cfg.auth.password;
    if (p.minLength < 8)
      add({
        kind: 'auth_password_min_length',
        object: 'auth',
        category: 'configuration',
        level: 'warn',
        title: `Passwords may be as short as ${p.minLength} characters`,
        detail:
          'Authentication → Settings → Attack protection → Minimum password length: 8 or more (AUTH_PASSWORD_MIN_LENGTH).',
      });
    if (p.required === 'none')
      add({
        kind: 'auth_password_policy_missing',
        object: 'auth',
        category: 'configuration',
        level: 'info',
        title: 'Passwords need no particular characters',
        detail:
          'Authentication → Settings → Attack protection → Password requirements: letters and digits or more (AUTH_PASSWORD_REQUIRED_CHARACTERS).',
      });
  }

  if (cfg?.graphql.enabled && cfg.graphql.introspection)
    await check('GraphQL exposure to signed-in users', async () => {
      for (const x of await q<{ tbl: string }>(
        `SELECT format('%I.%I', n.nspname, c.relname) AS tbl
           FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
          WHERE c.relkind IN ('r', 'p', 'v', 'm') AND n.nspname = ANY($1)
            AND has_table_privilege('authenticated', c.oid, 'SELECT')`,
        [cfg.apiSchemas],
      ))
        add({
          kind: 'graphql_authenticated_table_exposed',
          object: x.tbl,
          category: 'security',
          level: 'info',
          title: `${x.tbl} is listed in the GraphQL schema for signed-in users`,
          detail:
            'Revoke SELECT from authenticated if users should not know it exists, or turn GraphQL introspection off.',
        });
    });

  await check('PostgreSQL version', async () => {
    const [s] = await q<{ v: string }>(`SELECT current_setting('server_version') AS v`);
    const f = s && patchFinding(s.v);
    if (f) add({ ...f, object: 'postgres', category: 'configuration' });
  });

  await check('leaked secret keys', async () => {
    for (const x of await q<{
      id: string;
      name: string;
      source: string;
      url: string | null;
      replaced: boolean;
      n: number;
      origins: string[] | null;
    }>(
      `SELECT k.id, k.name, k.leak_source AS source, k.leak_url AS url, (k.replaced_by IS NOT NULL) AS replaced,
              (SELECT count(*)::int FROM bauta.logs l WHERE l.event = 'security.secret_key_in_browser'
                  AND l.data->>'api_key' = k.id::text AND l.at > now() - interval '7 days') AS n,
              (SELECT (array_agg(DISTINCT l.data->>'origin'))[1:5] FROM bauta.logs l
                WHERE l.event = 'security.secret_key_in_browser' AND l.data->>'api_key' = k.id::text
                  AND l.at > now() - interval '7 days') AS origins
         FROM bauta.api_keys k
        WHERE k.kind = 'secret' AND k.revoked_at IS NULL
          AND (k.leaked_at IS NOT NULL OR EXISTS (
                SELECT 1 FROM bauta.logs l WHERE l.event = 'security.secret_key_in_browser'
                   AND l.data->>'api_key' = k.id::text AND l.at > now() - interval '7 days'))`,
    )) {
      const where =
        x.source === 'browser' || !x.source
          ? `It was sent from a browser${x.n ? ` ${x.n} time${x.n === 1 ? '' : 's'} this week` : ''}, from ${(x.origins ?? []).filter(Boolean).join(', ') || 'another site'}.`
          : `A secret scanner found it${x.url ? ` at ${x.url}` : ''}.`;
      add({
        kind: 'secret_key_exposed',
        object: x.id,
        category: 'security',
        level: 'error',
        title: `The secret key “${x.name}” has leaked`,
        detail: x.replaced
          ? `${where} A new key replaces it: revoke this one under API → Keys once your servers use the new one.`
          : `${where} Rotate it under API → Keys (a new key is made and this one revoked when you say), then use a publishable key in browsers.`,
      });
    }
  });

  await check('service error rates', async () => {
    const rows = await q<{ service: string; w: number; total: number; errors: number }>(
      `SELECT service, floor(extract(epoch FROM now() - minute) / 300)::int AS w,
              sum(count)::float8 AS total, sum(count) FILTER (WHERE status_class = 5)::float8 AS errors
         FROM bauta.request_stats
        WHERE minute > now() - interval '15 minutes' AND service = ANY($1)
        GROUP BY 1, 2`,
      [SERVICES.map((s) => s[0])],
    );
    for (const [service, label, kind] of SERVICES) {
      const windows = [0, 1, 2].map((w) => rows.find((r) => r.service === service && r.w === w));
      const high = windows.every((r) => r && r.total >= MIN_REQUESTS && (r.errors ?? 0) / r.total >= ERROR_RATE);
      if (!high) continue;
      const total = windows.reduce((a, r) => a + (r?.total ?? 0), 0);
      const errors = windows.reduce((a, r) => a + (r?.errors ?? 0), 0);
      add({
        kind,
        object: service,
        category: 'performance',
        level: 'warn',
        title: `${label}: ${Math.round((errors / total) * 100)}% of requests failed in the last 15 minutes`,
        detail: `${errors} of ${total} requests answered with a 5xx status, in every 5-minute window. Observability → Logs (#/observability/~logs?service=${service}&level=error) shows the errors.`,
      });
    }
  });

  await check('database usable', async () => {
    const [d] = await q<{ recovery: boolean; ro: boolean; xid_age: string }>(
      `SELECT pg_is_in_recovery() AS recovery, current_setting('default_transaction_read_only') = 'on' AS ro,
              (SELECT max(age(datfrozenxid)) FROM pg_database)::bigint AS xid_age`,
    );
    if (!d) return;
    const age = Number(d.xid_age);
    const share = Math.round((age / 2_147_483_648) * 100);
    if (d.recovery || d.ro)
      add({
        kind: 'database_not_usable',
        object: 'database',
        category: 'configuration',
        level: 'error',
        title: d.recovery
          ? 'The database is a read-only standby: writes fail'
          : 'The database is read-only (default_transaction_read_only is on): writes fail',
        detail: d.recovery
          ? 'DATABASE_URL points at a standby (pg_is_in_recovery() is true). Point it at the primary, or promote this server. Database logs: #/observability/~logs?service=postgres'
          : 'Turn default_transaction_read_only off (ALTER DATABASE … SET default_transaction_read_only = off, or in postgresql.conf), and check why it was set: some providers set it when the disk is full. Database logs: #/observability/~logs?service=postgres',
      });
    else if (age > 1_000_000_000)
      add({
        kind: 'database_not_usable',
        object: 'database',
        category: 'configuration',
        level: age > 1_600_000_000 ? 'error' : 'warn',
        title: `Transaction IDs are ${share}% of the way to wraparound`,
        detail:
          'PostgreSQL stops taking writes before wraparound. Vacuum the tables with the oldest relfrozenxid (VACUUM FREEZE), and check that autovacuum is not blocked by long transactions or stale replication slots (Database → Replication).',
      });
  });

  await check('alerts firing', async () => {
    for (const i of await q<{
      id: string;
      rule_name: string;
      severity: string;
      message: string | null;
      started_at: Date;
    }>(
      `SELECT id::text, rule_name, severity, message, started_at FROM bauta.alert_incidents
        WHERE resolved_at IS NULL ORDER BY started_at`,
    ))
      add({
        kind: 'alerts_firing',
        key: `alerts_firing:${i.id}`,
        object: i.rule_name,
        category: 'performance',
        level: i.severity === 'critical' ? 'error' : i.severity === 'warning' ? 'warn' : 'info',
        title: `Alert firing: ${i.rule_name}`,
        detail: `${i.message ?? 'The alert crossed its threshold'}, since ${new Date(i.started_at).toISOString()}. Alerts: #/observability/~alerts`,
      });
  });

  await check('realtime health', async () => {
    const metric = (name: string, interval: string, agg: 'avg' | 'max' | 'count') =>
      q<{ v: number | null; n: number }>(
        `SELECT ${agg === 'count' ? 'count(*)' : `${agg}(value)`}::float8 AS v, count(*)::int AS n
           FROM bauta.metric_points WHERE name = $1 AND at > now() - $2::interval`,
        [name, interval],
      ).then((r) => r[0]);
    const authz = await metric('realtime_authz_p95_ms', '15 minutes', 'avg');
    if (authz && authz.n >= 3 && (authz.v ?? 0) >= 500)
      add({
        kind: 'realtime_authz_slow',
        object: 'realtime',
        category: 'performance',
        level: 'warn',
        title: `Private channel joins wait ${Math.round(authz.v ?? 0)} ms for authorization (95th percentile)`,
        detail:
          'Realtime → Policies (#/realtime/policies): index the columns the realtime.messages policies use, and wrap auth functions in subqueries.',
      });

    const [recent] = await q<{ v: number | null; n: number }>(
      `SELECT avg(value)::float8 AS v, count(*)::int AS n FROM bauta.metric_points
        WHERE name = 'realtime_changes_per_min' AND at > now() - interval '5 minutes'`,
    );
    const [baseline] = await q<{ v: number | null; n: number }>(
      `SELECT avg(value)::float8 AS v, count(*)::int AS n FROM bauta.metric_points
        WHERE name = 'realtime_changes_per_min' AND at <= now() - interval '5 minutes' AND at > now() - interval '2 hours'`,
    );
    const now = recent?.v ?? 0;
    const usual = baseline?.v ?? 0;
    if (recent && recent.n >= 2 && baseline && baseline.n >= 10 && now >= 100 && now >= Math.max(usual, 1) * 5)
      add({
        kind: 'realtime_changes_spike',
        object: 'realtime',
        category: 'performance',
        level: 'info',
        title: `Realtime sends ${Math.round(now)} database changes a minute, ${Math.round(now / Math.max(usual, 1))}× the usual ${Math.round(usual)}`,
        detail:
          'Observability → Realtime shows the change volume. Narrow subscriptions with filters, or turn realtime off for tables that don’t need it.',
      });

    const clients = await metric('realtime_connections_percent', '5 minutes', 'max');
    if (clients && clients.n >= 1 && (clients.v ?? 0) >= 80)
      add({
        kind: 'realtime_clients_near_limit',
        object: 'realtime',
        category: 'configuration',
        level: 'warn',
        title: `Realtime connections reached ${Math.round(clients.v ?? 0)}% of the limit`,
        detail: 'Raise REALTIME_MAX_CONNECTIONS, or add servers, before new clients are refused.',
      });
  });
}
