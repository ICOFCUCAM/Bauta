import type { FastifyInstance } from 'fastify';
import os from 'node:os';
import { requireService, type Ctx } from '../context.js';
import { VERSION } from '../version.js';

/**
 * Connecting apps and getting started (design 09): what a developer needs to connect (the API
 * URL, the public key, database connection strings without the password), a first-run checklist
 * computed from the project's actual state, and the infrastructure at a glance.
 */
export function connectRoutes(app: FastifyInstance, ctx: Ctx) {
  const { db, cfg } = ctx;
  const one = async (sql: string) => (await db.query(sql)).rows[0];

  /** The API's public address, as the browser sees it (behind a proxy, from X-Forwarded-*). */
  const apiUrl = (req: { headers: Record<string, unknown>; protocol: string; hostname: string }) => {
    const proto = String(req.headers['x-forwarded-proto'] ?? req.protocol)
      .split(',')[0]
      .trim();
    const host = String(req.headers['x-forwarded-host'] ?? req.headers.host ?? req.hostname)
      .split(',')[0]
      .trim();
    return `${proto}://${host}`;
  };

  app.get('/admin/v1/connect', async (req) => {
    await requireService(ctx, req);
    const u = new URL(cfg.databaseUrl);
    const info = await one(
      `SELECT current_setting('ssl') = 'on' AS server_ssl, current_setting('server_version') AS version,
              current_database() AS database, current_setting('max_connections')::int AS max_connections`,
    );
    const sslMode = u.searchParams.get('sslmode');
    // The password is never sent: apps get their own role (or the owner's password from the operator).
    const conn = (host: string, port: string, extra = '') =>
      `postgresql://${decodeURIComponent(u.username) || 'postgres'}:[YOUR-PASSWORD]@${host}:${port}/${info.database}${extra}`;
    const dbHost = cfg.connect.databaseHost ?? u.hostname;
    const dbPort = cfg.connect.databasePort ?? (u.port || '5432');
    // An outside pooler (DATABASE_POOLER_URL) wins; otherwise the built-in one, when it listens.
    const builtin = !cfg.connect.poolerUrl && ctx.pooler?.enabled ? ctx.pooler.stats().ports : undefined;
    const poolerHost = cfg.pooler.publicHost ?? dbHost;
    const pooler = cfg.connect.poolerUrl
      ? new URL(cfg.connect.poolerUrl)
      : builtin?.transaction
        ? new URL(`postgresql://${poolerHost}:${builtin.transaction}`)
        : builtin?.session
          ? new URL(`postgresql://${poolerHost}:${builtin.session}`)
          : undefined;
    const poolerMode = builtin ? (builtin.transaction ? 'transaction' : 'session') : cfg.connect.poolerMode;
    const sessionPoolerUrl = builtin
      ? builtin.transaction && builtin.session
        ? `postgresql://${poolerHost}:${builtin.session}`
        : undefined
      : cfg.connect.sessionPoolerUrl;
    // The built-in pooler offers TLS only with its own certificate (POOLER_TLS_CERT); without one,
    // sslmode=require would make libpq refuse it. An external pooler goes by the database server.
    const poolerSsl = (builtin ? Boolean(cfg.pooler.tlsCert) : info.server_ssl) ? '?sslmode=require' : '';
    const publishable = ctx.apiKeys
      ? ((await ctx.apiKeys.list()).find((k) => k.kind === 'publishable' && !k.revoked_at && k.value)?.value ??
        undefined)
      : undefined;
    return {
      version: VERSION,
      api_url: cfg.connect.apiUrl ?? apiUrl(req as never),
      // The key apps use: a publishable key when there is one (it keeps working with legacy keys
      // off), else the legacy anon key while legacy keys are on.
      anon_key:
        publishable ??
        (cfg.apiKeys.legacyEnabled ? await ctx.jwt.anonKey : '<create a publishable key on the API page>'),
      key_kind: publishable ? 'publishable' : cfg.apiKeys.legacyEnabled ? 'legacy_anon' : 'none',
      schemas: cfg.apiSchemas,
      database: {
        host: dbHost,
        port: Number(dbPort),
        name: info.database,
        user: decodeURIComponent(u.username) || 'postgres',
        version: info.version,
        max_connections: info.max_connections,
        ssl: {
          server: info.server_ssl,
          // What BautaBase itself uses to connect.
          bauta_sslmode: sslMode,
        },
        direct: conn(dbHost, String(dbPort), info.server_ssl ? '?sslmode=require' : ''),
        pooler: pooler
          ? {
              url: conn(pooler.hostname, pooler.port || '6432', poolerSsl),
              mode: poolerMode,
              builtin: Boolean(builtin),
              ...(builtin && {
                pool_size: cfg.pooler.poolSize,
                max_client_connections: cfg.pooler.maxClients,
                tls: Boolean(cfg.pooler.tlsCert),
              }),
            }
          : null,
        // Every way to connect, in the order Studio offers them.
        methods: [
          { id: 'direct', url: conn(dbHost, String(dbPort), info.server_ssl ? '?sslmode=require' : '') },
          ...(pooler
            ? [
                {
                  id: poolerMode,
                  url: conn(pooler.hostname, pooler.port || '6432', poolerSsl),
                },
              ]
            : []),
          ...(sessionPoolerUrl && poolerMode !== 'session'
            ? [
                {
                  id: 'session',
                  url: conn(new URL(sessionPoolerUrl).hostname, new URL(sessionPoolerUrl).port || '5432', poolerSsl),
                },
              ]
            : []),
        ],
        // The internal host is often a container or private name apps can't reach.
        reachable_hint: cfg.connect.databaseHost
          ? null
          : ['localhost', '127.0.0.1', 'db', 'postgres'].includes(u.hostname)
            ? 'This is the address BautaBase uses; apps outside its network need the public host (CONNECT_DATABASE_HOST).'
            : null,
      },
    };
  });

  /**
   * The first-run checklist (from the project's real state, not clicks) and the infrastructure
   * card: what Studio's home page shows.
   */
  app.get('/admin/v1/getting-started', async (req) => {
    await requireService(ctx, req);
    const s = (
      await db.query(
        `SELECT
        (SELECT count(*)::int FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
          WHERE n.nspname = ANY($1) AND c.relkind IN ('r', 'p')) AS tables,
        (SELECT count(*)::int FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
          WHERE n.nspname = ANY($1) AND c.relkind IN ('r', 'p') AND NOT c.relrowsecurity) AS tables_without_rls,
        (SELECT count(*)::int FROM pg_policy) AS policies,
        (SELECT count(*)::int FROM auth.users) AS users,
        (SELECT count(*)::int FROM storage.buckets) AS buckets,
        (SELECT count(*)::int FROM bauta.functions) AS functions,
        (SELECT count(*)::int FROM bauta.schema_migrations WHERE source = 'app') AS migrations,
        (SELECT name FROM bauta.schema_migrations ORDER BY applied_at DESC, name DESC LIMIT 1) AS last_migration,
        (SELECT applied_at FROM bauta.schema_migrations ORDER BY applied_at DESC LIMIT 1) AS last_migration_at,
        (SELECT count(*)::int FROM bauta.admin_members) AS members,
        (SELECT count(*)::int FROM bauta.alert_rules) AS alert_rules`,
        [cfg.apiSchemas],
      )
    ).rows[0];
    const backups = ctx.auditor.backups?.stats;
    const steps = [
      { id: 'table', title: 'Create a table', done: s.tables > 0, href: '#/tables' },
      {
        id: 'rls',
        title: 'Protect every table with row level security',
        done: s.tables > 0 && s.tables_without_rls === 0,
        href: '#/security',
        detail: s.tables_without_rls ? `${s.tables_without_rls} table(s) without it` : undefined,
      },
      {
        id: 'connect',
        title: 'Connect your app',
        done: s.users > 0,
        href: '#/connect',
        detail: 'Done once someone signs up through it',
      },
      {
        id: 'auth',
        title: 'Set up sign-in (e-mail delivery or a provider)',
        done: ctx.auth.mailer.mode === 'smtp' || Object.keys(cfg.auth.oauth).length > 0,
        href: '#/auth',
      },
      { id: 'storage', title: 'Create a storage bucket', done: s.buckets > 0, href: '#/storage', optional: true },
      { id: 'function', title: 'Deploy an Edge Function', done: s.functions > 0, href: '#/functions', optional: true },
      {
        id: 'migrations',
        title: 'Keep the schema in migrations',
        done: s.migrations > 0,
        href: '#/database/~migrations',
        detail: 'bauta migration pull',
      },
      {
        id: 'backups',
        title: 'Back up, and test a restore',
        done: Boolean(backups?.lastSuccessAt) && backups?.lastVerifyStatus === 'passed',
        href: '#/backups',
      },
      { id: 'team', title: 'Invite your team', done: s.members > 1, href: '#/access', optional: true },
      {
        id: 'alerts',
        title: 'Get alerted when something breaks',
        done: s.alert_rules > 0,
        href: '#/observability/~alerts',
      },
    ];
    // The latest sample of each infrastructure metric (from the observability sampler).
    const metrics = Object.fromEntries(
      (
        await db.query<{ name: string; value: number }>(
          `SELECT DISTINCT ON (name) name, value FROM bauta.metric_points
            WHERE name IN ('process_cpu_percent', 'process_memory_rss_bytes', 'db_connections_total', 'db_connections_max')
              AND at > now() - interval '10 minutes'
            ORDER BY name, at DESC`,
        )
      ).rows.map((r) => [r.name, Number(r.value)]),
    );
    const disk = (
      await db.query<{ dir: string; value: number }>(
        `SELECT DISTINCT ON (labels->>'dir') labels->>'dir' AS dir, value FROM bauta.metric_points
          WHERE name = 'disk_free_percent' AND at > now() - interval '10 minutes' ORDER BY labels->>'dir', at DESC`,
      )
    ).rows;
    const conns = await one(
      `SELECT count(*)::int AS used, current_setting('max_connections')::int AS max FROM pg_stat_activity WHERE backend_type = 'client backend'`,
    );
    return {
      steps,
      done: steps.filter((x) => x.done).length,
      total: steps.length,
      infrastructure: {
        cpu_percent: metrics.process_cpu_percent ?? null,
        memory_bytes: metrics.process_memory_rss_bytes ?? process.memoryUsage().rss,
        system_memory_bytes: os.totalmem(),
        disks: disk.map((d) => ({ dir: d.dir, free_percent: Math.round(Number(d.value) * 10) / 10 })),
        db_connections: conns.used,
        db_max_connections: conns.max,
        last_migration: s.last_migration,
        last_migration_at: s.last_migration_at,
        last_backup_at: backups?.lastSuccessAt ? new Date(backups.lastSuccessAt).toISOString() : null,
      },
    };
  });
}
