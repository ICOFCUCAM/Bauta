import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { access, constants, mkdir, stat, statfs } from 'node:fs/promises';
import { connect as tcpConnect } from 'node:net';
import path from 'node:path';
import pg from 'pg';
import { ConfigError, loadConfig, type Config } from '../config.js';
import { coreMigrationsDir, listMigrations } from '../db/migrate.js';
import { findDeno } from '../functions/runtime.js';
import { createBackend } from '../storage/backends.js';
import { replicaBackend } from '../storage/workers.js';
import { OffsiteBackups } from '../backup/offsite.js';
import { MediaTools } from '../images/video.js';

/**
 * Installation diagnostics (design 04): every check says what is wrong and exactly how to fix it.
 * Used by GET /admin/v1/diagnostics, `node dist/index.js check` and `bauta doctor`.
 */

export type CheckStatus = 'ok' | 'warn' | 'fail';
export interface Check {
  id: string;
  area: 'config' | 'database' | 'migrations' | 'security' | 'files' | 'tools' | 'services';
  status: CheckStatus;
  title: string;
  detail?: string;
  fix?: string;
}

/** Diagnose from raw settings (e.g. a .env file), before any server runs. */
export async function diagnoseEnv(env: NodeJS.ProcessEnv): Promise<Check[]> {
  let cfg: Config;
  try {
    cfg = loadConfig(env);
  } catch (e) {
    if (e instanceof ConfigError) {
      return e.problems.map((p, i) => ({
        id: `config-${i + 1}`,
        area: 'config',
        status: 'fail',
        title: 'Invalid setting',
        detail: p,
        fix: 'Correct the setting in your environment or .env file.',
      }));
    }
    throw e;
  }
  return [{ id: 'config', area: 'config', status: 'ok', title: 'All settings are valid' }, ...(await diagnose(cfg))];
}

const ok = (id: string, area: Check['area'], title: string, detail?: string): Check => ({
  id,
  area,
  status: 'ok',
  title,
  ...(detail && { detail }),
});

export async function diagnose(cfg: Config): Promise<Check[]> {
  const checks: Check[] = [];
  const prod = cfg.env === 'production';
  const db = await databaseChecks(cfg, prod);
  checks.push(...db.checks);
  checks.push(...securityChecks(cfg, prod));
  checks.push(...(await rotationChecks(cfg)));
  checks.push(...(await poolerChecks(cfg)));
  checks.push(...(await fileChecks(cfg)));
  checks.push(...(await objectStorageChecks(cfg)));
  checks.push(...(await toolChecks(cfg, db.serverMajor)));
  checks.push(...(await serviceChecks(cfg)));
  return checks;
}

// ---------------------------------------------------------------------------- database

async function databaseChecks(cfg: Config, prod: boolean): Promise<{ checks: Check[]; serverMajor: number | null }> {
  const out: Check[] = [];
  let serverMajor: number | null = null;
  const host = (() => {
    try {
      const u = new URL(cfg.databaseUrl);
      return `${u.hostname}:${u.port || 5432}${u.pathname}`;
    } catch {
      return 'DATABASE_URL';
    }
  })();
  const c = new pg.Client({ connectionString: cfg.databaseUrl, connectionTimeoutMillis: 5000 });
  try {
    await c.connect();
  } catch (e) {
    const msg = (e as Error).message;
    out.push({
      id: 'db-connect',
      area: 'database',
      status: 'fail',
      title: `Cannot connect to the database at ${host}`,
      detail: msg,
      fix: /password authentication|no pg_hba/.test(msg)
        ? 'Check the user and password in DATABASE_URL, and that pg_hba.conf allows this host.'
        : /does not exist/.test(msg)
          ? 'Create the database, or correct its name in DATABASE_URL.'
          : 'Check DATABASE_URL, and that PostgreSQL is running and reachable from this server.',
    });
    await c.end().catch(() => {});
    return { checks: out, serverMajor };
  }
  try {
    out.push(ok('db-connect', 'database', `Connected to ${host}`));
    const info = (
      await c.query(`SELECT current_setting('server_version_num')::int AS num, current_setting('server_version') AS version,
                            r.rolsuper, r.rolcreatedb, r.rolreplication, current_user AS me,
                            current_setting('max_connections')::int AS max_conn,
                            (SELECT count(*)::int FROM pg_stat_activity) AS conns,
                            extract(epoch FROM (now() - clock_timestamp()))::float AS dummy,
                            extract(epoch FROM now())::float AS db_now,
                            current_setting('wal_level') AS wal_level,
                            current_setting('max_wal_senders')::int AS wal_senders
                       FROM pg_roles r WHERE r.rolname = current_user`)
    ).rows[0];
    serverMajor = Math.floor(info.num / 10000);
    out.push(
      info.num >= 140000
        ? ok('db-version', 'database', `PostgreSQL ${info.version}`)
        : {
            id: 'db-version',
            area: 'database',
            status: 'fail',
            title: `PostgreSQL ${info.version} is too old`,
            fix: 'Upgrade to PostgreSQL 14 or newer (17 recommended).',
          },
    );
    if (info.rolsuper) {
      out.push({
        id: 'db-superuser',
        area: 'database',
        status: prod ? 'warn' : 'ok',
        title: `Connected as the superuser ${info.me}`,
        detail: 'A superuser can read files on the database server and bypass every protection.',
        fix: 'Create a dedicated owner role with scripts/bootstrap-roles.sql and use it in DATABASE_URL.',
      });
    } else out.push(ok('db-superuser', 'database', `Connected as ${info.me}, not a superuser`));
    const roles = (
      await c.query(
        `SELECT r.rolname, pg_has_role(current_user, r.oid, 'MEMBER') AS member FROM pg_roles r
          WHERE r.rolname IN ('anon', 'authenticated', 'service_role')`,
      )
    ).rows as { rolname: string; member: boolean }[];
    const missing = ['anon', 'authenticated', 'service_role'].filter((r) => !roles.some((x) => x.rolname === r));
    const notGranted = roles.filter((r) => !r.member).map((r) => r.rolname);
    if (missing.length && !info.rolsuper)
      out.push({
        id: 'db-roles',
        area: 'database',
        status: 'fail',
        title: `Missing database roles: ${missing.join(', ')}`,
        fix: 'Run scripts/bootstrap-roles.sql as a superuser once.',
      });
    else if (notGranted.length && !info.rolsuper)
      out.push({
        id: 'db-roles',
        area: 'database',
        status: 'fail',
        title: `${info.me} cannot switch to ${notGranted.join(', ')}`,
        fix: `GRANT ${notGranted.join(', ')} TO ${info.me};`,
      });
    else out.push(ok('db-roles', 'database', 'The API roles exist and can be used'));
    out.push(
      info.rolcreatedb || info.rolsuper
        ? ok('db-createdb', 'database', 'Backups can be test-restored (CREATEDB)')
        : {
            id: 'db-createdb',
            area: 'database',
            status: 'warn',
            title: 'Backup restore tests will be skipped',
            detail: `${info.me} lacks CREATEDB, so backups can't be restored into a temporary database to prove they work.`,
            fix: `ALTER ROLE ${info.me} CREATEDB;`,
          },
    );
    if (cfg.backups.pitr.enabled) {
      const problems: string[] = [];
      if (!info.rolreplication && !info.rolsuper) problems.push(`ALTER ROLE ${info.me} REPLICATION;`);
      if (info.wal_level === 'minimal') problems.push('set wal_level = replica in postgresql.conf and restart');
      if (info.wal_senders < 2) problems.push('set max_wal_senders = 10 in postgresql.conf and restart');
      out.push(
        problems.length
          ? {
              id: 'db-pitr',
              area: 'database',
              status: 'fail',
              title: 'Point-in-time recovery is on, but the database is not ready for it',
              fix: problems.join('; '),
            }
          : ok('db-pitr', 'database', 'Ready for point-in-time recovery (replication allowed)'),
      );
    }
    const headroom = info.max_conn - info.conns;
    out.push(
      headroom >= cfg.dbPoolMax + 5
        ? ok('db-connections', 'database', `${info.conns} of ${info.max_conn} connections in use`)
        : {
            id: 'db-connections',
            area: 'database',
            status: 'warn',
            title: `Few database connections left (${info.conns} of ${info.max_conn} in use)`,
            detail: `Each server needs up to DB_POOL_MAX (${cfg.dbPoolMax}) plus a few for listeners.`,
            fix: 'Raise max_connections, lower DB_POOL_MAX (Project settings → Database), or connect apps through the built-in pooler (POOLER_PORT).',
          },
    );
    const skew = Math.abs(Date.now() / 1000 - info.db_now);
    out.push(
      skew < 5
        ? ok('clock', 'database', 'Server and database clocks agree')
        : {
            id: 'clock',
            area: 'database',
            status: skew > 60 ? 'fail' : 'warn',
            title: `The clocks differ by ${Math.round(skew)} seconds`,
            detail: 'Token expiry, TOTP codes and point-in-time recovery depend on accurate time.',
            fix: 'Enable time synchronisation (NTP, e.g. systemd-timesyncd or chrony) on both machines.',
          },
    );
    out.push(...(await migrationChecks(c, cfg)));
  } finally {
    await c.end().catch(() => {});
  }
  return { checks: out, serverMajor };
}

async function migrationChecks(c: pg.Client, cfg: Config): Promise<Check[]> {
  const exists = (await c.query(`SELECT to_regclass('bauta.schema_migrations') IS NOT NULL AS ok`)).rows[0].ok;
  const applied = new Map<string, string>(
    exists
      ? (await c.query(`SELECT source || '/' || name AS k, checksum FROM bauta.schema_migrations`)).rows.map((r) => [
          r.k,
          r.checksum,
        ])
      : [],
  );
  const sets: { source: string; dir: string }[] = [{ source: 'core', dir: coreMigrationsDir() }];
  if (cfg.migrationsDir) sets.push({ source: 'app', dir: cfg.migrationsDir });
  const pending: string[] = [];
  const changed: string[] = [];
  for (const { source, dir } of sets) {
    if (!existsSync(dir)) {
      return [
        {
          id: 'migrations',
          area: 'migrations',
          status: 'fail',
          title: `The migrations folder ${dir} does not exist`,
          fix: 'Correct MIGRATIONS_DIR.',
        },
      ];
    }
    let files;
    try {
      files = await listMigrations(dir);
    } catch (e) {
      return [{ id: 'migrations', area: 'migrations', status: 'fail', title: (e as Error).message }];
    }
    for (const f of files) {
      const prev = applied.get(`${source}/${f.name}`);
      if (prev === undefined) pending.push(`${source}/${f.name}`);
      else if (prev !== f.checksum) changed.push(`${source}/${f.name}`);
    }
  }
  const out: Check[] = [];
  if (changed.length)
    out.push({
      id: 'migrations-changed',
      area: 'migrations',
      status: 'fail',
      title: 'Applied migrations were edited',
      detail: changed.join(', '),
      fix: 'Restore the original files and put the change in a new migration. The server refuses to start otherwise.',
    });
  out.push(
    pending.length
      ? ok(
          'migrations',
          'migrations',
          `${pending.length} migration${pending.length > 1 ? 's' : ''} will be applied at start-up`,
          pending.slice(0, 10).join(', '),
        )
      : ok('migrations', 'migrations', 'All migrations are applied'),
  );
  return out;
}

// ---------------------------------------------------------------------------- pooler

/** With the built-in pooler on: can it read role verifiers, and do its ports fit the database's limits? */
async function poolerChecks(cfg: Config): Promise<Check[]> {
  const p = cfg.pooler;
  if (p.port === undefined && p.sessionPort === undefined) return [];
  const id = 'pooler';
  const c = new pg.Client({ connectionString: cfg.databaseUrl });
  c.on('error', () => {});
  try {
    await c.connect();
    const r = (
      await c.query(
        `SELECT to_regprocedure('bauta.pooler_auth(text)') IS NOT NULL AS fn,
                (SELECT rolsuper FROM pg_roles WHERE rolname = current_user) AS su,
                current_setting('max_connections')::int AS max`,
      )
    ).rows[0];
    if (!r.fn && !r.su)
      return [
        {
          id,
          area: 'database',
          status: 'fail',
          title: 'The connection pooler cannot check passwords',
          detail:
            'BautaBase does not connect as a superuser, so it cannot read pg_authid, and bauta.pooler_auth does not exist.',
          fix: 'As a superuser, create bauta.pooler_auth (docs/database.md#connection-pooler).',
        },
      ];
    const modes = [p.port, p.sessionPort].filter((x) => x !== undefined).length;
    if (p.poolSize * modes >= r.max)
      return [
        {
          id,
          area: 'database',
          status: 'warn',
          title: `The pooler may open ${p.poolSize * modes} connections per role and database; the database allows ${r.max} in all`,
          detail: 'POOLER_DEFAULT_POOL_SIZE applies per role, database and mode, on each BautaBase server.',
          fix: 'Lower POOLER_DEFAULT_POOL_SIZE or raise max_connections.',
        },
      ];
    return [
      ok(
        id,
        'database',
        `Connection pooler on (transaction: ${p.port ?? 'off'}, session: ${p.sessionPort ?? 'off'}; ${p.poolSize} connections per pool)`,
      ),
    ];
  } catch (e) {
    return [
      {
        id,
        area: 'database',
        status: 'warn',
        title: 'Could not check the connection pooler',
        detail: (e as Error).message,
        fix: 'Check DATABASE_URL.',
      },
    ];
  } finally {
    await c.end().catch(() => {});
  }
}

// ---------------------------------------------------------------------------- secret rotation

/** While BAUTA_JWT_SECRET_PREVIOUS is set: has the rotation run, and is the grace period over? */
async function rotationChecks(cfg: Config): Promise<Check[]> {
  if (!cfg.jwtSecretPrevious && !cfg.vaultKeyPrevious) return [];
  const id = 'jwt-rotation';
  try {
    const { pendingReseal } = await import('./secret-rotation.js');
    const pending = await pendingReseal(cfg);
    const c = new pg.Client({ connectionString: cfg.databaseUrl });
    c.on('error', () => {});
    await c.connect();
    let last: { grace_until: Date } | undefined;
    try {
      last = (
        await c
          .query(`SELECT grace_until FROM bauta.secret_rotations ORDER BY id DESC LIMIT 1`)
          .catch(() => ({ rows: [] }))
      ).rows[0];
    } finally {
      await c.end().catch(() => {});
    }
    const n = pending.reduce((a, p) => a + p.pending, 0);
    if (n)
      return [
        {
          id,
          area: 'security',
          status: 'warn',
          title: `A JWT secret rotation is in progress: ${n} stored value${n > 1 ? 's are' : ' is'} still sealed with the previous secret`,
          detail: pending.map((p) => `${p.label}: ${p.pending}`).join(', '),
          fix: 'Run: node dist/index.js rotate-jwt-secret --dry-run, then without --dry-run.',
        },
      ];
    if (last && new Date(last.grace_until) < new Date())
      return [
        {
          id,
          area: 'security',
          status: 'warn',
          title: 'BAUTA_JWT_SECRET_PREVIOUS is still set after the grace period',
          detail: `Every value is re-sealed and the grace period ended ${new Date(last.grace_until).toISOString()}; tokens signed with the old secret still verify while it is set.`,
          fix: 'Remove BAUTA_JWT_SECRET_PREVIOUS (and VAULT_KEY_PREVIOUS) and restart.',
        },
      ];
    return [
      ok(
        id,
        'security',
        last
          ? `JWT secret rotated; the previous secret still verifies until ${new Date(last.grace_until).toISOString()}`
          : 'JWT secret rotation: every stored value already opens with the new secret',
      ),
    ];
  } catch (e) {
    return [
      {
        id,
        area: 'security',
        status: 'warn',
        title: 'Could not check the JWT secret rotation',
        detail: (e as Error).message,
        fix: 'Run: node dist/index.js rotate-jwt-secret --status',
      },
    ];
  }
}

// ---------------------------------------------------------------------------- security

function securityChecks(cfg: Config, prod: boolean): Check[] {
  const out: Check[] = [];
  if (cfg.jwtSecretIsEphemeral)
    out.push({
      id: 'jwt-secret',
      area: 'security',
      status: prod ? 'fail' : 'warn',
      title: 'BAUTA_JWT_SECRET is not set',
      detail: 'A random secret is used: every API key and session changes at each restart.',
      fix: 'Set BAUTA_JWT_SECRET to a random value of 48+ characters (openssl rand -base64 48).',
    });
  else out.push(ok('jwt-secret', 'security', 'The JWT secret is set'));
  for (const [name, url] of [
    ['API_EXTERNAL_URL', cfg.auth.externalUrl],
    ['SITE_URL', cfg.auth.siteUrl],
  ] as const) {
    const insecure = url.startsWith('http://') && !/^http:\/\/(localhost|127\.0\.0\.1)(:|\/|$)/.test(url);
    if (prod && insecure)
      out.push({
        id: `https-${name.toLowerCase()}`,
        area: 'security',
        status: 'fail',
        title: `${name} is not HTTPS (${url})`,
        detail: 'Tokens and passwords would cross the network in clear text.',
        fix: `Serve BautaBase behind HTTPS (bauta deploy init sets up Caddy) and set ${name} to the https:// address.`,
      });
  }
  if (!out.some((c) => c.id.startsWith('https-')) && prod) out.push(ok('https', 'security', 'Public URLs use HTTPS'));
  if (cfg.env !== 'production')
    out.push({
      id: 'env',
      area: 'security',
      status: 'warn',
      title: `NODE_ENV is ${cfg.env}`,
      detail: 'Production checks (HTTPS, required MFA, stricter settings) are off.',
      fix: 'Set NODE_ENV=production on servers that hold real data.',
    });
  return out;
}

// ---------------------------------------------------------------------------- files

async function writable(dir: string): Promise<string | null> {
  try {
    await mkdir(dir, { recursive: true });
    await access(dir, constants.W_OK);
    return null;
  } catch (e) {
    return (e as Error).message;
  }
}

async function fileChecks(cfg: Config): Promise<Check[]> {
  const out: Check[] = [];
  const dirs: [string, string, string][] = [
    ['storage', 'STORAGE_DIR', cfg.storageDir],
    ['functions', 'FUNCTIONS_DIR', cfg.functions.dir],
  ];
  if (cfg.backups.enabled) dirs.push(['backups', 'BACKUP_DIR', cfg.backups.dir]);
  for (const [id, name, dir] of dirs) {
    const err = await writable(dir);
    if (err) {
      out.push({
        id: `dir-${id}`,
        area: 'files',
        status: 'fail',
        title: `${name} (${dir}) is not writable`,
        detail: err,
        fix: `Create ${path.resolve(dir)} and give the server's user write access (in Docker: mount a volume there).`,
      });
      continue;
    }
    try {
      const fs = await statfs(dir);
      const free = fs.bavail * fs.bsize;
      const pct = (fs.bavail / fs.blocks) * 100;
      out.push(
        pct < 10 || free < 1024 ** 3
          ? {
              id: `disk-${id}`,
              area: 'files',
              status: pct < 3 ? 'fail' : 'warn',
              title: `Low disk space for ${name}: ${(free / 1024 ** 3).toFixed(1)} GB free (${pct.toFixed(0)}%)`,
              fix: 'Free space or grow the disk before it fills: uploads, backups and the database stop when it does.',
            }
          : ok(`disk-${id}`, 'files', `${name}: ${(free / 1024 ** 3).toFixed(0)} GB free`),
      );
    } catch {
      /* statfs unsupported here */
    }
  }
  if (cfg.backups.enabled) {
    try {
      const [a, b] = await Promise.all([stat(cfg.backups.dir), stat(cfg.storageDir)]);
      if (a.dev === b.dev && cfg.env === 'production')
        out.push({
          id: 'backups-same-disk',
          area: 'files',
          status: 'warn',
          title: 'Backups are on the same disk as the stored files',
          detail: 'A failed disk would take the files and their backups at once.',
          fix: 'Point BACKUP_DIR at another disk or a mounted network volume, and keep an off-site copy.',
        });
    } catch {
      /* reported above */
    }
  }
  return out;
}

async function objectStorageChecks(cfg: Config): Promise<Check[]> {
  const out: Check[] = [];
  const reachable = async (
    id: string,
    what: string,
    backend: { description: string; check(): Promise<void> },
    fix: string,
    severity: 'fail' | 'warn' = 'fail',
  ) => {
    try {
      await backend.check();
      out.push(ok(id, 'files', `${what}: ${backend.description}`));
    } catch (e) {
      out.push({
        id,
        area: 'files',
        status: severity,
        title: `${what} (${backend.description}) is not usable`,
        detail: (e as Error).message,
        fix,
      });
    }
  };
  if (cfg.storage.backend === 's3')
    await reachable(
      'object-storage',
      'Stored files are in',
      createBackend(cfg),
      'Check S3_ENDPOINT, S3_REGION, S3_BUCKET and the access key; the bucket must exist and the key must be allowed to read, write, list and delete in it.',
    );
  const replica = replicaBackend(cfg);
  if (replica)
    await reachable(
      'storage-replica',
      'Replica',
      replica,
      'Check the STORAGE_REPLICA_* settings. Changes are queued meanwhile and copied once it is reachable.',
      'warn',
    );
  if (cfg.backups.s3) {
    const offsite = new OffsiteBackups(cfg.backups.s3);
    await reachable(
      'backups-offsite',
      'Off-site backups go to',
      { description: offsite.location, check: () => offsite.client.check() },
      'Check the BACKUP_S3_* settings; the key needs to read, write, list and delete in the bucket.',
    );
    if (!cfg.backups.encryptionKey)
      out.push({
        id: 'backups-offsite-encryption',
        area: 'files',
        status: 'warn',
        title: 'Off-site backup copies are not encrypted',
        detail: 'Anyone who can read the off-site bucket can read the database and files in the backups.',
        fix: 'Set BACKUP_ENCRYPTION_KEY to a long random passphrase (and keep a copy somewhere safe).',
      });
  }
  const media = new MediaTools(cfg.storage.ffmpegPath, '/tmp', () => 0);
  out.push(
    (await media.isAvailable())
      ? ok('ffmpeg', 'tools', 'ffmpeg is available (video thumbnails and media metadata)')
      : {
          id: 'ffmpeg',
          area: 'tools',
          status: 'warn',
          title: 'ffmpeg not found: video thumbnails and media metadata are unavailable',
          fix: 'Install ffmpeg (the Docker image includes it), or set FFMPEG_PATH.',
        },
  );
  return out;
}

// ---------------------------------------------------------------------------- tools and services

function version(cmd: string, args: string[]): Promise<string | null> {
  return new Promise((resolve) => {
    const c = spawn(cmd, args, { stdio: ['ignore', 'pipe', 'ignore'] });
    let s = '';
    c.stdout.on('data', (d) => (s += d));
    c.on('error', () => resolve(null));
    c.on('close', (code) => resolve(code === 0 ? s.trim() : null));
  });
}

async function toolChecks(cfg: Config, serverMajor: number | null): Promise<Check[]> {
  const out: Check[] = [];
  if (cfg.backups.enabled) {
    const pgDump = cfg.backups.pgBinDir ? path.join(cfg.backups.pgBinDir, 'pg_dump') : 'pg_dump';
    const v = await version(pgDump, ['--version']);
    const toolMajor = Number(/(\d+)(?:\.\d+)?/.exec(v ?? '')?.[1] ?? 0);
    out.push(
      v && serverMajor && toolMajor < serverMajor
        ? {
            id: 'pg-dump',
            area: 'tools',
            status: 'fail',
            title: `pg_dump ${toolMajor} is older than the database (PostgreSQL ${serverMajor}): backups will fail`,
            fix: `Install PostgreSQL ${serverMajor}+ client tools, or point PG_BIN_DIR at them.`,
          }
        : v
          ? ok('pg-dump', 'tools', v)
          : {
              id: 'pg-dump',
              area: 'tools',
              status: 'fail',
              title: 'pg_dump was not found: backups will fail',
              fix: 'Install the PostgreSQL client tools (the Docker image includes them) or set PG_BIN_DIR.',
            },
    );
  }
  {
    const deno = findDeno();
    const v = deno ? await version(deno, ['--version']) : null;
    out.push(
      v
        ? ok('deno', 'tools', `Edge Functions runtime: ${v.split('\n')[0]}`)
        : {
            id: 'deno',
            area: 'tools',
            status: 'warn',
            title: 'The Deno runtime was not found: Edge Functions will not run',
            fix: 'Reinstall dependencies (npm ci) so the deno package installs its binary, or set DENO_PATH.',
          },
    );
  }
  return out;
}

function reachable(host: string, port: number, ms = 3000): Promise<string | null> {
  return new Promise((resolve) => {
    const s = tcpConnect({ host, port, timeout: ms });
    s.once('connect', () => {
      s.destroy();
      resolve(null);
    });
    s.once('timeout', () => {
      s.destroy();
      resolve('timed out');
    });
    s.once('error', (e) => resolve(e.message));
  });
}

async function serviceChecks(cfg: Config): Promise<Check[]> {
  const out: Check[] = [];
  const smtp = cfg.auth.mailTransport;
  if (smtp.startsWith('smtp')) {
    const u = new URL(smtp);
    const port = Number(u.port || (u.protocol === 'smtps:' ? 465 : 587));
    const err = await reachable(u.hostname, port);
    out.push(
      err
        ? {
            id: 'smtp',
            area: 'services',
            status: 'fail',
            title: `Cannot reach the mail server ${u.hostname}:${port}`,
            detail: err,
            fix: 'Check SMTP_URL and that outgoing connections to that port are allowed.',
          }
        : ok('smtp', 'services', `Mail server ${u.hostname}:${port} is reachable`),
    );
  } else if (cfg.env === 'production') {
    out.push({
      id: 'smtp',
      area: 'services',
      status: 'warn',
      title: 'No mail server: emails are only written to the log',
      detail: 'Sign-up confirmations, password resets and invitations will not reach anyone.',
      fix: 'Set SMTP_URL=smtps://user:password@smtp.example.com:465.',
    });
  }
  if (cfg.sentinel.store === 'redis' && cfg.sentinel.redisUrl) {
    const u = new URL(cfg.sentinel.redisUrl);
    const err = await reachable(u.hostname, Number(u.port || 6379));
    out.push(
      err
        ? {
            id: 'redis',
            area: 'services',
            status: 'fail',
            title: `Cannot reach Redis at ${u.hostname}`,
            detail: err,
            fix: 'Check REDIS_URL, or use SENTINEL_STORE=postgres.',
          }
        : ok('redis', 'services', `Redis at ${u.hostname} is reachable`),
    );
  }
  return out;
}
