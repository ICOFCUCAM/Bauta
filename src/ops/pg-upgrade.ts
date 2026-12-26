import { spawn, type ChildProcess } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { appendFile, mkdir, readdir, readFile, stat } from 'node:fs/promises';
import path from 'node:path';
import pg from 'pg';
import { pgEnvFromUrl, writeJsonAtomic } from '../backup/service.js';

/**
 * Postgres major-version upgrades (theme 8I, item 357). Two ways:
 *
 * - **copy** (the default, and the only way for a managed database or the Compose `db` container):
 *   roles, the main database and every branch database are copied to a new, empty server running
 *   the newer version, with pg_dump and pg_restore (the newest client tools, which read every
 *   supported server). The old database can be made read-only for the copy, so nothing written
 *   meanwhile is lost; then every table's rows and every sequence are compared, statistics are
 *   rebuilt, and DATABASE_URL is switched by the operator. The old server is not changed otherwise,
 *   so going back is a matter of not switching.
 * - **pg_upgrade** (in place, on a data directory the server can reach, with the server stopped):
 *   a one-off command (`node dist/index.js pg-upgrade --data-dir …`) runs `pg_upgrade --check`,
 *   then the upgrade, and keeps its log with the others.
 *
 * Each run keeps `job.json` and `upgrade.log` under BACKUP_DIR/pg-upgrades/<id>/, so Studio can
 * show it while it runs and afterwards, and a restart in the middle is noticed and cleaned up.
 */

export interface PgUpgradeConfig {
  databaseUrl: string;
  backups: { dir: string; pgBinDir?: string };
}

export type CheckLevel = 'ok' | 'info' | 'warn' | 'block';
export interface Check {
  id: string;
  level: CheckLevel;
  title: string;
  detail?: string;
}

export interface DatabaseResult {
  name: string;
  target: string;
  tables: number;
  rows: number;
  mismatches: { object: string; source: number | string; target: number | string }[];
  restore_errors: number;
}

export type JobStatus = 'running' | 'succeeded' | 'failed' | 'cancelled';
export interface UpgradeJob {
  id: string;
  method: 'copy' | 'pg_upgrade';
  status: JobStatus;
  step: string;
  started_at: string;
  finished_at?: string;
  by: string;
  from_version: string | null;
  to_version: string | null;
  /** The new server, without its password. */
  target: string | null;
  read_only: boolean;
  /** Whether the old databases are read-only now (set during a copy, and kept after one succeeds). */
  read_only_applied: boolean;
  checks: Check[];
  databases: DatabaseResult[];
  warnings: string[];
  error?: string;
  next_steps: string[];
}

const ID_RE = /^\d{8}T\d{6}Z-[0-9a-f]{6}$/;
const SYSTEM_SCHEMAS = `('pg_catalog', 'information_schema', 'pg_toast')`;

/** A URL without its password, for logs and the job file. */
export function redactUrl(url: string): string {
  try {
    const u = new URL(url);
    if (u.password) u.password = '***';
    return u.toString();
  } catch {
    return '(invalid URL)';
  }
}

const major = (versionNum: number) => Math.floor(versionNum / 10000);
const quoteIdent = (s: string) => `"${s.replace(/"/g, '""')}"`;
const withDatabase = (url: string, database: string) => {
  const u = new URL(url);
  u.pathname = `/${encodeURIComponent(database)}`;
  return u.toString();
};
const databaseOf = (url: string) => decodeURIComponent(new URL(url).pathname.slice(1)) || 'postgres';

/** What the server tells about a database: version, size, extensions, slots and the rest. */
interface ServerFacts {
  versionNum: number;
  version: string;
  superuser: boolean;
  createdb: boolean;
  createrole: boolean;
  encoding: string;
  collate: string;
  userTables: number;
  sizeBytes: number;
  extensions: { name: string; version: string }[];
  available: Map<string, string>;
  slots: { name: string; type: string }[];
  subscriptions: string[];
  host: string;
  port: string;
  database: string;
}

async function connect(url: string) {
  const c = new pg.Client({
    connectionString: url,
    application_name: 'bauta-pg-upgrade',
    connectionTimeoutMillis: 10_000,
  });
  await c.connect();
  return c;
}

async function facts(url: string): Promise<ServerFacts> {
  const c = await connect(url);
  try {
    const r = await c.query(`
      SELECT current_setting('server_version_num')::int AS version_num, version() AS version,
             r.rolsuper AS superuser, r.rolcreatedb AS createdb, r.rolcreaterole AS createrole,
             pg_encoding_to_char(d.encoding) AS encoding, d.datcollate AS collate,
             pg_database_size(current_database())::bigint AS size,
             (SELECT count(*)::int FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
               WHERE c.relkind IN ('r', 'p') AND n.nspname NOT IN ${SYSTEM_SCHEMAS}) AS user_tables
        FROM pg_roles r, pg_database d
       WHERE r.rolname = current_user AND d.datname = current_database()`);
    const ext = await c.query(`SELECT extname AS name, extversion AS version FROM pg_extension ORDER BY 1`);
    const avail = await c.query(`SELECT name, default_version FROM pg_available_extensions`);
    const slots = await c
      .query(
        `SELECT slot_name AS name, slot_type AS type FROM pg_replication_slots
         WHERE database = current_database() OR database IS NULL ORDER BY 1`,
      )
      .catch(() => ({ rows: [] as { name: string; type: string }[] }));
    const subs = await c
      .query(
        `SELECT subname FROM pg_subscription WHERE subdbid = (SELECT oid FROM pg_database WHERE datname = current_database())`,
      )
      .catch(() => ({ rows: [] as { subname: string }[] }));
    const u = new URL(url);
    const f = r.rows[0];
    return {
      versionNum: f.version_num,
      version: String(f.version).split(' on ')[0],
      superuser: f.superuser,
      createdb: f.createdb,
      createrole: f.createrole,
      encoding: f.encoding,
      collate: f.collate,
      userTables: f.user_tables,
      sizeBytes: Number(f.size),
      extensions: ext.rows,
      available: new Map(avail.rows.map((a) => [a.name as string, a.default_version as string])),
      slots: slots.rows,
      subscriptions: subs.rows.map((s) => s.subname),
      host: u.searchParams.get('host') ?? u.hostname,
      port: u.port || '5432',
      database: databaseOf(url),
    };
  } finally {
    await c.end().catch(() => {});
  }
}

/** The major version of a PostgreSQL tool, e.g. 17 for "pg_dump (PostgreSQL) 17.2". */
async function toolMajor(bin: string): Promise<number | null> {
  return new Promise((resolve) => {
    const c = spawn(bin, ['--version'], { stdio: ['ignore', 'pipe', 'ignore'] });
    let out = '';
    c.stdout.on('data', (d) => (out += d));
    c.on('error', () => resolve(null));
    c.on('close', () => resolve(Number(/(\d+)(?:\.\d+)?/.exec(out)?.[1]) || null));
  });
}

export class PgUpgradeError extends Error {
  constructor(
    message: string,
    public status = 400,
    public code = 'upgrade_refused',
  ) {
    super(message);
  }
}

export class PgUpgrader {
  private running?: { job: UpgradeJob; children: Set<ChildProcess>; cancelled: boolean };

  constructor(
    private cfg: PgUpgradeConfig,
    private log: (msg: string) => void = () => {},
  ) {}

  get root() {
    return path.join(this.cfg.backups.dir, 'pg-upgrades');
  }

  private bin(name: string) {
    return this.cfg.backups.pgBinDir ? path.join(this.cfg.backups.pgBinDir, name) : name;
  }

  /** PostgreSQL versions whose server binaries are installed here (for in-place upgrades). */
  async installedServers(): Promise<{ major: number; bin: string; pg_upgrade: boolean }[]> {
    const base = '/usr/lib/postgresql';
    const out: { major: number; bin: string; pg_upgrade: boolean }[] = [];
    for (const v of await readdir(base).catch(() => [] as string[])) {
      const bin = path.join(base, v, 'bin');
      if (/^\d+$/.test(v) && existsSync(path.join(bin, 'postgres')))
        out.push({ major: Number(v), bin, pg_upgrade: existsSync(path.join(bin, 'pg_upgrade')) });
    }
    return out.sort((a, b) => a.major - b.major);
  }

  /** The databases a copy moves: main, then each branch database. */
  async databases(): Promise<string[]> {
    const main = databaseOf(this.cfg.databaseUrl);
    const c = await connect(this.cfg.databaseUrl);
    try {
      const r = await c
        .query(`SELECT database FROM bauta.branches ORDER BY name`)
        .catch(() => ({ rows: [] as { database: string }[] }));
      return [main, ...r.rows.map((b) => b.database).filter((d) => d && d !== main)];
    } finally {
      await c.end().catch(() => {});
    }
  }

  /** The current server, the tools, and past and running upgrades. */
  async status() {
    const src = await facts(this.cfg.databaseUrl).catch(() => null);
    return {
      server: src && {
        version: src.version,
        major: major(src.versionNum),
        size_bytes: src.sizeBytes,
        encoding: src.encoding,
        collate: src.collate,
        extensions: src.extensions,
      },
      client_tools_major: await toolMajor(this.bin('pg_dump')),
      installed_servers: await this.installedServers(),
      databases: await this.databases().catch(() => []),
      running: this.running?.job.id ?? null,
      jobs: await this.list(),
    };
  }

  /** Everything that decides whether a copy to `targetUrl` can go ahead. */
  async check(targetUrl: string): Promise<{ checks: Check[]; source: ServerFacts; target: ServerFacts | null }> {
    const checks: Check[] = [];
    try {
      new URL(targetUrl);
    } catch {
      throw new PgUpgradeError('target_url must be a postgres:// URL', 400, 'invalid_target');
    }
    if (!/^postgres(ql)?:$/.test(new URL(targetUrl).protocol))
      throw new PgUpgradeError('target_url must be a postgres:// URL', 400, 'invalid_target');
    const source = await facts(this.cfg.databaseUrl);
    let target: ServerFacts | null = null;
    try {
      target = await facts(targetUrl);
    } catch (e) {
      checks.push({
        id: 'target_reachable',
        level: 'block',
        title: 'The new server cannot be reached',
        detail: (e as Error).message,
      });
      return { checks, source, target };
    }
    const from = major(source.versionNum);
    const to = major(target.versionNum);
    const sameServer =
      source.host === target.host && source.port === target.port && source.database === target.database;
    if (sameServer)
      checks.push({
        id: 'same_server',
        level: 'block',
        title: 'The new server is the current database',
        detail: 'Give the address of a separate, empty server.',
      });
    if (to < from)
      checks.push({
        id: 'version',
        level: 'block',
        title: `PostgreSQL ${to} is older than the current ${from}`,
        detail: 'Downgrades are not supported.',
      });
    else if (to === from)
      checks.push({
        id: 'version',
        level: 'block',
        title: `Both servers run PostgreSQL ${from}`,
        detail: 'There is nothing to upgrade; use a backup restore to move servers.',
      });
    else
      checks.push({
        id: 'version',
        level: 'ok',
        title: `PostgreSQL ${from} → ${to}`,
        detail: `${source.version} to ${target.version}`,
      });
    const tools = await toolMajor(this.bin('pg_dump'));
    if (!tools)
      checks.push({
        id: 'tools',
        level: 'block',
        title: 'pg_dump is not installed',
        detail: 'Set PG_BIN_DIR to the newest PostgreSQL client tools.',
      });
    else if (tools < to || tools < from)
      checks.push({
        id: 'tools',
        level: 'block',
        title: `The client tools are PostgreSQL ${tools}`,
        detail: `pg_dump and pg_restore must be at least version ${Math.max(from, to)} (set PG_BIN_DIR).`,
      });
    else checks.push({ id: 'tools', level: 'ok', title: `Client tools: PostgreSQL ${tools}` });
    if (target.userTables > 0)
      checks.push({
        id: 'target_empty',
        level: 'block',
        title: `The new database already has ${target.userTables} table${target.userTables > 1 ? 's' : ''}`,
        detail: 'Copy into an empty database, so nothing is mixed or overwritten.',
      });
    else checks.push({ id: 'target_empty', level: 'ok', title: 'The new database is empty' });
    const branches = (await this.databases()).length - 1;
    if (!target.superuser && !(target.createrole && (branches === 0 || target.createdb)))
      checks.push({
        id: 'target_role',
        level: 'block',
        title: 'The new server’s user cannot create roles' + (branches ? ' and databases' : ''),
        detail:
          'Connect as a superuser, or a user with CREATEROLE' +
          (branches ? ' and CREATEDB (for the branch databases).' : '.'),
      });
    const missing = source.extensions.filter((e) => !target!.available.has(e.name)).map((e) => e.name);
    if (missing.length)
      checks.push({
        id: 'extensions',
        level: 'block',
        title: `Extensions missing on the new server: ${missing.join(', ')}`,
        detail: 'Install them there first (the same packages, built for the new version).',
      });
    else {
      const changed = source.extensions
        .filter((e) => target!.available.get(e.name) !== e.version)
        .map((e) => `${e.name} ${e.version} → ${target!.available.get(e.name)}`);
      checks.push({
        id: 'extensions',
        level: changed.length ? 'info' : 'ok',
        title: `All ${source.extensions.length} extensions are available`,
        detail: changed.length ? `These are created at the new server’s version: ${changed.join(', ')}.` : undefined,
      });
    }
    if (source.encoding !== target.encoding)
      checks.push({
        id: 'encoding',
        level: 'block',
        title: `Encoding differs: ${source.encoding} here, ${target.encoding} there`,
      });
    if (source.collate !== target.collate)
      checks.push({
        id: 'collation',
        level: 'warn',
        title: `Collation differs: ${source.collate} here, ${target.collate} there`,
        detail: 'Text sorts as the new server’s collation does; indexes are rebuilt by the copy, so they stay valid.',
      });
    if (!source.superuser)
      checks.push({
        id: 'source_role',
        level: 'warn',
        title: 'The current user is not a superuser',
        detail:
          'Role passwords cannot be read, so roles are copied without passwords: set them again on the new server (Database → Roles).',
      });
    if (source.slots.length)
      checks.push({
        id: 'slots',
        level: 'warn',
        title: `${source.slots.length} replication slot${source.slots.length > 1 ? 's are' : ' is'} not copied`,
        detail: `${source.slots.map((s) => s.name).join(', ')}. Pipelines and point-in-time recovery start again from the new server; take a new base backup after switching.`,
      });
    if (source.subscriptions.length)
      checks.push({
        id: 'subscriptions',
        level: 'warn',
        title: `Subscriptions are not copied: ${source.subscriptions.join(', ')}`,
        detail: 'Create them again on the new server.',
      });
    checks.push({
      id: 'size',
      level: 'info',
      title: `About ${Math.max(1, Math.round(source.sizeBytes / 1_048_576))} MB to copy${branches ? `, plus ${branches} branch database${branches > 1 ? 's' : ''}` : ''}`,
    });
    return { checks, source, target };
  }

  // ---------------------------------------------------------------- jobs

  private dir(id: string) {
    if (!ID_RE.test(id)) throw new PgUpgradeError('Upgrade not found', 404, 'upgrade_not_found');
    return path.join(this.root, id);
  }

  async list(): Promise<UpgradeJob[]> {
    const ids = (await readdir(this.root).catch(() => [] as string[]))
      .filter((d) => ID_RE.test(d))
      .sort()
      .reverse();
    const out: UpgradeJob[] = [];
    for (const id of ids.slice(0, 20)) {
      const j = await this.get(id).catch(() => null);
      if (j) out.push(j);
    }
    return out;
  }

  async get(id: string): Promise<UpgradeJob> {
    if (this.running?.job.id === id) return this.running.job;
    try {
      return JSON.parse(await readFile(path.join(this.dir(id), 'job.json'), 'utf8')) as UpgradeJob;
    } catch (e) {
      if (e instanceof PgUpgradeError) throw e;
      throw new PgUpgradeError('Upgrade not found', 404, 'upgrade_not_found');
    }
  }

  /** The log from byte `from` on (at most 256 KB at a time), and where to continue. */
  async logOf(id: string, from = 0): Promise<{ text: string; next: number; size: number }> {
    const file = path.join(this.dir(id), 'upgrade.log');
    const size = (await stat(file).catch(() => ({ size: 0 }))).size;
    const start = Math.max(0, Math.min(from, size));
    const end = Math.min(size, start + 262_144);
    if (end <= start) return { text: '', next: start, size };
    const fh = await import('node:fs/promises').then((m) => m.open(file, 'r'));
    try {
      const buf = Buffer.alloc(end - start);
      await fh.read(buf, 0, buf.length, start);
      return { text: buf.toString('utf8'), next: end, size };
    } finally {
      await fh.close();
    }
  }

  private async newJob(method: UpgradeJob['method'], by: string, extra: Partial<UpgradeJob>): Promise<UpgradeJob> {
    const id = `${new Date()
      .toISOString()
      .replace(/[-:]/g, '')
      .replace(/\.\d+Z$/, 'Z')}-${randomBytes(3).toString('hex')}`;
    await mkdir(this.dir(id), { recursive: true, mode: 0o700 });
    const job: UpgradeJob = {
      id,
      method,
      status: 'running',
      step: 'starting',
      started_at: new Date().toISOString(),
      by,
      from_version: null,
      to_version: null,
      target: null,
      read_only: false,
      read_only_applied: false,
      checks: [],
      databases: [],
      warnings: [],
      next_steps: [],
      ...extra,
    };
    await this.save(job);
    return job;
  }

  private save(job: UpgradeJob) {
    return writeJsonAtomic(path.join(this.dir(job.id), 'job.json'), job, 0o600);
  }

  private async line(job: UpgradeJob, text: string) {
    const stamp = new Date().toISOString();
    const out = text
      .split('\n')
      .filter((l) => l.trim())
      .map((l) => `${stamp} ${l}\n`)
      .join('');
    if (out) await appendFile(path.join(this.dir(job.id), 'upgrade.log'), out, { mode: 0o600 });
  }

  private async step(job: UpgradeJob, step: string, text?: string) {
    job.step = step;
    await this.save(job);
    await this.line(job, `== ${text ?? step}`);
  }

  /** Run a tool, writing what it says on stderr to the log as it comes. */
  private tool(
    job: UpgradeJob,
    cmd: string,
    args: string[],
    env: NodeJS.ProcessEnv,
    opts: { stdout?: 'pipe' | 'ignore' } = {},
  ): { child: ChildProcess; done: Promise<{ code: number; stderr: string }> } {
    const child = spawn(cmd, args, { env, stdio: ['pipe', opts.stdout ?? 'ignore', 'pipe'] });
    this.running?.children.add(child);
    let stderr = '';
    child.stderr!.on('data', (d: Buffer) => {
      const s = d.toString();
      if (stderr.length < 1_000_000) stderr += s;
      void this.line(
        job,
        s
          .split('\n')
          .filter((l) => l.trim())
          .map((l) => `[${path.basename(cmd)}] ${l}`)
          .join('\n'),
      );
    });
    const done = new Promise<{ code: number; stderr: string }>((resolve) => {
      child.on('error', (e) => resolve({ code: -1, stderr: `${stderr}${e.message}` }));
      child.on('close', (code) => {
        this.running?.children.delete(child);
        resolve({ code: code ?? -1, stderr });
      });
    });
    return { child, done };
  }

  /** `from | into`, e.g. pg_dump | pg_restore; both are logged. */
  private async pipe(
    job: UpgradeJob,
    from: [string, string[], NodeJS.ProcessEnv],
    into: [string, string[], NodeJS.ProcessEnv],
  ) {
    const a = this.tool(job, from[0], from[1], from[2], { stdout: 'pipe' });
    const b = this.tool(job, into[0], into[1], into[2]);
    a.child.stdin!.end();
    a.child.stdout!.pipe(b.child.stdin!);
    b.child.stdin!.on('error', () => {});
    const [ra, rb] = await Promise.all([a.done, b.done]);
    return { from: ra, into: rb };
  }

  private cancelled() {
    if (this.running?.cancelled) throw new PgUpgradeError('Cancelled', 409, 'cancelled');
  }

  /** Make the old databases read-only (new sessions; others are ended), or writable again. */
  private async setReadOnly(job: UpgradeJob, on: boolean, databases: string[]) {
    const c = await connect(this.cfg.databaseUrl);
    try {
      await c.query(`SET default_transaction_read_only = off`);
      for (const d of databases) {
        await c.query(
          on
            ? `ALTER DATABASE ${quoteIdent(d)} SET default_transaction_read_only = on`
            : `ALTER DATABASE ${quoteIdent(d)} RESET default_transaction_read_only`,
        );
        if (on) {
          // Sessions already open keep their setting: end them, so every write after this fails.
          await c.query(
            `SELECT pg_terminate_backend(pid) FROM pg_stat_activity
              WHERE datname = $1 AND pid <> pg_backend_pid() AND backend_type = 'client backend'
                AND application_name NOT LIKE 'bauta-pg-upgrade%'`,
            [d],
          );
        }
      }
      job.read_only_applied = on;
      await this.save(job);
      await this.line(
        job,
        on ? `Old databases are read-only now: ${databases.join(', ')}` : 'Old databases are writable again',
      );
    } finally {
      await c.end().catch(() => {});
    }
  }

  /** Start copying everything to the newer server at `targetUrl`. Returns at once; follow the job. */
  async startCopy(o: { targetUrl: string; readOnly: boolean; by: string }): Promise<UpgradeJob> {
    if (this.running) throw new PgUpgradeError('An upgrade is already running', 409, 'upgrade_running');
    const { checks, source, target } = await this.check(o.targetUrl);
    const blocking = checks.filter((c) => c.level === 'block');
    if (blocking.length) {
      throw new PgUpgradeError(
        `The upgrade can't start: ${blocking.map((c) => c.title).join('; ')}`,
        409,
        'upgrade_blocked',
      );
    }
    const job = await this.newJob('copy', o.by, {
      from_version: source.version,
      to_version: target!.version,
      target: redactUrl(o.targetUrl),
      read_only: o.readOnly,
      checks,
    });
    this.running = { job, children: new Set(), cancelled: false };
    void this.copy(job, o.targetUrl, !source.superuser).finally(() => {
      this.running = undefined;
    });
    return job;
  }

  private async copy(job: UpgradeJob, targetUrl: string, noPasswords: boolean) {
    const databases = await this.databases();
    const srcEnv = (db: string) => pgEnvFromUrl(this.cfg.databaseUrl, { database: db, appName: 'bauta-pg-upgrade' });
    const dstEnv = (db: string) => pgEnvFromUrl(targetUrl, { database: db, appName: 'bauta-pg-upgrade' });
    const mainTarget = databaseOf(targetUrl);
    try {
      await this.line(job, `Upgrade ${job.id}: ${job.from_version} → ${job.to_version}, to ${job.target}`);
      for (const c of job.checks)
        await this.line(job, `check ${c.level}: ${c.title}${c.detail ? ` (${c.detail})` : ''}`);
      if (job.read_only) {
        await this.step(job, 'read_only', 'Making the old databases read-only for the copy');
        await this.setReadOnly(job, true, databases);
      } else
        job.warnings.push('The old databases stayed writable: changes made during the copy are not in the new server.');

      this.cancelled();
      await this.step(job, 'roles', 'Copying roles');
      const globalsArgs = [
        '--globals-only',
        '--no-tablespaces',
        '-l',
        databaseOf(this.cfg.databaseUrl),
        ...(noPasswords ? ['--no-role-passwords'] : []),
      ];
      const g = await this.pipe(
        job,
        [this.bin('pg_dumpall'), globalsArgs, srcEnv(databaseOf(this.cfg.databaseUrl))],
        [this.bin('psql'), ['-X', '-q', '-v', 'ON_ERROR_STOP=0', '-d', mainTarget], dstEnv(mainTarget)],
      );
      if (g.from.code !== 0) throw new Error(`pg_dumpall failed (exit ${g.from.code})`);
      // Roles that exist already (the new server's own user, for one) are expected.
      const roleErrors = g.into.stderr.split('\n').filter((l) => /ERROR:/.test(l) && !/already exists/.test(l));
      if (roleErrors.length) job.warnings.push(`${roleErrors.length} role statement(s) failed; see the log.`);
      if (noPasswords) job.warnings.push('Roles were copied without passwords: set them again on the new server.');

      for (const [i, db] of databases.entries()) {
        this.cancelled();
        const into = i === 0 ? mainTarget : db;
        await this.step(job, `copy:${db}`, `Copying database ${db}${into !== db ? ` into ${into}` : ''}`);
        if (i > 0) {
          const c = await connect(targetUrl);
          try {
            await c.query(`CREATE DATABASE ${quoteIdent(into)}`);
          } finally {
            await c.end().catch(() => {});
          }
        }
        const r = await this.pipe(
          job,
          [this.bin('pg_dump'), ['--format=custom', '--no-subscriptions', '--no-tablespaces'], srcEnv(db)],
          [this.bin('pg_restore'), ['--no-tablespaces', '-d', into], dstEnv(into)],
        );
        if (r.from.code !== 0) throw new Error(`pg_dump of ${db} failed (exit ${r.from.code})`);
        const errors = r.into.stderr.split('\n').filter((l) => /pg_restore: error:/.test(l));
        const real = errors.filter((l) => !/already exists/.test(l));
        job.databases.push({ name: db, target: into, tables: 0, rows: 0, mismatches: [], restore_errors: real.length });
        if (real.length) throw new Error(`Restoring ${db} reported ${real.length} error(s): ${real[0]}`);
      }

      await this.step(job, 'verify', 'Comparing every table and sequence');
      for (const d of job.databases) {
        this.cancelled();
        await this.compare(job, d, withDatabase(this.cfg.databaseUrl, d.name), withDatabase(targetUrl, d.target));
      }
      const mismatched = job.databases.filter((d) => d.mismatches.length);
      if (mismatched.length && job.read_only)
        throw new Error(
          `Rows differ in ${mismatched.map((d) => d.name).join(', ')} although the old databases were read-only`,
        );
      if (mismatched.length)
        job.warnings.push(`Rows differ in ${mismatched.map((d) => d.name).join(', ')}: they changed during the copy.`);

      await this.step(job, 'analyze', 'Rebuilding planner statistics on the new server');
      for (const d of job.databases) {
        const c = await connect(withDatabase(targetUrl, d.target));
        try {
          await c.query('ANALYZE');
        } finally {
          await c.end().catch(() => {});
        }
      }

      job.status = 'succeeded';
      job.step = 'done';
      job.finished_at = new Date().toISOString();
      job.next_steps = [
        `Set DATABASE_URL to the new server (${job.target}) and restart BautaBase.`,
        job.read_only
          ? 'The old databases stay read-only, so nothing is written there by mistake. After switching, keep the old server until you are sure, then remove it.'
          : 'Anything written to the old databases after the copy is not in the new server.',
        'Take a backup on the new server (Database → Backups); point-in-time recovery and pipelines start again there.',
      ];
      await this.save(job);
      await this.line(
        job,
        `== Done in ${Math.round((Date.parse(job.finished_at) - Date.parse(job.started_at)) / 1000)} s`,
      );
      for (const n of job.next_steps) await this.line(job, `next: ${n}`);
      this.log(`pg-upgrade ${job.id} succeeded`);
    } catch (e) {
      const cancelled = e instanceof PgUpgradeError && e.code === 'cancelled';
      job.status = cancelled ? 'cancelled' : 'failed';
      job.error = cancelled ? 'Cancelled' : (e as Error).message;
      job.finished_at = new Date().toISOString();
      await this.line(job, `== ${cancelled ? 'Cancelled' : `Failed: ${job.error}`}`).catch(() => {});
      if (job.read_only_applied) await this.setReadOnly(job, false, databases).catch(() => {});
      job.next_steps = [
        'Nothing changed on the old server' + (job.read_only ? ' (it is writable again).' : '.'),
        'Drop the databases on the new server before trying again, so it is empty.',
      ];
      await this.save(job);
      this.log(`pg-upgrade ${job.id} ${job.status}: ${job.error}`);
    }
  }

  /** Exact row counts for every table and the last value of every sequence, on both sides. */
  private async compare(job: UpgradeJob, d: DatabaseResult, sourceUrl: string, targetUrl: string) {
    const listSql = `
      SELECT format('%I.%I', n.nspname, c.relname) AS name, c.relkind::text AS kind
        FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
       WHERE c.relkind IN ('r', 'S') AND n.nspname NOT IN ${SYSTEM_SCHEMAS} AND n.nspname NOT LIKE 'pg_temp%'
       ORDER BY 1`;
    const s = await connect(sourceUrl);
    const t = await connect(targetUrl);
    try {
      await s.query(`SET statement_timeout = '10min'`);
      await t.query(`SET statement_timeout = '10min'`);
      const objs = (await s.query(listSql)).rows as { name: string; kind: string }[];
      const there = new Set(((await t.query(listSql)).rows as { name: string }[]).map((r) => r.name));
      for (const o of objs) {
        if (!there.has(o.name)) {
          d.mismatches.push({ object: o.name, source: 'exists', target: 'missing' });
          continue;
        }
        const q =
          o.kind === 'S'
            ? `SELECT CASE WHEN is_called THEN last_value ELSE last_value - 1 END::text AS v FROM ${o.name}`
            : `SELECT count(*)::text AS v FROM ONLY ${o.name}`;
        const [a, b] = await Promise.all([s.query(q), t.query(q)]);
        const va = a.rows[0].v as string;
        const vb = b.rows[0].v as string;
        if (o.kind !== 'S') {
          d.tables++;
          d.rows += Number(va);
        }
        if (va !== vb) d.mismatches.push({ object: o.name, source: va, target: vb });
      }
      await this.line(
        job,
        `${d.name}: ${d.tables} tables, ${d.rows} rows, ${objs.length - d.tables} sequences, ${
          d.mismatches.length
            ? `${d.mismatches.length} difference(s): ${d.mismatches
                .slice(0, 5)
                .map((m) => `${m.object} ${m.source} → ${m.target}`)
                .join('; ')}`
            : 'all equal'
        }`,
      );
      await this.save(job);
    } finally {
      await s.end().catch(() => {});
      await t.end().catch(() => {});
    }
  }

  /** Stop the running upgrade (the old databases are made writable again). */
  async cancel(id: string) {
    if (this.running?.job.id !== id) throw new PgUpgradeError('This upgrade is not running', 409, 'not_running');
    this.running.cancelled = true;
    for (const c of this.running.children) c.kill('SIGTERM');
    return this.running.job;
  }

  /** After a copy that kept the old databases read-only: make them writable again (going back). */
  async release(id: string) {
    const job = await this.get(id);
    if (this.running?.job.id === id) throw new PgUpgradeError('Cancel the upgrade instead', 409, 'upgrade_running');
    if (!job.read_only_applied) throw new PgUpgradeError('The old databases are not read-only', 409, 'not_read_only');
    await this.setReadOnly(job, false, await this.databases());
    job.warnings.push('The old databases were made writable again; the copy on the new server is now out of date.');
    await this.save(job);
    return job;
  }

  /** On start: a run left "running" by a restart failed; its read-only setting is undone. */
  async recover() {
    for (const job of await this.list()) {
      if (job.status !== 'running') continue;
      job.status = 'failed';
      job.error = 'The server stopped during the upgrade';
      job.finished_at = new Date().toISOString();
      await this.line(job, '== Failed: the server stopped during the upgrade').catch(() => {});
      if (job.method === 'copy' && job.read_only_applied)
        await this.setReadOnly(job, false, await this.databases()).catch((e) =>
          this.log(`pg-upgrade recover: ${e.message}`),
        );
      await this.save(job).catch(() => {});
    }
  }

  // ---------------------------------------------------------------- in place

  /**
   * pg_upgrade on a stopped cluster (the one-off command). `check` runs only `pg_upgrade --check`.
   * The new data directory is made with initdb when it does not exist yet.
   */
  async inPlace(o: {
    oldDataDir: string;
    newDataDir: string;
    oldBinDir: string;
    newBinDir: string;
    mode: 'copy' | 'link' | 'clone';
    check: boolean;
    locale?: string;
    by: string;
    print?: (line: string) => void;
  }): Promise<UpgradeJob> {
    const job = await this.newJob('pg_upgrade', o.by, {});
    this.running = { job, children: new Set(), cancelled: false };
    const say = async (s: string) => {
      o.print?.(s);
      await this.line(job, s);
    };
    try {
      const oldVersion = (await readFile(path.join(o.oldDataDir, 'PG_VERSION'), 'utf8').catch(() => '')).trim();
      if (!oldVersion) throw new Error(`${o.oldDataDir} is not a PostgreSQL data directory`);
      const newMajor = await toolMajor(path.join(o.newBinDir, 'postgres'));
      if (!newMajor) throw new Error(`No PostgreSQL server in ${o.newBinDir}`);
      if (newMajor <= Number(oldVersion)) throw new Error(`PostgreSQL ${newMajor} is not newer than ${oldVersion}`);
      job.from_version = `PostgreSQL ${oldVersion}`;
      job.to_version = `PostgreSQL ${newMajor}`;
      job.target = o.newDataDir;
      await this.save(job);
      await say(
        `pg_upgrade ${oldVersion} → ${newMajor}: ${o.oldDataDir} → ${o.newDataDir} (${o.mode}${o.check ? ', check only' : ''})`,
      );
      if (!existsSync(path.join(o.newDataDir, 'PG_VERSION'))) {
        await this.step(job, 'initdb', `Creating the new cluster in ${o.newDataDir}`);
        const r = await this.tool(
          job,
          path.join(o.newBinDir, 'initdb'),
          ['-D', o.newDataDir, '-U', 'postgres', '--encoding=UTF8', `--locale=${o.locale ?? 'C.UTF-8'}`],
          { ...process.env },
        ).done;
        if (r.code !== 0) throw new Error(`initdb failed (exit ${r.code})`);
      }
      const base = [
        '-b',
        o.oldBinDir,
        '-B',
        o.newBinDir,
        '-d',
        o.oldDataDir,
        '-D',
        o.newDataDir,
        '-U',
        'postgres',
        ...(o.mode === 'link' ? ['--link'] : o.mode === 'clone' ? ['--clone'] : []),
      ];
      const cwd = path.dirname(o.newDataDir);
      const run = async (args: string[]) => {
        const child = spawn(path.join(o.newBinDir, 'pg_upgrade'), args, {
          cwd,
          env: { ...process.env },
          stdio: ['ignore', 'pipe', 'pipe'],
        });
        this.running?.children.add(child);
        // pg_upgrade writes "Checking …" and its "ok" separately: log whole lines only.
        let pending = '';
        const flush = (all: boolean) => {
          const lines = pending.split('\n');
          pending = all ? '' : (lines.pop() ?? '');
          const text = lines
            .map((l) => l.trimEnd())
            .filter((l) => l.trim())
            .map((l) => `[pg_upgrade] ${l}`)
            .join('\n');
          if (text) void say(text);
        };
        const out = (d: Buffer) => {
          pending += d.toString();
          flush(false);
        };
        child.stdout.on('data', out);
        child.stderr.on('data', out);
        return new Promise<number>((r) =>
          child.on('close', (c) => {
            flush(true);
            r(c ?? -1);
          }),
        );
      };
      await this.step(job, 'check', 'pg_upgrade --check');
      if ((await run([...base, '--check'])) !== 0) throw new Error('pg_upgrade --check found problems; see the log');
      if (!o.check) {
        await this.step(job, 'upgrade', 'pg_upgrade');
        if ((await run(base)) !== 0)
          throw new Error('pg_upgrade failed; the old cluster is unchanged unless --link was used (see the log)');
      }
      job.status = 'succeeded';
      job.step = 'done';
      job.finished_at = new Date().toISOString();
      job.next_steps = o.check
        ? ['The check passed. Run the same command without --check to upgrade.']
        : [
            `Start PostgreSQL ${newMajor} on ${o.newDataDir}, then run vacuumdb --all --analyze-in-stages.`,
            o.mode === 'link'
              ? 'With --link the old cluster must not be started again.'
              : 'Keep the old data directory until you are sure, then delete it (pg_upgrade wrote delete_old_cluster.sh).',
            'Take a backup (Database → Backups).',
          ];
      await this.save(job);
      for (const n of job.next_steps) await say(`next: ${n}`);
    } catch (e) {
      job.status = 'failed';
      job.error = (e as Error).message;
      job.finished_at = new Date().toISOString();
      await say(`== Failed: ${job.error}`);
      await this.save(job);
    } finally {
      this.running = undefined;
    }
    return job;
  }
}
