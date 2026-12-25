import { spawn } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { createReadStream, createWriteStream, existsSync } from 'node:fs';
import { mkdir, readdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { PassThrough, Transform, type Readable, type Writable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import type { FastifyBaseLogger } from 'fastify';
import pg from 'pg';
import type { Config } from '../config.js';
import type { Database } from '../db/index.js';
import { nextRun, parseCron } from '../functions/cron.js';
import { ApiError } from '../rest/query.js';
import { VERSION } from '../version.js';
import type { ObjectBackend } from '../storage/backends.js';
import { decryptStream, deriveKey, encryptStream, KDF } from './crypto.js';
import { OffsiteBackups } from './offsite.js';
import { readTar, tarStream } from './tar.js';

export type BackupKind = 'manual' | 'scheduled' | 'safety';

export interface Manifest {
  format: 1;
  id: string;
  kind: BackupKind;
  created_at: string;
  finished_at: string;
  bauta_version: string;
  postgres_version: string;
  database: string;
  files: { name: string; bytes: number; sha256: string }[];
  encryption: null | { algorithm: 'aes-256-gcm'; kdf: typeof KDF; salt: string };
  migrations: { source: string; name: string; checksum: string }[];
  /** Exact row counts per table, taken in the same snapshot as the dump. */
  row_counts: Record<string, number>;
  storage: { files: number; bytes: number };
}

export interface Verification {
  status: 'passed' | 'failed' | 'skipped';
  at: string;
  /** How long the test restore took: a measured recovery time. */
  duration_ms: number;
  details: string[];
}

export interface RestoreRecord {
  at: string;
  mode: 'new_database' | 'in_place';
  database: string;
  storage_dir: string | null;
  duration_ms: number;
  safety_backup?: string;
}

export interface BackupStatus {
  id: string;
  kind: BackupKind;
  state: 'running' | 'completed' | 'failed';
  started_at: string;
  error?: string;
  verification?: Verification;
  restores: RestoreRecord[];
  /** The off-site copy (BACKUP_S3_*): when it was made, where, or why it failed. */
  offsite?: { at: string; location: string; files?: number; bytes?: number; error?: string };
}

export type BackupInfo = BackupStatus & { manifest?: Manifest; size_bytes: number };

/** Same value on every server: one backup, verification or restore at a time. */
const LOCK_KEY = 7_201_903_611;
const ID_RE = /^\d{8}T\d{6}Z-[a-f0-9]{6}$/;
const DB_NAME_RE = /^[a-z_][a-z0-9_]{0,62}$/;
const STORAGE_CACHE = '.transforms';
/** Folders inside STORAGE_DIR that are never backed up: the image cache and restore bookkeeping. */
const isInternal = (name: string) =>
  name === STORAGE_CACHE || name.startsWith('.before-restore-') || name.startsWith('.restoring-');

/** Wraps a stream: counts bytes and computes SHA-256 of everything that passes through. */
export function digest() {
  const hash = createHash('sha256');
  let bytes = 0;
  const t = new Transform({
    transform(chunk: Buffer, _e, done) {
      hash.update(chunk);
      bytes += chunk.length;
      done(null, chunk);
    },
  });
  return { stream: t, result: () => ({ sha256: hash.digest('hex'), bytes }) };
}

/** Connection details for the PostgreSQL tools as environment variables, so the password never appears in a process list. */
export function pgEnvFromUrl(url: string, opts: { database?: string; appName: string }): NodeJS.ProcessEnv {
  const u = new URL(url);
  const env: NodeJS.ProcessEnv = {
    PATH: process.env.PATH,
    PGHOST: decodeURIComponent(u.hostname) || 'localhost',
    PGPORT: u.port || '5432',
    PGUSER: decodeURIComponent(u.username),
    PGDATABASE: opts.database ?? decodeURIComponent(u.pathname.slice(1)),
    PGAPPNAME: opts.appName,
    PGCONNECT_TIMEOUT: '10',
  };
  if (u.password) env.PGPASSWORD = decodeURIComponent(u.password);
  // TLS: the tools are libpq, which reads these from the environment. Without the CA file, a URL
  // with sslmode=verify-full (as the docs recommend) works for the server (node-pg reads the URL)
  // but fails for every backup, restore test and WAL stream.
  for (const [param, name] of [
    ['sslmode', 'PGSSLMODE'],
    ['sslrootcert', 'PGSSLROOTCERT'],
    ['sslcert', 'PGSSLCERT'],
    ['sslkey', 'PGSSLKEY'],
    ['sslcrl', 'PGSSLCRL'],
  ] as const) {
    const v = u.searchParams.get(param);
    if (v) env[name] = v;
  }
  // libpq's defaults (~/.postgresql/root.crt, ~/.pgpass) live in HOME.
  if (process.env.HOME) env.HOME = process.env.HOME;
  // A socket directory given as ?host=/path.
  const host = u.searchParams.get('host');
  if (host) env.PGHOST = host;
  return env;
}

export interface RunResult {
  code: number | null;
  stderr: string;
}

/** Run a tool; its stdin/stdout can be connected to streams. Never uses a shell. */
export function run(
  cmd: string,
  args: string[],
  env: NodeJS.ProcessEnv,
  io: { stdin?: Readable; stdout?: Writable } = {},
): Promise<RunResult> {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, {
      env,
      stdio: [io.stdin ? 'pipe' : 'ignore', io.stdout ? 'pipe' : 'ignore', 'pipe'],
    });
    let stderr = '';
    child.stderr!.on('data', (d: Buffer) => {
      if (stderr.length < 64_000) stderr += d.toString();
    });
    const pumps: Promise<void>[] = [];
    if (io.stdin) {
      // If the input fails (e.g. a backup file fails decryption), stop the tool and report that error.
      pumps.push(
        pipeline(io.stdin, child.stdin!).catch((e: Error & { code?: string }) => {
          // A tool may stop reading once it has what it needs: tar stops at the archive's
          // end-of-data blocks, before the zero padding after them. That closes its input early,
          // which is not an error; its exit code says whether it succeeded.
          if (e.code === 'ERR_STREAM_PREMATURE_CLOSE' || e.code === 'EPIPE') return;
          child.kill('SIGKILL');
          throw e;
        }),
      );
    }
    if (io.stdout) pumps.push(pipeline(child.stdout!, io.stdout));
    child.on('error', reject);
    child.on('close', (code) => {
      Promise.all(pumps).then(
        () => resolve({ code, stderr }),
        (e) => reject(e),
      );
    });
  });
}

/** Write JSON so readers never see a half-written file: a temporary file, then an atomic rename. */
export async function writeJsonAtomic(file: string, value: unknown, mode?: number) {
  const tmp = `${file}.${process.pid}.${randomBytes(3).toString('hex')}.tmp`;
  await writeFile(tmp, JSON.stringify(value, null, 2), mode ? { mode } : undefined);
  await rename(tmp, file);
}

/** The first error messages from psql/pg_restore output, for status details and logs. */
function firstErrors(stderr: string): string {
  const lines = stderr.split('\n').filter((l) => /ERROR:|error:/.test(l));
  return (lines.length ? lines : stderr.trim().split('\n')).slice(0, 3).join(' | ').slice(0, 1000);
}

/**
 * Drops settings the server doesn't know from the header of a pg_restore script (the SET lines
 * before the first real statement). Only the header is touched, never table data.
 */
export function dropUnsupportedSettings(serverMajor: number): Transform {
  const unsupported = serverMajor < 17 ? ['transaction_timeout'] : [];
  let header = true;
  let pending = '';
  return new Transform({
    transform(chunk: Buffer, _e, done) {
      if (!header) return done(null, chunk);
      pending += chunk.toString('utf8');
      const out: string[] = [];
      let nl: number;
      while (header && (nl = pending.indexOf('\n')) >= 0) {
        const line = pending.slice(0, nl + 1);
        pending = pending.slice(nl + 1);
        const t = line.trim();
        // psql meta-commands such as \\restrict are part of the header too.
        const isHeader =
          t === '' ||
          t.startsWith('--') ||
          t.startsWith('\\') ||
          t.startsWith('SET ') ||
          t.startsWith('SELECT pg_catalog.set_config(');
        if (!isHeader) header = false;
        if (!unsupported.some((name) => t.startsWith(`SET ${name} `))) out.push(line);
      }
      if (!header) {
        out.push(pending);
        pending = '';
      }
      done(null, out.join(''));
    },
    flush(done) {
      done(null, pending);
    },
  });
}

/**
 * Leave out of an in-place (--clean) restore the statements that drop what a partition inherits:
 * a partition's copy of its parent's constraint, and its attached index. Postgres refuses them
 * ("cannot drop inherited constraint", "cannot drop index … because index … requires it"), and
 * nothing is lost by skipping them: dropping the partition, or the parent's constraint or index,
 * drops them too. `skip` holds the exact statements pg_dump writes for them.
 */
export function dropInheritedDrops(skip: Set<string>): Transform {
  let pending = '';
  const keep = (line: string) => !skip.has(line.trim());
  return new Transform({
    transform(chunk: Buffer, _e, done) {
      if (!skip.size) return done(null, chunk);
      pending += chunk.toString('utf8');
      const nl = pending.lastIndexOf('\n');
      if (nl < 0) return done();
      const lines = pending.slice(0, nl + 1).split(/(?<=\n)/);
      pending = pending.slice(nl + 1);
      done(null, lines.filter(keep).join(''));
    },
    flush(done) {
      done(null, keep(pending) ? pending : '');
    },
  });
}

/**
 * Backups of the database and storage files, with encryption, integrity
 * checks, automatic test restores and two restore modes. See
 * docs/roadmap/designs/01-backup-and-recovery.md.
 */
export class BackupService {
  /** While true, the API answers 503 (an in-place restore is running). */
  maintenance = false;
  private timer?: NodeJS.Timeout;
  private nextScheduled?: Date;
  private stopped = false;
  private tools?: { pgDump: string; pgRestore: string; psql: string; serverMajor: number };
  current: { op: 'backup' | 'verify' | 'restore'; id: string; started_at: string } | null = null;
  /** Figures for /metrics and the posture audit, refreshed after every operation. */
  stats = {
    lastSuccessAt: 0,
    lastVerifyOk: -1,
    lastSizeBytes: 0,
    lastVerifyStatus: null as Verification['status'] | null,
  };

  async refreshStats() {
    const all = await this.list().catch(() => [] as BackupInfo[]);
    const ok = all.find((b) => b.state === 'completed');
    const verified = all.find((b) => b.verification);
    this.stats = {
      lastSuccessAt: ok ? Date.parse(ok.started_at) : 0,
      lastSizeBytes: ok?.size_bytes ?? 0,
      lastVerifyOk: verified ? (verified.verification!.status === 'passed' ? 1 : 0) : -1,
      lastVerifyStatus: verified?.verification?.status ?? null,
    };
  }

  constructor(
    private cfg: Config,
    private db: Database,
    private log: FastifyBaseLogger,
    /** Object storage, when it isn't STORAGE_DIR (S3): files are archived through it. */
    private store?: ObjectBackend,
  ) {}

  /** Off-site copies (BACKUP_S3_*), when configured. */
  get offsite(): OffsiteBackups | undefined {
    if (!this.cfg.backups.s3) return undefined;
    return (this.offsiteClient ??= new OffsiteBackups(this.cfg.backups.s3));
  }
  private offsiteClient?: OffsiteBackups;

  private get remoteStore(): ObjectBackend | undefined {
    return this.store && this.store.kind !== 'fs' ? this.store : undefined;
  }

  private get dir() {
    return path.resolve(this.cfg.backups.dir);
  }
  /** BACKUP_DIR, resolved. */
  get dirPath() {
    return this.dir;
  }

  // ------------------------------------------------------------------ tools and connection details

  /** Connection details for pg_dump/pg_restore as environment variables, so the password never appears in a process list. */
  pgEnv(database?: string): NodeJS.ProcessEnv {
    return pgEnvFromUrl(this.cfg.databaseUrl, { database, appName: 'bauta-backup' });
  }

  private databaseName() {
    return decodeURIComponent(new URL(this.cfg.databaseUrl).pathname.slice(1));
  }

  /** Find pg_dump and pg_restore and make sure pg_dump is new enough for the server. */
  async checkTools(): Promise<{ pgDump: string; pgRestore: string; version: string }> {
    const bin = (name: string) => (this.cfg.backups.pgBinDir ? path.join(this.cfg.backups.pgBinDir, name) : name);
    const pgDump = bin('pg_dump');
    const pgRestore = bin('pg_restore');
    const psql = bin('psql');
    const out = await new Promise<string>((resolve, reject) => {
      const c = spawn(pgDump, ['--version']);
      let s = '';
      c.stdout.on('data', (d) => (s += d));
      c.on('error', () =>
        reject(
          new ApiError(
            503,
            'pg_dump was not found: install the PostgreSQL client tools or set PG_BIN_DIR',
            'backup_tools_missing',
          ),
        ),
      );
      c.on('close', () => resolve(s));
    });
    const toolMajor = Number(/(\d+)(?:\.\d+)?/.exec(out)?.[1] ?? 0);
    const server = (await this.db.query(`SHOW server_version_num`)).rows[0].server_version_num as string;
    const serverMajor = Math.floor(Number(server) / 10000);
    if (toolMajor < serverMajor) {
      throw new ApiError(
        503,
        `pg_dump ${toolMajor} cannot back up PostgreSQL ${serverMajor}: install PostgreSQL ${serverMajor}+ client tools or set PG_BIN_DIR`,
        'backup_tools_too_old',
      );
    }
    this.tools = { pgDump, pgRestore, psql, serverMajor };
    return { pgDump, pgRestore, version: out.trim() };
  }

  // ------------------------------------------------------------------ locking

  /** Run `fn` holding the cluster-wide backup lock; refuse if another operation is running anywhere. */
  private async exclusive<T>(op: 'backup' | 'verify' | 'restore', id: string, fn: () => Promise<T>): Promise<T> {
    const client = await this.db.pool.connect();
    try {
      const got = (await client.query(`SELECT pg_try_advisory_lock($1) AS ok`, [LOCK_KEY])).rows[0].ok;
      if (!got) throw new ApiError(409, 'Another backup, verification or restore is running', 'backup_busy');
      this.current = { op, id, started_at: new Date().toISOString() };
      try {
        return await fn();
      } finally {
        this.current = null;
        await client.query(`SELECT pg_advisory_unlock($1)`, [LOCK_KEY]).catch(() => {});
        await this.refreshStats();
      }
    } finally {
      client.release();
    }
  }

  // ------------------------------------------------------------------ listing

  private folder(id: string) {
    if (!ID_RE.test(id)) throw new ApiError(404, 'Backup not found', 'backup_not_found');
    return path.join(this.dir, id);
  }

  private async readStatus(id: string): Promise<BackupStatus> {
    return JSON.parse(await readFile(path.join(this.folder(id), 'status.json'), 'utf8'));
  }

  private async writeStatus(s: BackupStatus) {
    await writeJsonAtomic(path.join(this.folder(s.id), 'status.json'), s);
  }

  async get(id: string): Promise<BackupInfo> {
    const folder = this.folder(id);
    if (!existsSync(path.join(folder, 'status.json'))) throw new ApiError(404, 'Backup not found', 'backup_not_found');
    const status = await this.readStatus(id);
    const manifest = existsSync(path.join(folder, 'manifest.json'))
      ? (JSON.parse(await readFile(path.join(folder, 'manifest.json'), 'utf8')) as Manifest)
      : undefined;
    return { ...status, manifest, size_bytes: manifest?.files.reduce((n, f) => n + f.bytes, 0) ?? 0 };
  }

  async list(): Promise<BackupInfo[]> {
    if (!existsSync(this.dir)) return [];
    const ids = (await readdir(this.dir)).filter((n) => ID_RE.test(n));
    const all = await Promise.all(ids.map((id) => this.get(id).catch(() => null)));
    return all.filter((b): b is BackupInfo => b !== null).sort((a, b) => (a.id < b.id ? 1 : -1));
  }

  // ------------------------------------------------------------------ backup

  /** A new backup id: its UTC start time plus a random suffix, e.g. 20261123T150142Z-3f9a1c. */
  static newId() {
    const time = new Date()
      .toISOString()
      .replace(/[-:]/g, '')
      .replace(/\.\d+Z$/, 'Z');
    return `${time}-${randomBytes(3).toString('hex')}`;
  }

  /** Take a backup now. Verification runs afterwards when enabled (unless `verify` is false). */
  async create(kind: BackupKind = 'manual', opts: { verify?: boolean; id?: string } = {}): Promise<BackupInfo> {
    const id = opts.id ?? BackupService.newId();
    const info = await this.exclusive('backup', id, () => this.createLocked(id, kind));
    if (info.state === 'completed' && (opts.verify ?? this.cfg.backups.verify)) {
      await this.verify(id).catch((e) => this.log.error({ err: e, id }, 'backup verification failed to run'));
    }
    if (info.state === 'completed' && this.offsite && kind !== 'safety') await this.copyOffsite(id);
    // A safety backup is taken just before an in-place restore or an upgrade: pruning then could
    // delete the very backup about to be restored (when it is the oldest one kept).
    if (kind !== 'safety') await this.prune().catch((e) => this.log.warn({ err: e }, 'backup pruning failed'));
    return this.get(id);
  }

  /** Copy a completed backup to the off-site bucket; the result is recorded in its status. */
  async copyOffsite(id: string): Promise<BackupStatus['offsite']> {
    if (!this.offsite) throw new ApiError(400, 'Off-site backups are not configured (BACKUP_S3_BUCKET)', 'offsite_off');
    await this.completed(id);
    let record: NonNullable<BackupStatus['offsite']>;
    try {
      // Record success first, so the uploaded status.json says where its copy is.
      record = { at: new Date().toISOString(), location: this.offsite.location };
      await this.writeStatus({ ...(await this.readStatus(id)), offsite: record });
      const r = await this.offsite.upload(id, this.folder(id));
      record = { ...record, ...r };
    } catch (e) {
      record = { at: new Date().toISOString(), location: this.offsite.location, error: (e as Error).message };
      this.log.error({ err: e, id }, 'off-site backup copy failed');
    }
    await this.writeStatus({ ...(await this.readStatus(id)), offsite: record });
    return record;
  }

  /** Backups that exist off-site, marked with whether they are also on this server. */
  async listOffsite() {
    if (!this.offsite) return [];
    const local = new Set((await this.list()).map((b) => b.id));
    const ids = await this.offsite.list();
    return Promise.all(
      ids.map(async (id) => {
        const st = await this.offsite!.readJson<BackupStatus>(id, 'status.json').catch(() => null);
        return { id, local: local.has(id), kind: st?.kind, started_at: st?.started_at, verification: st?.verification };
      }),
    );
  }

  /** Bring an off-site backup back to BACKUP_DIR (to restore it after losing the server's disk). */
  async fetchOffsite(id: string): Promise<BackupInfo> {
    if (!this.offsite) throw new ApiError(400, 'Off-site backups are not configured (BACKUP_S3_BUCKET)', 'offsite_off');
    if (!ID_RE.test(id)) throw new ApiError(400, 'Invalid backup id');
    if (existsSync(path.join(this.folder(id), 'status.json'))) return this.get(id);
    await mkdir(this.dir, { recursive: true });
    await this.offsite.download(id, this.folder(id));
    const bad = await this.checkFiles(id, (await this.completed(id)).manifest);
    if (bad.length) throw new ApiError(422, `The off-site copy is damaged: ${bad.join('; ')}`, 'backup_damaged');
    return this.get(id);
  }

  private async createLocked(id: string, kind: BackupKind): Promise<BackupInfo> {
    const tools = this.tools ?? (await this.checkTools());
    const folder = this.folder(id);
    await mkdir(folder, { recursive: true, mode: 0o700 });
    const status: BackupStatus = { id, kind, state: 'running', started_at: new Date().toISOString(), restores: [] };
    await this.writeStatus(status);
    const started = Date.now();
    try {
      const key = this.cfg.backups.encryptionKey;
      const salt = randomBytes(16);
      const aesKey = key ? await deriveKey(key, salt) : null;
      const files: Manifest['files'] = [];
      const writeFrom = async (name: string, source: (sink: Writable) => Promise<void>) => {
        const fileName = aesKey ? `${name}.enc` : name;
        const d = digest();
        const out = createWriteStream(path.join(folder, fileName), { mode: 0o600 });
        const head = new PassThrough();
        const done = aesKey ? pipeline(head, encryptStream(aesKey), d.stream, out) : pipeline(head, d.stream, out);
        await Promise.all([source(head), done]);
        files.push({ name: fileName, ...d.result() });
      };

      // 1. Database: dump an exported snapshot, and count rows in that same snapshot.
      const client = await this.db.pool.connect();
      let rowCounts: Record<string, number> = {};
      let migrations: Manifest['migrations'] = [];
      let pgVersion = '';
      try {
        await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ, READ ONLY');
        const snapshot = (await client.query(`SELECT pg_export_snapshot() AS s`)).rows[0].s as string;
        pgVersion = (await client.query(`SHOW server_version`)).rows[0].server_version;
        await writeFrom('database.dump', async (sink) => {
          const r = await run(
            tools.pgDump,
            ['--format=custom', '--compress=6', '--no-owner', `--snapshot=${snapshot}`],
            this.pgEnv(),
            { stdout: sink },
          );
          if (r.code !== 0) throw new Error(`pg_dump failed: ${r.stderr.trim().slice(0, 1000)}`);
        });
        const tables = await client.query(
          `SELECT n.nspname AS schema, c.relname AS name FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
            WHERE c.relkind = 'r' AND n.nspname NOT IN ('pg_catalog', 'information_schema', 'pg_toast')
              AND n.nspname NOT LIKE 'pg_temp%' ORDER BY 1, 2`,
        );
        for (const t of tables.rows) {
          const q = `SELECT count(*)::bigint AS n FROM "${t.schema.replace(/"/g, '""')}"."${t.name.replace(/"/g, '""')}"`;
          rowCounts[`${t.schema}.${t.name}`] = Number((await client.query(q)).rows[0].n);
        }
        migrations = (
          await client.query(`SELECT source, name, checksum FROM bauta.schema_migrations ORDER BY source, name`)
        ).rows;
        await client.query('COMMIT');
      } catch (e) {
        await client.query('ROLLBACK').catch(() => {});
        rowCounts = {};
        throw e;
      } finally {
        client.release();
      }

      // 2. Storage files (without the regenerable image cache).
      let storage = { files: 0, bytes: 0 };
      const remote = this.remoteStore;
      if (remote) {
        // S3 and the like: stream every object into a standard tar archive, one at a time.
        const counted = { files: 0, bytes: 0 };
        await writeFrom('storage.tar', async (sink) => {
          const entries = async function* () {
            for await (const o of remote.list()) {
              counted.files++;
              counted.bytes += o.size;
              yield {
                name: `./${o.bucket}/${o.id}`,
                size: o.size,
                body: async () => {
                  const body = await remote.get(o.bucket, o.id);
                  if (!body) throw new Error(`${o.bucket}/${o.id} disappeared during the backup`);
                  return body;
                },
              };
            }
          };
          await pipeline(tarStream(entries()), sink);
        });
        storage = counted;
      } else if (existsSync(this.cfg.storageDir)) {
        storage = await this.storageStats();
        await writeFrom('storage.tar', async (sink) => {
          const r = await run(
            'tar',
            [
              '-C',
              path.resolve(this.cfg.storageDir),
              `--exclude=./${STORAGE_CACHE}`,
              '--exclude=./.before-restore-*',
              '--exclude=./.restoring-*',
              '-cf',
              '-',
              '.',
            ],
            { PATH: process.env.PATH },
            { stdout: sink },
          );
          if (r.code !== 0) throw new Error(`tar failed: ${r.stderr.trim().slice(0, 1000)}`);
        });
      }

      const manifest: Manifest = {
        format: 1,
        id,
        kind,
        created_at: status.started_at,
        finished_at: new Date().toISOString(),
        bauta_version: VERSION,
        postgres_version: pgVersion,
        database: this.databaseName(),
        files,
        encryption: aesKey ? { algorithm: 'aes-256-gcm', kdf: KDF, salt: salt.toString('base64') } : null,
        migrations,
        row_counts: rowCounts,
        storage,
      };
      // Atomically: a status request reading it mid-write would otherwise fail on half a file.
      await writeJsonAtomic(path.join(folder, 'manifest.json'), manifest, 0o600);
      status.state = 'completed';
      await this.writeStatus(status);
      this.log.info({ id, kind, ms: Date.now() - started }, 'backup completed');
    } catch (e) {
      status.state = 'failed';
      status.error = (e as Error).message.slice(0, 2000);
      await this.writeStatus(status);
      for (const f of await readdir(folder)) if (f !== 'status.json') await rm(path.join(folder, f), { force: true });
      this.log.error({ err: e, id }, 'backup failed');
    }
    return this.get(id);
  }

  private async storageStats(): Promise<{ files: number; bytes: number }> {
    let files = 0;
    let bytes = 0;
    const walk = async (dir: string) => {
      for (const e of await readdir(dir, { withFileTypes: true })) {
        if (dir === path.resolve(this.cfg.storageDir) && isInternal(e.name)) continue;
        const p = path.join(dir, e.name);
        if (e.isDirectory()) await walk(p);
        else if (e.isFile()) {
          files++;
          bytes += (await stat(p)).size;
        }
      }
    };
    if (existsSync(this.cfg.storageDir)) await walk(path.resolve(this.cfg.storageDir));
    return { files, bytes };
  }

  // ------------------------------------------------------------------ reading a backup back

  private async keyFor(m: Manifest): Promise<Buffer | null> {
    if (!m.encryption) return null;
    if (!this.cfg.backups.encryptionKey) {
      throw new ApiError(
        422,
        'This backup is encrypted: set BACKUP_ENCRYPTION_KEY to the key it was made with',
        'backup_key_missing',
      );
    }
    return deriveKey(this.cfg.backups.encryptionKey, Buffer.from(m.encryption.salt, 'base64'));
  }

  /** Check every file against the manifest's SHA-256. */
  private async checkFiles(id: string, m: Manifest): Promise<string[]> {
    const problems: string[] = [];
    for (const f of m.files) {
      // Names in a manifest are file names in the backup's folder, never paths (an off-site copy could be altered).
      if (!/^[\w.-]+$/.test(f.name) || f.name.startsWith('..')) {
        problems.push(`${String(f.name).slice(0, 100)} is not a file name`);
        continue;
      }
      const p = path.join(this.folder(id), f.name);
      if (!existsSync(p)) {
        problems.push(`${f.name} is missing`);
        continue;
      }
      const d = digest();
      await pipeline(createReadStream(p), d.stream, new PassThrough().resume());
      const r = d.result();
      if (r.sha256 !== f.sha256 || r.bytes !== f.bytes) problems.push(`${f.name} does not match its checksum`);
    }
    return problems;
  }

  /** A readable stream of a backup file's original (decrypted) contents. */
  private async open(id: string, m: Manifest, base: string): Promise<Readable | null> {
    const f = m.files.find((x) => x.name === base || x.name === `${base}.enc`);
    if (!f) return null;
    const src = createReadStream(path.join(this.folder(id), f.name));
    const key = await this.keyFor(m);
    return key ? src.pipe(decryptStream(key)) : src;
  }

  private async completed(id: string): Promise<{ info: BackupInfo; manifest: Manifest }> {
    const info = await this.get(id);
    if (info.state !== 'completed' || !info.manifest)
      throw new ApiError(409, 'This backup did not complete', 'backup_incomplete');
    return { info, manifest: info.manifest };
  }

  /**
   * Restore the database file into `database`. pg_restore turns the archive into SQL, which psql runs.
   * - atomic: drops and recreates existing objects in one transaction, stopping at the first error,
   *   so a failure changes nothing (in-place restore).
   * - tolerant: into an empty database; errors are counted, as pg_restore does by default.
   * Going through psql lets newer client tools restore into older servers: pg_restore 17 starts its
   * script with `SET transaction_timeout`, which PostgreSQL 16 and older reject, so that line is dropped.
   */
  private async restoreDatabase(
    id: string,
    m: Manifest,
    database: string,
    mode: 'atomic' | 'tolerant',
  ): Promise<RunResult & { errors: number }> {
    const input = await this.open(id, m, 'database.dump');
    if (!input) throw new Error('the backup has no database file');
    return this.restoreStream(input, database, mode);
  }

  /** pg_restore a custom-format dump into `database`, through psql (atomic: one transaction, stop on error). */
  private async restoreStream(
    input: Readable,
    database: string,
    mode: 'atomic' | 'tolerant',
  ): Promise<RunResult & { errors: number }> {
    if (!this.tools) await this.checkTools();
    const tools = this.tools!;
    const env = this.pgEnv(database);
    const restore = spawn(
      tools.pgRestore,
      ['--no-owner', '--file=-', ...(mode === 'atomic' ? ['--clean', '--if-exists'] : [])],
      { env, stdio: ['pipe', 'pipe', 'pipe'] },
    );
    let restoreErr = '';
    restore.stderr.on('data', (d: Buffer) => {
      if (restoreErr.length < 64_000) restoreErr += d.toString();
    });
    const restoreDone = new Promise<number | null>((resolve, reject) => {
      restore.on('error', reject);
      restore.on('close', resolve);
    });
    const feed = pipeline(input, restore.stdin).catch((e: Error) => {
      restore.kill('SIGKILL');
      throw e;
    });
    const psqlArgs = ['--no-psqlrc', '--quiet', '--no-password', `--dbname=${database}`];
    if (mode === 'atomic') psqlArgs.push('--single-transaction', '--set=ON_ERROR_STOP=1');
    const filter = dropUnsupportedSettings(tools.serverMajor);
    // In place (--clean), into the database it came from: its partitions' inherited constraints
    // and attached indexes cannot be dropped on their own (see dropInheritedDrops).
    const skip = mode === 'atomic' ? await this.inheritedDrops() : new Set<string>();
    const [r] = await Promise.all([
      run(tools.psql, psqlArgs, env, {
        stdin: restore.stdout.pipe(filter).pipe(dropInheritedDrops(skip)),
        stdout: new PassThrough().resume(),
      }),
      feed,
    ]);
    // psql stopped (an error with ON_ERROR_STOP): pg_restore would wait forever to write the rest.
    if (r.code !== 0 && restore.exitCode === null) restore.kill('SIGKILL');
    const restoreCode = await restoreDone;
    if (r.code !== 0) return { ...r, errors: Math.max(1, (r.stderr.match(/^(psql:.*?)?ERROR:/gm) ?? []).length) };
    if (restoreCode !== 0) {
      return { code: restoreCode, stderr: `pg_restore: ${restoreErr.trim()}`, errors: 1 };
    }
    const errors = (r.stderr.match(/^(psql:.*?)?ERROR:/gm) ?? []).length;
    return { ...r, errors };
  }

  /** The DROP statements pg_dump --clean writes for partitions' inherited constraints and indexes. */
  private async inheritedDrops(): Promise<Set<string>> {
    const r = await this.db.query<{ sql: string }>(
      `SELECT format('ALTER TABLE IF EXISTS ONLY %I.%I DROP CONSTRAINT IF EXISTS %I;', n.nspname, c.relname, con.conname) AS sql
         FROM pg_constraint con JOIN pg_class c ON c.oid = con.conrelid JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE con.conparentid <> 0
       UNION ALL
       SELECT format('DROP INDEX IF EXISTS %I.%I;', n.nspname, i.relname)
         FROM pg_inherits inh JOIN pg_class i ON i.oid = inh.inhrelid AND i.relkind = 'i'
         JOIN pg_namespace n ON n.oid = i.relnamespace`,
    );
    return new Set(r.rows.map((x) => x.sql));
  }

  private async extractStorage(id: string, m: Manifest, target: string): Promise<boolean> {
    const input = await this.open(id, m, 'storage.tar');
    if (!input) return false;
    await mkdir(target, { recursive: true, mode: 0o700 });
    const r = await run(
      'tar',
      ['-C', target, '--no-same-owner', '--no-same-permissions', '-xf', '-'],
      { PATH: process.env.PATH },
      { stdin: input },
    );
    if (r.code !== 0) throw new Error(`extracting storage files failed: ${r.stderr.trim().slice(0, 1000)}`);
    return true;
  }

  /**
   * Replace the live storage files with the backup's. Works inside STORAGE_DIR (which is often a
   * mounted volume that can't itself be renamed): current files move to .before-restore-<stamp>,
   * the backup is extracted to .restoring-<stamp> and moved up. On failure the old files come back.
   */
  private async swapStorage(id: string, m: Manifest, stamp: string): Promise<boolean> {
    const remote = this.remoteStore;
    if (remote) {
      // Object storage: write every file from the backup, then remove objects it doesn't have.
      const input = await this.open(id, m, 'storage.tar');
      if (!input) return false;
      const keep = new Set<string>();
      await readTar(input as AsyncIterable<Buffer>, async (name, data) => {
        const [bucket, obj, ...extra] = name.split('/');
        if (!bucket || !obj || extra.length) return; // not an object file
        await remote.put(bucket, obj, data, 'application/octet-stream');
        keep.add(`${bucket}/${obj}`);
      });
      for await (const o of remote.list()) {
        if (!keep.has(`${o.bucket}/${o.id}`)) await remote.delete(o.bucket, o.id);
      }
      return true;
    }
    const live = path.resolve(this.cfg.storageDir);
    const staging = path.join(live, `.restoring-${stamp}`);
    if (!(await this.extractStorage(id, m, staging))) return false;
    const keep = path.join(live, `.before-restore-${stamp}`);
    await mkdir(keep, { mode: 0o700 });
    const moved: string[] = [];
    try {
      for (const name of await readdir(live)) {
        if (name.startsWith('.before-restore-') || name.startsWith('.restoring-')) continue;
        await rename(path.join(live, name), path.join(keep, name));
        moved.push(name);
      }
      for (const name of await readdir(staging)) await rename(path.join(staging, name), path.join(live, name));
      await rm(staging, { recursive: true, force: true });
      return true;
    } catch (e) {
      for (const name of moved) await rename(path.join(keep, name), path.join(live, name)).catch(() => {});
      await rm(staging, { recursive: true, force: true });
      throw new Error(
        `Swapping in the restored files failed (the current files were put back): ${(e as Error).message}`,
      );
    }
  }

  private async withTempDatabase<T>(name: string, fn: () => Promise<T>): Promise<T> {
    await this.db.query(`CREATE DATABASE "${name}"`);
    try {
      return await fn();
    } finally {
      await this.db
        .query(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`)
        .catch((e) => this.log.error({ err: e, name }, 'could not drop the temporary database'));
    }
  }

  // ------------------------------------------------------------------ verification

  /** Prove the backup restores: checksums, a full test restore, row counts and the file archive. */
  async verify(id: string): Promise<Verification> {
    return this.exclusive('verify', id, async () => {
      const { info, manifest } = await this.completed(id);
      const started = Date.now();
      const details: string[] = [];
      let status: Verification['status'] = 'passed';
      try {
        const bad = await this.checkFiles(id, manifest);
        if (bad.length) throw new Error(bad.join('; '));
        details.push(`All ${manifest.files.length} files match their SHA-256 checksums`);

        const temp = `bauta_verify_${randomBytes(4).toString('hex')}`;
        try {
          await this.withTempDatabase(temp, async () => {
            const r = await this.restoreDatabase(id, manifest, temp, 'tolerant');
            if (r.code !== 0) throw new Error(`The test restore failed: ${r.stderr.trim().slice(0, 1000)}`);
            if (r.errors) details.push(`The restore reported ${r.errors} ignored errors: ${firstErrors(r.stderr)}`);
            const c = new pg.Client({ ...this.clientConfig(temp) });
            await c.connect();
            try {
              const mismatched: string[] = [];
              for (const [table, expected] of Object.entries(manifest.row_counts)) {
                const [schema, name] = table.split('.');
                const got = await c
                  .query(
                    `SELECT count(*)::bigint AS n FROM "${schema.replace(/"/g, '""')}"."${name.replace(/"/g, '""')}"`,
                  )
                  .then((x) => Number(x.rows[0].n))
                  .catch(() => -1);
                if (got !== expected)
                  mismatched.push(
                    `${table}: expected ${expected} rows, restored ${got < 0 ? 'none (table missing)' : got}`,
                  );
              }
              if (mismatched.length)
                throw new Error(`Row counts differ after restore: ${mismatched.slice(0, 10).join('; ')}`);
              details.push(
                `Restored into a temporary database; all ${Object.keys(manifest.row_counts).length} tables have the expected row counts (${Object.values(manifest.row_counts).reduce((a, b) => a + b, 0)} rows)`,
              );
              const mig = await c.query(`SELECT count(*)::int AS n FROM bauta.schema_migrations`);
              if (mig.rows[0].n !== manifest.migrations.length)
                throw new Error('The migrations table does not match the manifest');
            } finally {
              await c.end();
            }
          });
        } catch (e) {
          if ((e as { code?: string }).code === '42501') {
            status = 'skipped';
            details.push(
              'The test restore was skipped: the database user lacks CREATEDB, so no temporary database could be created',
            );
          } else {
            throw e;
          }
        }

        const tar = await this.open(id, manifest, 'storage.tar');
        if (tar) {
          let listing = '';
          const r = await run(
            'tar',
            ['-tvf', '-'],
            { PATH: process.env.PATH },
            {
              stdin: tar,
              stdout: new Transform({
                transform(chunk, _e, done) {
                  listing += chunk.toString();
                  done();
                },
              }).resume(),
            },
          );
          if (r.code !== 0) throw new Error(`The storage archive is unreadable: ${r.stderr.trim().slice(0, 300)}`);
          const files = listing.split('\n').filter((l) => l.startsWith('-')).length;
          if (files !== manifest.storage.files)
            throw new Error(`The storage archive has ${files} files; expected ${manifest.storage.files}`);
          details.push(`The storage archive holds all ${files} files`);
        }
      } catch (e) {
        status = 'failed';
        details.push((e as Error).message.slice(0, 2000));
      }
      const v: Verification = { status, at: new Date().toISOString(), duration_ms: Date.now() - started, details };
      await this.writeStatus({ ...(await this.readStatus(id)), verification: v });
      void info;
      return v;
    });
  }

  private clientConfig(database: string): pg.ClientConfig {
    const u = new URL(this.cfg.databaseUrl);
    u.pathname = `/${database}`;
    return { connectionString: u.toString(), application_name: 'bauta-backup' };
  }

  // ------------------------------------------------------------------ restore

  /**
   * Restore a backup.
   * - new_database: into a new database and storage directory; nothing running is touched.
   * - in_place: takes a safety backup, enters maintenance mode, restores in one transaction
   *   (a failure changes nothing), swaps the storage files, keeping the old ones.
   */
  async restore(
    id: string,
    opts: {
      mode: 'new_database' | 'in_place';
      database?: string;
      storageDir?: string;
      confirm?: string;
      /** new_database only: restore the database without the stored files (e.g. an upgrade rehearsal). */
      skipFiles?: boolean;
    },
  ): Promise<RestoreRecord> {
    if (opts.mode === 'in_place' && opts.confirm !== id) {
      throw new ApiError(
        400,
        'An in-place restore replaces all current data: confirm by sending the backup id',
        'confirmation_required',
      );
    }
    // e.g. 20261123t150142-3f9a: unique even for several restores in the same minute.
    const stamp = `${new Date().toISOString().replace(/[-:]/g, '').slice(0, 15)}-${randomBytes(2).toString('hex')}`;
    const database =
      opts.mode === 'in_place'
        ? this.databaseName()
        : (opts.database ?? `${this.databaseName()}_restore_${stamp.toLowerCase().replace(/-/g, '_')}`);
    if (opts.mode === 'new_database' && !DB_NAME_RE.test(database))
      throw new ApiError(400, 'database must be lowercase letters, digits and _');
    let safety: string | undefined;
    if (opts.mode === 'in_place') {
      // Taken first, outside the restore lock: proof we can always get back to "just before".
      const s = await this.create('safety', { verify: false });
      if (s.state !== 'completed')
        throw new ApiError(500, `The safety backup failed, so nothing was restored: ${s.error}`, 'backup_failed');
      safety = s.id;
    }
    return this.exclusive('restore', id, async () => {
      const { manifest } = await this.completed(id);
      const bad = await this.checkFiles(id, manifest);
      if (bad.length) throw new ApiError(422, `The backup is damaged: ${bad.join('; ')}`, 'backup_damaged');
      const started = Date.now();
      let storageDir: string | null = null;
      if (opts.mode === 'new_database') {
        const exists = await this.db.query(`SELECT 1 FROM pg_database WHERE datname = $1`, [database]);
        if (exists.rowCount) throw new ApiError(409, `Database ${database} already exists`, 'database_exists');
        await this.db.query(`CREATE DATABASE "${database}"`);
        const r = await this.restoreDatabase(id, manifest, database, 'tolerant');
        if (r.code !== 0) throw new Error(`The restore failed: ${r.stderr.trim().slice(0, 1000)}`);
        if (r.errors) this.log.warn({ id, database, errors: firstErrors(r.stderr) }, 'restore reported ignored errors');
        if (!opts.skipFiles) {
          storageDir = path.resolve(
            opts.storageDir ?? `${this.cfg.storageDir.replace(/\/+$/, '')}-restore-${stamp.toLowerCase()}`,
          );
          if (existsSync(storageDir)) throw new ApiError(409, `${storageDir} already exists`, 'storage_dir_exists');
          if (!(await this.extractStorage(id, manifest, storageDir))) storageDir = null;
        }
      } else {
        this.maintenance = true;
        try {
          const r = await this.restoreDatabase(id, manifest, database, 'atomic');
          if (r.code !== 0 || r.errors)
            throw new Error(`The restore failed and changed nothing: ${firstErrors(r.stderr) || 'unknown error'}`);
          if (await this.swapStorage(id, manifest, stamp.toLowerCase())) storageDir = path.resolve(this.cfg.storageDir);
        } finally {
          this.maintenance = false;
        }
      }
      const rec: RestoreRecord = {
        at: new Date().toISOString(),
        mode: opts.mode,
        database,
        storage_dir: storageDir,
        duration_ms: Date.now() - started,
        ...(safety && { safety_backup: safety }),
      };
      const st = await this.readStatus(id);
      st.restores.push(rec);
      await this.writeStatus(st);
      return rec;
    });
  }

  /**
   * Restore a database dump made elsewhere (a point-in-time recovery, gap batch 9) the way a
   * backup is restored: into a new database, or in place (a safety backup first, then maintenance
   * mode and one transaction, so a failure changes nothing). Stored files are not touched.
   */
  async restoreDump(
    file: string,
    opts: { mode: 'new_database' | 'in_place'; database?: string; label: string },
  ): Promise<{ database: string; safety_backup?: string; errors: number; duration_ms: number }> {
    const database =
      opts.mode === 'in_place'
        ? this.databaseName()
        : (opts.database ??
          `${this.databaseName()}_pitr_${opts.label.toLowerCase().replace(/[^a-z0-9]+/g, '_')}`.slice(0, 63));
    if (opts.mode === 'new_database' && !DB_NAME_RE.test(database))
      throw new ApiError(400, 'database must be lowercase letters, digits and _');
    let safety: string | undefined;
    if (opts.mode === 'in_place') {
      const s = await this.create('safety', { verify: false });
      if (s.state !== 'completed')
        throw new ApiError(500, `The safety backup failed, so nothing was restored: ${s.error}`, 'backup_failed');
      safety = s.id;
    }
    return this.exclusive('restore', opts.label, async () => {
      const started = Date.now();
      if (opts.mode === 'new_database') {
        const exists = await this.db.query(`SELECT 1 FROM pg_database WHERE datname = $1`, [database]);
        if (exists.rowCount) throw new ApiError(409, `Database ${database} already exists`, 'database_exists');
        await this.db.query(`CREATE DATABASE "${database}"`);
        const r = await this.restoreStream(createReadStream(file), database, 'tolerant');
        if (r.code !== 0) throw new Error(`The restore failed: ${r.stderr.trim().slice(0, 1000)}`);
        return { database, errors: r.errors, duration_ms: Date.now() - started };
      }
      this.maintenance = true;
      try {
        const r = await this.restoreStream(createReadStream(file), database, 'atomic');
        if (r.code !== 0 || r.errors)
          throw new Error(`The restore failed and changed nothing: ${firstErrors(r.stderr) || 'unknown error'}`);
        return { database, safety_backup: safety, errors: 0, duration_ms: Date.now() - started };
      } finally {
        this.maintenance = false;
      }
    });
  }

  /** pg_dump, as found by checkTools (PG_BIN_DIR or PATH). */
  async dumpTool(): Promise<string> {
    if (!this.tools) await this.checkTools();
    return this.tools!.pgDump;
  }

  // ------------------------------------------------------------------ retention and schedule

  /**
   * Replace the whole database with a backup, exactly: restore into a fresh database, then swap
   * names. Unlike an in-place restore, objects created after the backup are gone too, so this is
   * what undoing an upgrade needs. The replaced database is kept as `<name>_before_<time>`.
   * Run only while no server uses the database (the `restore-backup` server command).
   */
  async replaceDatabase(
    id: string,
  ): Promise<{ database: string; previous: string; duration_ms: number; errors: number; first_errors: string }> {
    // No advisory lock: it would hold a connection to the very database being swapped out.
    if (this.current) throw new ApiError(409, 'Another backup, verification or restore is running', 'backup_busy');
    this.current = { op: 'restore', id, started_at: new Date().toISOString() };
    try {
      const { manifest } = await this.completed(id);
      const bad = await this.checkFiles(id, manifest);
      if (bad.length) throw new ApiError(422, `The backup is damaged: ${bad.join('; ')}`, 'backup_damaged');
      const started = Date.now();
      const name = this.databaseName();
      const stamp = new Date().toISOString().replace(/[-:]/g, '').slice(0, 15).toLowerCase();
      const fresh = `${name}_restoring_${stamp}`.slice(0, 63);
      const previous = `${name}_before_${stamp}`.slice(0, 63);
      await this.db.query(`CREATE DATABASE "${fresh}"`);
      const r = await this.restoreDatabase(id, manifest, fresh, 'tolerant');
      if (r.code !== 0) {
        await this.db.query(`DROP DATABASE IF EXISTS "${fresh}" WITH (FORCE)`).catch(() => {});
        throw new Error(`The restore failed and changed nothing: ${firstErrors(r.stderr)}`);
      }
      // Renaming needs a connection to another database, and nobody connected to these two. When
      // the project's database is itself called postgres (the default), that is template1.
      const admin = new pg.Client(this.clientConfig(name === 'postgres' ? 'template1' : 'postgres'));
      await admin.connect();
      try {
        await admin.query(
          `SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = $1 AND pid <> pg_backend_pid()`,
          [name],
        );
        await admin.query(`ALTER DATABASE "${name}" RENAME TO "${previous}"`);
        await admin.query(`ALTER DATABASE "${fresh}" RENAME TO "${name}"`);
      } catch (e) {
        await admin.query(`DROP DATABASE IF EXISTS "${fresh}" WITH (FORCE)`).catch(() => {});
        throw new Error(`Swapping in the restored database failed (nothing was replaced): ${(e as Error).message}`);
      } finally {
        await admin.end().catch(() => {});
      }
      await this.swapStorage(id, manifest, stamp);
      return {
        database: name,
        previous,
        duration_ms: Date.now() - started,
        errors: r.errors,
        first_errors: r.errors ? firstErrors(r.stderr) : '',
      };
    } finally {
      this.current = null;
    }
  }

  async remove(id: string) {
    await this.get(id);
    if (this.current?.id === id) throw new ApiError(409, 'This backup is in use', 'backup_busy');
    await rm(this.folder(id), { recursive: true, force: true });
    await this.offsite?.remove(id).catch((e) => this.log.warn({ err: e, id }, 'off-site copy not removed'));
  }

  /**
   * Backups left "running" by a server that stopped mid-way (a crash, SIGKILL) are marked failed.
   * A backup is running only while its server holds the backup lock: if this server can take the
   * lock, nothing is running anywhere. Failed backups are then pruned with their partial files.
   */
  async recoverInterrupted(): Promise<string[]> {
    const running = (await this.list()).filter((b) => b.state === 'running');
    if (!running.length) return [];
    const client = await this.db.pool.connect();
    try {
      const got = (await client.query(`SELECT pg_try_advisory_lock($1) AS ok`, [LOCK_KEY])).rows[0].ok;
      if (!got) return []; // something is running now, here or on another server
      try {
        for (const b of running) {
          await this.writeStatus({
            ...(await this.readStatus(b.id)),
            state: 'failed',
            error: 'Interrupted: the server stopped while this backup was running',
          });
        }
      } finally {
        await client.query(`SELECT pg_advisory_unlock($1)`, [LOCK_KEY]).catch(() => {});
      }
      this.log.warn({ ids: running.map((b) => b.id) }, 'backups interrupted by a stopped server were marked failed');
      return running.map((b) => b.id);
    } finally {
      client.release();
    }
  }

  /**
   * Keep the newest BACKUP_RETENTION_COUNT backups within BACKUP_RETENTION_DAYS; never the newest
   * verified one. Safety backups (before a restore or an upgrade) don't take a place in the count,
   * so they never push a real backup out; they expire by age like the others.
   */
  async prune(): Promise<string[]> {
    await this.recoverInterrupted();
    const all = (await this.list()).filter((b) => b.state !== 'running');
    const newestVerified = all.find((b) => b.verification?.status === 'passed')?.id;
    const counted = all.filter((b) => b.kind !== 'safety');
    const cutoff = Date.now() - this.cfg.backups.retentionDays * 86_400_000;
    const removed: string[] = [];
    all.forEach((b) => {
      const tooMany = b.kind !== 'safety' && counted.indexOf(b) >= this.cfg.backups.retentionCount;
      const tooOld = Date.parse(b.started_at) < cutoff;
      if ((tooMany || tooOld || b.state === 'failed') && b.id !== newestVerified && b.id !== all[0]?.id)
        removed.push(b.id);
    });
    for (const id of removed) {
      await rm(this.folder(id), { recursive: true, force: true });
      await this.offsite?.remove(id).catch((e) => this.log.warn({ err: e, id }, 'off-site copy not removed'));
    }
    return removed;
  }

  /** The schedule changed (a runtime setting): work out the next run again. */
  reschedule() {
    this.nextScheduled = undefined;
  }

  /** When the next scheduled backup is due (null when there is no schedule). */
  async nextRunAt(): Promise<Date | null> {
    if (!this.cfg.backups.enabled || !this.cfg.backups.schedule) return null;
    if (!this.nextScheduled) {
      const last = (await this.list()).find((b) => b.kind === 'scheduled');
      this.nextScheduled = nextRun(parseCron(this.cfg.backups.schedule), last ? new Date(last.started_at) : new Date());
    }
    return this.nextScheduled;
  }

  /** Run the scheduled backup if it is due. Safe on every server: the lock and a re-check make it run once. */
  async tick(now = new Date()): Promise<BackupInfo | null> {
    const due = await this.nextRunAt();
    if (!due || now < due || this.current || this.stopped) return null;
    const last = (await this.list()).find((b) => b.kind === 'scheduled');
    this.nextScheduled = nextRun(parseCron(this.cfg.backups.schedule!), now);
    if (last && Date.parse(last.started_at) >= due.getTime() - 60_000) return null; // another server took it
    try {
      return await this.create('scheduled');
    } catch (e) {
      if ((e as ApiError).code !== 'backup_busy') this.log.error({ err: e }, 'scheduled backup failed');
      return null;
    }
  }

  start() {
    void this.recoverInterrupted().catch((e) => this.log.warn({ err: e }, 'checking for interrupted backups failed'));
    void this.refreshStats();
    if (!this.cfg.backups.enabled) return;
    this.timer = setInterval(() => void this.tick(), 60_000);
    this.timer.unref();
  }

  stop() {
    this.stopped = true;
    if (this.timer) clearInterval(this.timer);
  }
}
