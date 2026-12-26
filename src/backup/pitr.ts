import { spawn, type ChildProcess } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { createReadStream, createWriteStream, existsSync } from 'node:fs';
import {
  appendFile,
  chmod,
  copyFile,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rename,
  rm,
  stat,
  writeFile,
} from 'node:fs/promises';
import { createServer } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { PassThrough, type Readable, type Writable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { createGunzip, createGzip } from 'node:zlib';
import type { FastifyBaseLogger } from 'fastify';
import pg from 'pg';
import type { Config } from '../config.js';
import type { Database } from '../db/index.js';
import { nextRun, parseCron } from '../functions/cron.js';
import { ApiError } from '../rest/query.js';
import { decryptStream, deriveKey, encryptStream, KDF } from './crypto.js';
import { PitrOffsite } from './pitr-offsite.js';
import { digest, pgEnvFromUrl, run, writeJsonAtomic, type BackupService } from './service.js';

/**
 * Point-in-time recovery (design 01, stage 2).
 *
 * - One server (an advisory lock elects it) runs pg_receivewal, which streams the WAL into
 *   BACKUP_DIR/pitr/stream through a replication slot, flushing every write (--synchronous).
 * - Completed segments are compressed (and encrypted with BACKUP_ENCRYPTION_KEY) into pitr/wal.
 * - Physical base backups (pg_basebackup) are taken on PITR_BASE_SCHEDULE into pitr/base.
 * - Recovery prepares a PostgreSQL data directory that replays to the chosen moment and stops.
 *   A drill does that into a temporary directory, starts it, and proves the recovery is exact.
 */

export interface BaseBackup {
  id: string;
  kind: 'scheduled' | 'manual';
  state: 'running' | 'completed' | 'failed';
  started_at: string;
  finished_at?: string;
  /** WAL position at the start (replay needs every segment from here). */
  start_lsn: string;
  /** WAL position after the backup finished: recovery can target any time after consistent_at. */
  end_lsn?: string;
  consistent_at?: string;
  postgres_version?: string;
  wal_segment_size: number;
  file?: { name: string; bytes: number; sha256: string };
  encryption: { algorithm: 'aes-256-gcm'; kdf: typeof KDF; salt: string } | null;
  error?: string;
}

export interface Recovery {
  id: string;
  kind: 'prepare' | 'drill' | 'restore';
  /** drill: started by PITR_DRILL_SCHEDULE rather than by someone (M2.2). */
  scheduled?: boolean;
  /** restore: where the recovered data went (gap batch 9). */
  mode?: 'new_database' | 'in_place';
  database?: string;
  safety_backup?: string;
  state: 'running' | 'completed' | 'failed' | 'skipped';
  target_time: string;
  point?: { id: number; name: string };
  base?: string;
  directory?: string;
  started_at: string;
  finished_at?: string;
  duration_ms?: number;
  wal_segments?: number;
  details: string[];
  error?: string;
}

export interface StreamState {
  leader: string | null;
  since: string | null;
  running: boolean;
  last_wal_at: string | null;
  last_segment: string | null;
  restarts: number;
  error: string | null;
  updated_at: string;
}

export interface RecoveryPoint {
  id: number;
  name: string;
  created_at: string;
  lsn: string;
  created_by: string | null;
}

/** Per database (advisory locks are per database): one WAL streamer, one base backup at a time. */
const LEADER_LOCK = 7_201_903_612;
const BASE_LOCK = 7_201_903_613;
const SEGMENT_RE = /^[0-9A-F]{24}$/;
const HISTORY_RE = /^[0-9A-F]{8}\.history$/;
const ARCHIVED_RE = /^([0-9A-F]{24}|[0-9A-F]{8}\.history)\.gz(\.enc)?$/;
const ID_RE = /^\d{8}T\d{6}Z-[a-f0-9]{6}$/;
/** Rows written by drills and recoveries; hidden from the list of restore points. */
const MARKER_PREFIX = '__bauta ';

export function parseLsn(lsn: string): bigint {
  const [hi, lo] = lsn.split('/');
  return (BigInt(`0x${hi}`) << 32n) + BigInt(`0x${lo}`);
}

/** The segment number of a WAL segment file name (timeline ignored). */
export function segmentNumber(name: string, segmentSize: number): bigint {
  const perId = 0x1_0000_0000n / BigInt(segmentSize);
  return BigInt(`0x${name.slice(8, 16)}`) * perId + BigInt(`0x${name.slice(16, 24)}`);
}

export function lsnSegment(lsn: string, segmentSize: number): bigint {
  return parseLsn(lsn) / BigInt(segmentSize);
}

function newId() {
  const time = new Date()
    .toISOString()
    .replace(/[-:]/g, '')
    .replace(/\.\d+Z$/, 'Z');
  return `${time}-${randomBytes(3).toString('hex')}`;
}

/** A timestamptz as ISO 8601 UTC with microseconds (JavaScript dates keep only milliseconds). */
const ISO_US = `to_char(%s AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`;
const isoUs = (expr: string) => ISO_US.replace('%s', expr);

/**
 * PostgreSQL's spelling of a time for recovery_target_time: it rejects time zone abbreviations
 * such as "Z", so 2026-11-23T15:45:29.235412Z becomes 2026-11-23 15:45:29.235412+00.
 */
export function pgRecoveryTime(iso: string): string {
  const m = /^(\d{4}-\d{2}-\d{2})T(\d{2}:\d{2}:\d{2}(?:\.\d{1,6})?)Z$/.exec(iso);
  if (!m) throw new Error(`not a UTC ISO time: ${iso}`);
  return `${m[1]} ${m[2]}+00`;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export { connectWhenReady };

export class PitrService {
  current: { op: 'base' | 'recover' | 'drill'; id: string; started_at: string } | null = null;
  /** Figures for /metrics and the posture audit, refreshed every minute. */
  stats = {
    lastWalAt: 0,
    slotExists: false,
    slotActive: false,
    /** Bytes of WAL the database server keeps for the slot (-1: unknown). */
    retainedBytes: -1,
    receivedLsn: null as string | null,
    completedBases: 0,
    lastDrill: null as Recovery['state'] | null,
    /** When the newest drill that proved recovery exact started (0: never). */
    lastPassedDrillAt: 0,
    notStreamingSince: 0,
  };
  private leaderClient?: pg.Client;
  private child?: ChildProcess;
  private childStderr = '';
  private nextStartAt = 0;
  private restarts = 0;
  private lastError: string | null = null;
  private leaderSince: string | null = null;
  private timer?: NodeJS.Timeout;
  private ticks = 0;
  private stopped = false;
  private sweeping = false;
  private ticking = false;
  private offsiteSync: Promise<unknown> | null = null;
  private scheduledBaseRun: Promise<unknown> | null = null;
  private offsiteClient?: { target: object; client: PitrOffsite };
  private nextBase?: Date;
  /** The derived key and the salt it was derived with, which belong together. */
  private key?: { salt: string; key: Buffer; pass: string };

  constructor(
    private cfg: Config,
    private db: Database,
    private log: FastifyBaseLogger,
  ) {}

  get enabled() {
    return this.cfg.backups.pitr.enabled;
  }

  private get root() {
    return path.resolve(this.cfg.backups.dir, 'pitr');
  }
  private get streamDir() {
    return path.join(this.root, 'stream');
  }
  private get walDir() {
    return path.join(this.root, 'wal');
  }
  private get baseDir() {
    return path.join(this.root, 'base');
  }
  private get recoveriesDir() {
    return path.join(this.root, 'recoveries');
  }

  /** Off-site copies of the archive (M2.1), in the off-site backup bucket when one is configured. */
  get offsite(): PitrOffsite | null {
    const t = this.cfg.backups.s3;
    if (!t) return null;
    if (this.offsiteClient?.target !== t)
      this.offsiteClient = {
        target: t,
        client: new PitrOffsite(t, { root: this.root, wal: this.walDir, base: this.baseDir }),
      };
    return this.offsiteClient.client;
  }

  /**
   * Upload what isn't off-site yet. One at a time: a call while a sync runs waits for it, then runs
   * its own (so what it returns covers everything archived before it was called).
   */
  async syncOffsite() {
    const off = this.offsite;
    if (!off) return null;
    const run = (this.offsiteSync ?? Promise.resolve())
      .catch(() => {})
      .then(async () => {
        const completed = (await this.bases()).filter((b) => b.state === 'completed').map((b) => b.id);
        return off.sync(completed);
      });
    this.offsiteSync = run;
    try {
      return await run;
    } finally {
      if (this.offsiteSync === run) this.offsiteSync = null;
    }
  }

  /** What a recovery fetched from off-site before it started (shown in its details). */
  private lastFetch: { wal: number; bases: string[]; key: boolean } | null = null;

  private bin(name: string) {
    return this.cfg.backups.pgBinDir ? path.join(this.cfg.backups.pgBinDir, name) : name;
  }

  private replEnv(): NodeJS.ProcessEnv {
    return pgEnvFromUrl(this.cfg.backups.pitr.replicationUrl, { appName: 'bauta-pitr' });
  }

  private requireEnabled() {
    if (!this.enabled) throw new ApiError(409, 'Point-in-time recovery is off: set PITR_ENABLED=true', 'pitr_disabled');
  }

  // ------------------------------------------------------------------ encryption

  /** One key for all WAL and base files, derived with a salt stored next to them (the passphrase never is). */
  private async encryptionKey(): Promise<{ key: Buffer; salt: string } | null> {
    const pass = this.cfg.backups.encryptionKey;
    if (!pass) return null;
    const file = path.join(this.root, 'key.json');
    let salt: string;
    if (existsSync(file)) salt = JSON.parse(await readFile(file, 'utf8')).salt;
    else {
      // A missing salt file while the archive is in use is put back with the salt in use: a new
      // salt there would no longer match the key the files are encrypted with, and recovery
      // (which derives the key from this file) would fail. Only a new archive gets a new salt.
      salt = this.key?.pass === pass ? this.key.salt : randomBytes(16).toString('base64');
      await writeFile(file, JSON.stringify({ kdf: KDF, salt }, null, 2), { mode: 0o600 });
    }
    if (this.key?.salt !== salt || this.key.pass !== pass)
      this.key = { salt, pass, key: await deriveKey(pass, Buffer.from(salt, 'base64')) };
    return { key: this.key.key, salt };
  }

  private async keyForSalt(salt: string): Promise<Buffer> {
    if (!this.cfg.backups.encryptionKey)
      throw new ApiError(
        422,
        'These files are encrypted: set BACKUP_ENCRYPTION_KEY to the key they were made with',
        'backup_key_missing',
      );
    return deriveKey(this.cfg.backups.encryptionKey, Buffer.from(salt, 'base64'));
  }

  // ------------------------------------------------------------------ lifecycle

  start() {
    if (!this.enabled) {
      void this.refreshStats();
      return;
    }
    void this.tick();
    this.timer = setInterval(() => void this.tick(), 5_000);
    this.timer.unref();
  }

  async stop() {
    this.stopped = true;
    if (this.timer) clearInterval(this.timer);
    // Let a running step finish, so it can't start pg_receivewal after this.
    for (let i = 0; this.ticking && i < 100; i++) await sleep(100);
    await this.stopReceiver();
    await this.leaderClient?.end().catch(() => {});
    this.leaderClient = undefined;
  }

  /** Every 5 s: lead if nobody does, keep pg_receivewal running, archive segments; every minute: stats, schedule, retention. */
  async tick() {
    if (this.stopped || this.ticking) return;
    this.ticking = true;
    try {
      await mkdir(this.streamDir, { recursive: true, mode: 0o700 });
      await mkdir(this.walDir, { recursive: true, mode: 0o700 });
      await mkdir(this.baseDir, { recursive: true, mode: 0o700 });
      await mkdir(this.recoveriesDir, { recursive: true, mode: 0o700 });
      if (!this.leaderClient) await this.tryLead();
      if (this.leaderClient) {
        if (!this.child && Date.now() >= this.nextStartAt) await this.startReceiver();
        await this.sweep();
        await this.writeStreamState();
        // Off-site copies in the background, so a large base backup upload doesn't hold up the WAL sweep.
        if (this.offsite && !this.offsiteSync)
          void this.syncOffsite().catch((e) =>
            this.log.warn({ err: e }, 'point-in-time recovery: off-site copy failed'),
          );
      }
      if (this.ticks++ % 12 === 0) {
        await this.refreshStats();
        // In the background too: a base backup of a large database takes a long time, and the WAL
        // sweep and off-site copies must keep running meanwhile.
        if (!this.scheduledBaseRun) {
          const run = this.scheduledBase()
            .catch((e) => this.log.error({ err: e }, 'point-in-time recovery: scheduled base backup failed'))
            .finally(() => {
              if (this.scheduledBaseRun === run) this.scheduledBaseRun = null;
            });
          this.scheduledBaseRun = run;
        }
        if (this.leaderClient) await this.scheduledDrill();
        if (this.leaderClient) await this.prune();
      }
    } catch (e) {
      this.log.error({ err: e }, 'point-in-time recovery: background step failed');
    } finally {
      this.ticking = false;
    }
  }

  private async tryLead() {
    const c = new pg.Client({ connectionString: this.cfg.databaseUrl, application_name: 'bauta-pitr-leader' });
    c.on('error', () => {});
    try {
      await c.connect();
      const got = (await c.query(`SELECT pg_try_advisory_lock($1) AS ok`, [LEADER_LOCK])).rows[0].ok;
      if (!got) {
        await c.end();
        return;
      }
    } catch {
      await c.end().catch(() => {});
      return;
    }
    c.on('end', () => {
      // Lost the connection, and with it the lock: another server may take over.
      if (this.leaderClient === c) {
        this.leaderClient = undefined;
        this.leaderSince = null;
        void this.stopReceiver();
      }
    });
    this.leaderClient = c;
    this.leaderSince = new Date().toISOString();
    this.log.info('point-in-time recovery: this server streams the WAL');
  }

  private async startReceiver() {
    const slot = this.cfg.backups.pitr.slot;
    const env = this.replEnv();
    const create = await run(
      this.bin('pg_receivewal'),
      ['--create-slot', '--if-not-exists', `--slot=${slot}`, '--no-password'],
      env,
    ).catch((e: Error) => ({ code: 1, stderr: e.message }));
    if (create.code !== 0) {
      this.failReceiver(`Could not create the replication slot: ${create.stderr.trim()}`);
      return;
    }
    if (this.stopped || !this.leaderClient) return;
    this.childStderr = '';
    const child = spawn(
      this.bin('pg_receivewal'),
      [`--directory=${this.streamDir}`, `--slot=${slot}`, '--synchronous', '--no-loop', '--no-password'],
      { env, stdio: ['ignore', 'ignore', 'pipe'] },
    );
    this.child = child;
    child.stderr!.on('data', (d: Buffer) => {
      this.childStderr = (this.childStderr + d.toString()).slice(-4000);
    });
    child.on('error', (e) => {
      if (this.child === child) this.child = undefined;
      this.failReceiver(`pg_receivewal could not start: ${e.message}`);
    });
    child.on('close', (code, signal) => {
      if (this.child !== child) return;
      this.child = undefined;
      if (this.stopped || signal === 'SIGTERM') return;
      this.failReceiver(`pg_receivewal stopped (${code ?? signal}): ${this.childStderr.trim().slice(-1000)}`);
    });
    this.lastError = null;
  }

  private failReceiver(message: string) {
    this.restarts++;
    this.lastError = message;
    // Back off: 2, 4, 8 … up to 60 seconds.
    this.nextStartAt = Date.now() + Math.min(60_000, 1000 * 2 ** Math.min(this.restarts, 6));
    this.log.error({ restarts: this.restarts }, `point-in-time recovery: ${message}`);
  }

  private async stopReceiver() {
    const c = this.child;
    if (!c) return;
    this.child = undefined;
    await new Promise<void>((resolve) => {
      const t = setTimeout(() => {
        c.kill('SIGKILL');
        resolve();
      }, 5000);
      c.once('close', () => {
        clearTimeout(t);
        resolve();
      });
      c.kill('SIGTERM');
    });
  }

  private async writeStreamState() {
    const newest = await this.newestStreamFile();
    const state: StreamState = {
      leader: `${os.hostname()}:${process.pid}`,
      since: this.leaderSince,
      running: Boolean(this.child),
      last_wal_at: newest ? new Date(newest.mtime).toISOString() : null,
      last_segment: newest?.name ?? null,
      restarts: this.restarts,
      error: this.lastError,
      updated_at: new Date().toISOString(),
    };
    await writeJsonAtomic(path.join(this.root, 'stream.json'), state);
  }

  private async newestStreamFile(): Promise<{ name: string; mtime: number } | null> {
    if (!existsSync(this.streamDir)) return null;
    let best: { name: string; mtime: number } | null = null;
    for (const name of await readdir(this.streamDir)) {
      if (!SEGMENT_RE.test(name.replace(/\.partial$/, ''))) continue;
      const m = (await stat(path.join(this.streamDir, name)).catch(() => null))?.mtimeMs ?? 0;
      if (!best || m > best.mtime) best = { name, mtime: m };
    }
    return best;
  }

  async streamState(): Promise<StreamState | null> {
    try {
      return JSON.parse(await readFile(path.join(this.root, 'stream.json'), 'utf8'));
    } catch {
      return null;
    }
  }

  // ------------------------------------------------------------------ WAL archive

  /**
   * Compress (and encrypt) completed segments into pitr/wal. The newest completed segment stays in
   * the stream folder too, because pg_receivewal resumes from the files it finds there.
   */
  async sweep() {
    if (this.sweeping) return;
    this.sweeping = true;
    try {
      const names = (await readdir(this.streamDir)).sort();
      const segments = names.filter((n) => SEGMENT_RE.test(n));
      const histories = names.filter((n) => HISTORY_RE.test(n));
      const enc = await this.encryptionKey();
      const archived = new Set((await readdir(this.walDir)).map((n) => n.replace(/\.gz(\.enc)?$/, '')));
      for (const name of [...histories, ...segments]) {
        if (!archived.has(name)) await this.archive(name, enc?.key ?? null);
      }
      for (const name of segments.slice(0, -1)) await rm(path.join(this.streamDir, name), { force: true });
    } finally {
      this.sweeping = false;
    }
  }

  private async archive(name: string, key: Buffer | null) {
    const target = path.join(this.walDir, `${name}.gz${key ? '.enc' : ''}`);
    const tmp = `${target}.tmp`;
    const out = createWriteStream(tmp, { mode: 0o600 });
    const src = createReadStream(path.join(this.streamDir, name));
    await (key ? pipeline(src, createGzip(), encryptStream(key), out) : pipeline(src, createGzip(), out));
    await rename(tmp, target);
  }

  /** A readable stream of an archived WAL file's original contents. */
  private async openArchived(file: string): Promise<Readable> {
    const src = createReadStream(path.join(this.walDir, file));
    if (!file.endsWith('.enc')) return src.pipe(createGunzip());
    const salt = JSON.parse(await readFile(path.join(this.root, 'key.json'), 'utf8')).salt as string;
    const key = await this.keyForSalt(salt);
    const out = new PassThrough();
    pipeline(src, decryptStream(key), createGunzip(), out).catch((e) => out.destroy(e));
    return out;
  }

  // ------------------------------------------------------------------ status

  async slot(): Promise<{ exists: boolean; active: boolean; restart_lsn: string | null; retained_bytes: number }> {
    const r = await this.db.query(
      `SELECT active, restart_lsn::text,
              CASE WHEN restart_lsn IS NULL THEN NULL
                   ELSE pg_wal_lsn_diff(pg_current_wal_lsn(), restart_lsn)::bigint END AS retained
         FROM pg_replication_slots WHERE slot_name = $1`,
      [this.cfg.backups.pitr.slot],
    );
    if (!r.rowCount) return { exists: false, active: false, restart_lsn: null, retained_bytes: 0 };
    const row = r.rows[0];
    return {
      exists: true,
      active: row.active,
      restart_lsn: row.restart_lsn,
      retained_bytes: row.retained === null ? 0 : Number(row.retained),
    };
  }

  /**
   * Recovery objectives as measured here (M2.4), never targets:
   * - RPO local: how far the WAL receiver is behind the database right now (flush_lag of its
   *   replication connection; 0 when it has caught up, null while the stream is down).
   * - RPO off-site: how long ago the last off-site copy finished: what losing this host loses.
   * - RTO: how long the last completed drills took (base backup to a running recovered server).
   */
  async objectives() {
    let local: number | null = null;
    let lagBytes: number | null = null;
    if ((await this.slot()).active) {
      const r = await this.db.query(
        `SELECT extract(epoch FROM coalesce(flush_lag, interval '0'))::float8 AS lag,
                pg_wal_lsn_diff(pg_current_wal_lsn(), coalesce(flush_lsn, write_lsn, sent_lsn))::float8 AS bytes
           FROM pg_stat_replication WHERE application_name = 'bauta-pitr' ORDER BY backend_start DESC LIMIT 1`,
      );
      if (r.rowCount) {
        local = Math.round(Number(r.rows[0].lag) * 1000) / 1000;
        lagBytes = r.rows[0].bytes === null ? null : Math.max(0, Number(r.rows[0].bytes));
      }
    }
    const off = this.offsite?.state;
    const drills = (await this.recoveries())
      .filter((r) => r.kind === 'drill' && r.state === 'completed' && typeof r.duration_ms === 'number')
      .slice(0, 10);
    const ms = drills.map((d) => d.duration_ms!).sort((a, b) => a - b);
    return {
      rpo: {
        local_seconds: local,
        local_bytes: lagBytes,
        offsite_seconds: off?.at && !off.error ? Math.round((Date.now() - Date.parse(off.at)) / 1000) : null,
      },
      rto: drills.length
        ? {
            drills: drills.length,
            last_ms: drills[0].duration_ms!,
            last_at: drills[0].started_at,
            median_ms: ms[Math.floor((ms.length - 1) / 2)],
            max_ms: ms[ms.length - 1],
            wal_segments: drills[0].wal_segments ?? null,
          }
        : null,
    };
  }

  async refreshStats() {
    try {
      const slot = await this.slot();
      const stream = await this.streamState();
      const bases = await this.bases();
      const drills = (await this.recoveries()).filter((r) => r.kind === 'drill' && r.state !== 'running');
      const streaming = slot.active;
      this.stats = {
        lastWalAt: stream?.last_wal_at ? Date.parse(stream.last_wal_at) : 0,
        slotExists: slot.exists,
        slotActive: slot.active,
        retainedBytes: slot.exists ? slot.retained_bytes : -1,
        receivedLsn: slot.restart_lsn,
        completedBases: bases.filter((b) => b.state === 'completed').length,
        lastDrill: drills[0]?.state ?? null,
        lastPassedDrillAt: (() => {
          const ok = drills.find((d) => d.state === 'completed');
          return ok ? Date.parse(ok.started_at) : 0;
        })(),
        notStreamingSince: streaming ? 0 : this.stats.notStreamingSince || Date.now(),
      };
    } catch (e) {
      this.log.warn({ err: e }, 'point-in-time recovery: could not refresh status');
    }
  }

  async bases(): Promise<BaseBackup[]> {
    if (!existsSync(this.baseDir)) return [];
    const out: BaseBackup[] = [];
    for (const id of await readdir(this.baseDir)) {
      if (!ID_RE.test(id)) continue;
      try {
        out.push(JSON.parse(await readFile(path.join(this.baseDir, id, 'status.json'), 'utf8')));
      } catch {
        /* being written or damaged */
      }
    }
    return out.sort((a, b) => (a.id < b.id ? 1 : -1));
  }

  async recoveries(): Promise<Recovery[]> {
    if (!existsSync(this.recoveriesDir)) return [];
    const out: Recovery[] = [];
    for (const f of await readdir(this.recoveriesDir)) {
      if (!f.endsWith('.json')) continue;
      try {
        out.push(JSON.parse(await readFile(path.join(this.recoveriesDir, f), 'utf8')));
      } catch {
        /* skip */
      }
    }
    return out.sort((a, b) => (a.id < b.id ? 1 : -1));
  }

  async recovery(id: string): Promise<Recovery> {
    if (!ID_RE.test(id)) throw new ApiError(404, 'Recovery not found', 'recovery_not_found');
    try {
      return JSON.parse(await readFile(path.join(this.recoveriesDir, `${id}.json`), 'utf8'));
    } catch {
      throw new ApiError(404, 'Recovery not found', 'recovery_not_found');
    }
  }

  private async saveRecovery(r: Recovery) {
    await mkdir(this.recoveriesDir, { recursive: true, mode: 0o700 });
    await writeJsonAtomic(path.join(this.recoveriesDir, `${r.id}.json`), r);
  }

  /** The span of time recovery can currently reach. */
  async window(): Promise<{ from: string | null; to: string | null }> {
    const ready = (await this.bases()).filter((b) => b.state === 'completed' && b.consistent_at);
    const oldest = ready.at(-1);
    const stream = await this.streamState();
    return { from: oldest?.consistent_at ?? null, to: oldest ? (stream?.last_wal_at ?? null) : null };
  }

  async points(limit = 100): Promise<RecoveryPoint[]> {
    const r = await this.db.query(
      `SELECT id::int, name, ${isoUs('created_at')} AS created_at, lsn::text, created_by FROM bauta.recovery_points
        WHERE name NOT LIKE '${MARKER_PREFIX}%' ORDER BY recovery_points.created_at DESC LIMIT $1`,
      [limit],
    );
    return r.rows;
  }

  async createPoint(name: string, by: string | null): Promise<RecoveryPoint> {
    const clean = name.trim();
    if (!clean || clean.length > 200 || clean.startsWith('__'))
      throw new ApiError(400, 'name must be 1-200 characters and not start with __');
    const r = await this.db.query(
      `INSERT INTO bauta.recovery_points (name, created_by) VALUES ($1, $2)
       RETURNING id::int, name, ${isoUs('created_at')} AS created_at, lsn::text, created_by`,
      [clean, by],
    );
    return r.rows[0];
  }

  // ------------------------------------------------------------------ base backups

  private async exclusive<T>(op: 'base' | 'recover' | 'drill', id: string, fn: () => Promise<T>): Promise<T> {
    const client = await this.db.pool.connect();
    try {
      const got = (await client.query(`SELECT pg_try_advisory_lock($1) AS ok`, [BASE_LOCK])).rows[0].ok;
      if (!got) throw new ApiError(409, 'Another point-in-time recovery operation is running', 'pitr_busy');
      this.current = { op, id, started_at: new Date().toISOString() };
      try {
        return await fn();
      } finally {
        this.current = null;
        await client.query(`SELECT pg_advisory_unlock($1)`, [BASE_LOCK]).catch(() => {});
        await this.refreshStats();
      }
    } finally {
      client.release();
    }
  }

  private async segmentSize(): Promise<number> {
    const r = await this.db
      .query(`SELECT setting::bigint * (CASE unit WHEN 'B' THEN 1 WHEN 'kB' THEN 1024 WHEN 'MB' THEN 1048576 ELSE 1 END) AS bytes
                                     FROM pg_settings WHERE name = 'wal_segment_size'`);
    return Number(r.rows[0]?.bytes ?? 16 * 1024 * 1024);
  }

  /** Check that WAL streaming is running; base backups and recoveries depend on it. */
  async requireStreaming() {
    const slot = await this.slot();
    if (!slot.active)
      throw new ApiError(
        409,
        `WAL streaming is not running (replication slot ${this.cfg.backups.pitr.slot} is ${slot.exists ? 'inactive' : 'missing'}). ${
          (await this.streamState())?.error ?? 'Check the server logs.'
        }`,
        'pitr_not_streaming',
      );
  }

  async createBase(kind: BaseBackup['kind'] = 'manual', id = newId()): Promise<BaseBackup> {
    this.requireEnabled();
    await this.requireStreaming();
    return this.exclusive('base', id, () => this.createBaseLocked(kind, id));
  }

  private async createBaseLocked(kind: BaseBackup['kind'], id: string): Promise<BaseBackup> {
    const folder = path.join(this.baseDir, id);
    await mkdir(folder, { recursive: true, mode: 0o700 });
    const enc = await this.encryptionKey();
    const startLsn = (await this.db.query(`SELECT pg_current_wal_lsn()::text AS l`)).rows[0].l as string;
    const status: BaseBackup = {
      id,
      kind,
      state: 'running',
      started_at: new Date().toISOString(),
      start_lsn: startLsn,
      wal_segment_size: await this.segmentSize(),
      encryption: enc ? { algorithm: 'aes-256-gcm', kdf: KDF, salt: enc.salt } : null,
    };
    const save = () => writeJsonAtomic(path.join(folder, 'status.json'), status);
    await save();
    try {
      const fileName = enc ? 'base.tar.gz.enc' : 'base.tar.gz';
      const d = digest();
      const out = createWriteStream(path.join(folder, fileName), { mode: 0o600 });
      const head = new PassThrough();
      const done = enc ? pipeline(head, encryptStream(enc.key), d.stream, out) : pipeline(head, d.stream, out);
      const r = await run(
        this.bin('pg_basebackup'),
        [
          '--pgdata=-',
          '--format=tar',
          '--gzip',
          '--wal-method=none',
          '--checkpoint=fast',
          '--no-password',
          `--label=bauta-${id}`,
        ],
        this.replEnv(),
        { stdout: head as Writable },
      );
      await done;
      if (r.code !== 0) throw new Error(`pg_basebackup failed: ${r.stderr.trim().slice(0, 1000)}`);
      const after = await this.db.query(
        `SELECT pg_current_wal_lsn()::text AS l, clock_timestamp() AS t, current_setting('server_version') AS v`,
      );
      status.end_lsn = after.rows[0].l;
      status.consistent_at = new Date(after.rows[0].t).toISOString();
      status.postgres_version = after.rows[0].v;
      status.file = { name: fileName, ...d.result() };
      status.state = 'completed';
      status.finished_at = new Date().toISOString();
      await save();
      this.log.info({ id, bytes: status.file.bytes }, 'point-in-time recovery: base backup completed');
    } catch (e) {
      status.state = 'failed';
      status.error = (e as Error).message.slice(0, 2000);
      status.finished_at = new Date().toISOString();
      await rm(path.join(folder, 'base.tar.gz'), { force: true });
      await rm(path.join(folder, 'base.tar.gz.enc'), { force: true });
      await save();
      this.log.error({ err: e, id }, 'point-in-time recovery: base backup failed');
    }
    return status;
  }

  async removeBase(id: string) {
    if (!ID_RE.test(id) || !existsSync(path.join(this.baseDir, id)))
      throw new ApiError(404, 'Base backup not found', 'base_not_found');
    if (this.current?.id === id) throw new ApiError(409, 'This base backup is in use', 'pitr_busy');
    await rm(path.join(this.baseDir, id), { recursive: true, force: true });
  }

  /** The base backup schedule changed (a runtime setting): work out the next one again. */
  reschedule() {
    this.nextBase = undefined;
  }

  async nextBaseAt(): Promise<Date | null> {
    if (!this.enabled) return null;
    if (!this.nextBase) {
      const last = (await this.bases()).find((b) => b.kind === 'scheduled' && b.state === 'completed');
      // Without any base backup, recovery is impossible: take the first one right away.
      if (!(await this.bases()).some((b) => b.state === 'completed')) this.nextBase = new Date();
      else
        this.nextBase = nextRun(
          parseCron(this.cfg.backups.pitr.baseSchedule),
          last ? new Date(last.started_at) : new Date(),
        );
    }
    return this.nextBase;
  }

  /**
   * When the next scheduled drill is due (M2.2): PITR_DRILL_SCHEDULE after the last drill that ran
   * on the schedule, or now when none has; null without a schedule or a base backup to drill from.
   */
  async nextDrillAt(): Promise<Date | null> {
    const sched = this.cfg.backups.pitr.drillSchedule;
    if (!this.enabled || !sched) return null;
    if (!(await this.bases()).some((b) => b.state === 'completed')) return null;
    const last = (await this.recoveries()).find((r) => r.kind === 'drill' && r.scheduled);
    return last ? nextRun(parseCron(sched), new Date(last.started_at)) : new Date();
  }

  private async scheduledDrill() {
    const due = await this.nextDrillAt();
    if (!due || Date.now() < due.getTime() || this.current) return;
    if (!(await this.slot()).active) return;
    const { done } = await this.startDrill(newId(), { scheduled: true }).catch((e) => {
      if ((e as ApiError).code !== 'pitr_busy') this.log.error({ err: e }, 'scheduled recovery drill could not start');
      return { done: null };
    });
    if (!done) return;
    void done
      .then((d) => {
        if (d.state !== 'completed')
          this.log.warn({ id: d.id, state: d.state, error: d.error }, 'scheduled recovery drill did not pass');
      })
      .catch(() => {});
  }

  private async scheduledBase() {
    const due = await this.nextBaseAt();
    if (!due || Date.now() < due.getTime() || this.current) return;
    if (!(await this.slot()).active) return; // wait for streaming
    this.nextBase = nextRun(parseCron(this.cfg.backups.pitr.baseSchedule), new Date());
    const recent = (await this.bases()).find((b) => b.state !== 'failed');
    if (recent && Date.parse(recent.started_at) >= due.getTime() - 60_000) return; // another server took it
    await this.createBase('scheduled').catch((e) => {
      if ((e as ApiError).code !== 'pitr_busy') this.log.error({ err: e }, 'scheduled base backup failed');
    });
  }

  /**
   * Keep every base backup inside the retention window plus the newest one before it (it is the
   * starting point for the oldest recoverable moment), and the WAL those need.
   */
  async prune(now = Date.now()): Promise<{ bases: string[]; wal: number }> {
    const cutoff = now - this.cfg.backups.pitr.retentionDays * 86_400_000;
    const all = await this.bases();
    const completed = all.filter((b) => b.state === 'completed' && b.consistent_at);
    const keep = new Set<string>();
    for (const b of completed) {
      keep.add(b.id);
      if (Date.parse(b.consistent_at!) < cutoff) break; // the newest one before the window
    }
    const removed: string[] = [];
    for (const b of all) {
      if (keep.has(b.id) || b.state === 'running') continue;
      if (b.state === 'failed' && now - Date.parse(b.started_at) < 86_400_000) continue;
      await rm(path.join(this.baseDir, b.id), { recursive: true, force: true });
      removed.push(b.id);
    }
    let wal = 0;
    const walRemoved: string[] = [];
    const kept = completed.filter((b) => keep.has(b.id));
    if (kept.length) {
      const size = kept[0].wal_segment_size;
      const min = kept.reduce(
        (m, b) => {
          const s = lsnSegment(b.start_lsn, size);
          return s < m ? s : m;
        },
        lsnSegment(kept[0].start_lsn, size),
      );
      for (const f of await readdir(this.walDir)) {
        const name = f.replace(/\.gz(\.enc)?$/, '');
        if (SEGMENT_RE.test(name) && segmentNumber(name, size) < min) {
          await rm(path.join(this.walDir, f), { force: true });
          walRemoved.push(f);
          wal++;
        }
      }
    }
    // Off-site follows local retention; it is never emptied for any other reason.
    if (this.offsite && (removed.length || walRemoved.length))
      await this.offsite
        .removed(removed, walRemoved)
        .catch((e) => this.log.warn({ err: e }, 'point-in-time recovery: off-site retention failed'));
    return { bases: removed, wal };
  }

  // ------------------------------------------------------------------ recovery

  /** Write a marker row and wait until its WAL has been received, so the archive reaches past `target`. */
  private async markAndWait(label: string, timeoutMs = 30_000): Promise<{ id: number; at: Date; lsn: string }> {
    const r = await this.db.query(
      `INSERT INTO bauta.recovery_points (name) VALUES ($1) RETURNING id::int, created_at`,
      [`${MARKER_PREFIX}${label}`],
    );
    const lsn = (await this.db.query(`SELECT pg_current_wal_lsn()::text AS l`)).rows[0].l as string;
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const s = await this.slot();
      if (s.restart_lsn && parseLsn(s.restart_lsn) >= parseLsn(lsn)) break;
      if (Date.now() > deadline)
        throw new Error('The WAL was not received in time: is WAL streaming running? See the PITR status.');
      await sleep(200);
    }
    return { id: r.rows[0].id, at: new Date(r.rows[0].created_at), lsn };
  }

  /**
   * Prepare a PostgreSQL data directory that recovers to `target` and stops there.
   * Nothing running is touched: start PostgreSQL on the directory, check it, then switch over.
   */
  async prepare(opts: {
    target?: Date | string;
    pointId?: number;
    directory?: string;
    id?: string;
  }): Promise<Recovery> {
    return (await this.startPrepare(opts)).done;
  }

  /** The recovery target from a time (kept to the microsecond) or a restore point; must be in the past. */
  private async resolveTarget(opts: { target?: Date | string; pointId?: number }) {
    let targetIso: string | undefined;
    if (typeof opts.target === 'string') {
      // PostgreSQL parses it, so every precision and offset it accepts is kept exactly.
      const r = await this.db.query(`SELECT ${isoUs('$1::timestamptz')} AS t`, [opts.target]).catch(() => null);
      if (!r) throw new ApiError(400, 'target_time is not a valid time');
      targetIso = r.rows[0].t as string;
    } else if (opts.target) targetIso = opts.target.toISOString();
    let target = targetIso ? new Date(targetIso) : undefined;
    let point: Recovery['point'];
    if (opts.pointId !== undefined) {
      const p = await this.db.query(
        `SELECT id::int, name, ${isoUs('created_at')} AS at FROM bauta.recovery_points WHERE id = $1`,
        [opts.pointId],
      );
      if (!p.rowCount) throw new ApiError(404, 'Restore point not found', 'point_not_found');
      point = { id: p.rows[0].id, name: p.rows[0].name };
      targetIso = p.rows[0].at as string;
      target = new Date(targetIso);
    }
    if (!target || !targetIso || Number.isNaN(target.getTime()))
      throw new ApiError(400, 'target_time or point_id is required');
    const now = new Date((await this.db.query(`SELECT clock_timestamp() AS t`)).rows[0].t);
    if (target >= now) throw new ApiError(400, 'target_time must be in the past', 'target_in_future');
    return { target, targetIso, point };
  }

  /** Validates the request (errors are thrown here), then runs the recovery; `done` settles when it finishes. */
  async startPrepare(opts: {
    /** A Date, or an ISO 8601 string with a time zone (kept to the microsecond). */
    target?: Date | string;
    pointId?: number;
    directory?: string;
    id?: string;
  }): Promise<{ id: string; done: Promise<Recovery> }> {
    this.requireEnabled();
    const { target, targetIso, point } = await this.resolveTarget(opts);
    const base = await this.baseFor(target);
    const id = opts.id ?? newId();
    const directory = path.resolve(opts.directory ?? path.join(this.root, 'recovered', id));
    if (existsSync(directory) && (await readdir(directory)).length)
      throw new ApiError(409, `${directory} already exists and is not empty`, 'directory_exists');
    await this.requireStreaming();
    // Recorded before the id is returned, so it can be looked up at once.
    const rec: Recovery = {
      id,
      kind: 'prepare',
      state: 'running',
      target_time: targetIso!,
      ...(point && { point }),
      base: base.id,
      directory,
      started_at: new Date().toISOString(),
      details: [],
    };
    await this.saveRecovery(rec);
    const done = this.exclusive('recover', id, async () => {
      const started = Date.now();
      try {
        await this.build(rec, base, directory, false);
        rec.state = 'completed';
        rec.details.push(
          `Start PostgreSQL ${base.postgres_version?.split(' ')[0] ?? ''} on ${directory}: it replays to ${rec.target_time} and opens. See RECOVERY.md in that folder.`,
        );
      } catch (e) {
        rec.state = 'failed';
        rec.error = (e as Error).message.slice(0, 2000);
        await rm(directory, { recursive: true, force: true }).catch(() => {});
      }
      rec.finished_at = new Date().toISOString();
      rec.duration_ms = Date.now() - started;
      await this.saveRecovery(rec);
      return rec;
    }).catch(async (e: unknown) => {
      // Never started (e.g. another server was busy): don't leave the record "running".
      rec.state = 'failed';
      rec.error = (e as Error).message;
      rec.finished_at = new Date().toISOString();
      await this.saveRecovery(rec).catch(() => {});
      throw e;
    });
    return { id, done };
  }

  /** The newest base backup that finished before `target`. */
  private async baseFor(target: Date): Promise<BaseBackup> {
    // A base backup or WAL that is only off-site (the local archive was lost) is fetched back first.
    this.lastFetch = null;
    if (this.offsite) {
      const got = await this.offsite.fetchMissing();
      if (got.wal || got.bases.length || got.key) {
        this.lastFetch = got;
        this.log.warn(got, 'point-in-time recovery: fetched missing archive files from off-site');
      }
    }
    const ready = (await this.bases()).filter((b) => b.state === 'completed' && b.consistent_at);
    const base = ready.find((b) => Date.parse(b.consistent_at!) < target.getTime());
    if (!base) {
      const w = await this.window();
      throw new ApiError(
        409,
        w.from
          ? `No base backup finished before ${target.toISOString()}: the earliest recoverable moment is ${w.from}`
          : 'There is no completed base backup yet: take one first',
        'pitr_out_of_window',
      );
    }
    return base;
  }

  /** Extract the base backup, copy the WAL it needs, and configure the recovery target. */
  private async build(rec: Recovery, base: BaseBackup, directory: string, drill: boolean) {
    await this.markAndWait(`after ${rec.id}`);
    await mkdir(directory, { recursive: true, mode: 0o700 });
    await chmod(directory, 0o700);

    if (this.lastFetch)
      rec.details.push(
        `Fetched from off-site first: ${this.lastFetch.bases.length} base backup(s), ${this.lastFetch.wal} WAL file(s)${this.lastFetch.key ? ', the key salt' : ''}`,
      );
    // 1. The base backup.
    const file = path.join(this.baseDir, base.id, base.file!.name);
    const d = digest();
    const src = createReadStream(file);
    const plain = new PassThrough();
    const reading = base.encryption
      ? pipeline(src, d.stream, decryptStream(await this.keyForSalt(base.encryption.salt)), plain)
      : pipeline(src, d.stream, plain);
    const r = await run('tar', ['-xzf', '-', '-C', directory], { PATH: process.env.PATH }, { stdin: plain });
    await reading;
    if (r.code !== 0) throw new Error(`Extracting the base backup failed: ${r.stderr.trim().slice(0, 500)}`);
    if (d.result().sha256 !== base.file!.sha256) throw new Error('The base backup does not match its checksum');
    rec.details.push(`Base backup ${base.id} (consistent at ${base.consistent_at}) extracted and checksum verified`);

    // 2. Every WAL segment from the base backup's start, from the archive and the live stream folder.
    const size = base.wal_segment_size;
    const first = lsnSegment(base.start_lsn, size);
    const walOut = path.join(directory, 'bauta_wal');
    await mkdir(walOut, { mode: 0o700 });
    const have = new Map<string, () => Promise<void>>();
    for (const f of await readdir(this.walDir)) {
      const m = ARCHIVED_RE.exec(f);
      if (!m) continue;
      const name = m[1];
      if (SEGMENT_RE.test(name) && segmentNumber(name, size) < first) continue;
      have.set(name, async () => pipeline(await this.openArchived(f), createWriteStream(path.join(walOut, name))));
    }
    for (const f of await readdir(this.streamDir)) {
      const name = f.replace(/\.partial$/, '');
      if (!SEGMENT_RE.test(name) && !HISTORY_RE.test(name)) continue;
      if (SEGMENT_RE.test(name) && segmentNumber(name, size) < first) continue;
      // A completed segment beats the partial copy of the same segment; the stream copy beats nothing.
      if (have.has(name) && f.endsWith('.partial')) continue;
      if (!have.has(name) || !f.endsWith('.partial'))
        have.set(name, () => copyFile(path.join(this.streamDir, f), path.join(walOut, name)));
    }
    const segments = [...have.keys()].filter((n) => SEGMENT_RE.test(n)).sort();
    const numbers = [...new Set(segments.map((n) => segmentNumber(n, size)))].sort((a, b) => (a < b ? -1 : 1));
    if (!numbers.length || numbers[0] !== first)
      throw new Error('The WAL archive does not reach back to the base backup: recovery is not possible from it');
    for (let i = 1; i < numbers.length; i++) {
      if (numbers[i] !== numbers[i - 1] + 1n)
        throw new Error(
          `The WAL archive has a gap after segment ${numbers[i - 1].toString(16)}: cannot replay past it`,
        );
    }
    for (const copy of have.values()) await copy();
    rec.wal_segments = segments.length;
    rec.details.push(`${segments.length} WAL segments copied, without gaps`);

    // 3. Recovery settings: replay from bauta_wal (relative to the data directory) and stop at the target.
    for (const f of ['standby.signal', 'postmaster.pid', 'postmaster.opts'])
      await rm(path.join(directory, f), { force: true });
    await writeFile(path.join(directory, 'recovery.signal'), '');
    if (!existsSync(path.join(directory, 'postgresql.conf'))) {
      await writeFile(
        path.join(directory, 'postgresql.conf'),
        "# Created by BautaBase: the source server keeps its configuration outside the data directory.\nlisten_addresses = 'localhost'\n",
      );
      rec.details.push('The source keeps postgresql.conf outside its data directory: a minimal one was written');
    }
    if (!existsSync(path.join(directory, 'pg_hba.conf'))) {
      await writeFile(
        path.join(directory, 'pg_hba.conf'),
        'local all all scram-sha-256\nhost all all all scram-sha-256\n',
      );
    }
    await appendFile(
      path.join(directory, 'postgresql.auto.conf'),
      [
        '',
        `# Added by BautaBase point-in-time recovery ${rec.id}`,
        `restore_command = 'test -f "bauta_wal/%f" && cp "bauta_wal/%f" "%p"'`,
        `recovery_target_time = '${pgRecoveryTime(rec.target_time)}'`,
        `recovery_target_action = 'promote'`,
        '',
      ].join('\n'),
    );
    if (!drill) {
      await writeFile(path.join(directory, 'RECOVERY.md'), recoveryGuide(rec, base));
    }
  }

  /**
   * Recovery drill: write two marker rows a moment apart, recover to the moment between them
   * into a temporary directory, start PostgreSQL on it, and check that exactly the first marker
   * is there. Measures the recovery time. Needs PostgreSQL server binaries of the same version.
   */
  async drill(id = newId()): Promise<Recovery> {
    return (await this.startDrill(id)).done;
  }

  async startDrill(id = newId(), opts: { scheduled?: boolean } = {}): Promise<{ id: string; done: Promise<Recovery> }> {
    this.requireEnabled();
    await this.requireStreaming();
    const target0 = new Date();
    const base = await this.baseFor(target0);
    const rec: Recovery = {
      id,
      kind: 'drill',
      ...(opts.scheduled && { scheduled: true }),
      state: 'running',
      target_time: target0.toISOString(),
      base: base.id,
      started_at: new Date().toISOString(),
      details: [],
    };
    await this.saveRecovery(rec);
    const done = this.exclusive('drill', id, async () => {
      const started = Date.now();
      const work = path.join(this.root, 'drills', id);
      const directory = path.join(work, 'data');
      let stopServer: (() => Promise<void>) | null = null;
      const cleanups: (() => Promise<void>)[] = [];
      try {
        const before = await this.db.query(`INSERT INTO bauta.recovery_points (name) VALUES ($1) RETURNING id::int`, [
          `${MARKER_PREFIX}drill ${id} before`,
        ]);
        const target = (await this.db.query(`SELECT ${isoUs('clock_timestamp()')} AS t`)).rows[0].t as string;
        await sleep(50);
        const after = await this.db.query(`INSERT INTO bauta.recovery_points (name) VALUES ($1) RETURNING id::int`, [
          `${MARKER_PREFIX}drill ${id} after`,
        ]);
        rec.target_time = target;
        await this.build(rec, base, directory, true);

        const server = await this.serverBinaries(base.postgres_version ?? '');
        if (typeof server === 'string') {
          rec.state = 'skipped';
          rec.details.push(`The recovered directory was prepared, but not started: ${server}`);
        } else {
          const replayStart = Date.now();
          const started = await this.startRecovered(server, directory, work, cleanups);
          stopServer = started.stop;
          const c = started.client;
          try {
            // Promotion follows reaching the target; wait for it.
            await this.waitPromoted(c);
            const ids = (
              await c.query(`SELECT id::int FROM bauta.recovery_points WHERE id = ANY($1::bigint[])`, [
                [before.rows[0].id, after.rows[0].id],
              ])
            ).rows.map((x) => x.id);
            if (!ids.includes(before.rows[0].id))
              throw new Error('A change made before the target time is missing from the recovered database');
            if (ids.includes(after.rows[0].id))
              throw new Error('A change made after the target time is present: recovery did not stop at the target');
            const tables = await c.query(
              `SELECT count(*)::int AS n FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
                WHERE c.relkind = 'r' AND n.nspname NOT IN ('pg_catalog', 'information_schema')`,
            );
            rec.details.push(
              `Recovered PostgreSQL started and reached ${rec.target_time} in ${((Date.now() - replayStart) / 1000).toFixed(1)} s (${tables.rows[0].n} tables)`,
              'A change made just before the target is present, and one made 50 ms after it is not: recovery is exact',
            );
          } finally {
            await c.end().catch(() => {});
          }
          rec.state = 'completed';
        }
        await this.db.query(`DELETE FROM bauta.recovery_points WHERE id = ANY($1::bigint[])`, [
          [before.rows[0].id, after.rows[0].id],
        ]);
      } catch (e) {
        rec.state = 'failed';
        rec.error = (e as Error).message.slice(0, 2000);
      } finally {
        if (stopServer) await stopServer().catch(() => {});
        await rm(work, { recursive: true, force: true }).catch(() => {});
        for (const c of cleanups) await c().catch(() => {});
      }
      rec.finished_at = new Date().toISOString();
      rec.duration_ms = Date.now() - started;
      await this.saveRecovery(rec);
      return rec;
    }).catch(async (e: unknown) => {
      // Never started (e.g. another server was busy): don't leave the record "running".
      rec.state = 'failed';
      rec.error = (e as Error).message;
      rec.finished_at = new Date().toISOString();
      await this.saveRecovery(rec).catch(() => {});
      throw e;
    });
    return { id, done };
  }

  /**
   * Start PostgreSQL on a recovered directory: a private socket folder and no TCP, so trust
   * authentication is safe. Resolves once it accepts connections (it may still be replaying).
   */
  private async startRecovered(
    server: { pgCtl: string },
    directory: string,
    work: string,
    cleanups: (() => Promise<void>)[],
  ): Promise<{
    client: pg.Client;
    stop: () => Promise<void>;
    socket: string;
    port: number;
    user: string;
    database: string;
  }> {
    // Socket paths are limited to 107 bytes, so the socket gets its own short folder.
    const sock = await mkdtemp(path.join(os.tmpdir(), 'stp-'));
    cleanups.push(() => rm(sock, { recursive: true, force: true }));
    await writeFile(path.join(directory, 'pg_hba.conf'), 'local all all trust\n');
    const port = await freePort();
    const opts = [
      `-p ${port}`,
      `-c listen_addresses=''`,
      `-c unix_socket_directories='${sock}'`,
      '-c archive_mode=off',
      '-c hot_standby=off',
      '-c shared_buffers=32MB',
      `-c shared_preload_libraries=''`,
    ].join(' ');
    const log = path.join(work, 'postgres.log');
    const r = await run(server.pgCtl, ['-D', directory, '-l', log, '-w', '-t', '300', '-o', opts, 'start'], {
      PATH: process.env.PATH,
    });
    if (r.code !== 0) {
      const tail = (await readFile(log, 'utf8').catch(() => '')).trim().split('\n').slice(-6).join(' | ');
      throw new Error(`The recovered PostgreSQL did not start: ${tail || r.stderr.trim()}`);
    }
    const stop = async () => {
      await run(server.pgCtl, ['-D', directory, '-m', 'immediate', '-w', 'stop'], { PATH: process.env.PATH });
    };
    const u = new URL(this.cfg.databaseUrl);
    const user = decodeURIComponent(u.username) || 'postgres';
    const database = decodeURIComponent(u.pathname.slice(1));
    try {
      const client = await connectWhenReady({ host: sock, port, user, database });
      return { client, stop, socket: sock, port, user, database };
    } catch (e) {
      await stop().catch(() => {});
      throw e;
    }
  }

  /** Wait for the recovered server to reach its target and promote. */
  private async waitPromoted(c: pg.Client) {
    for (let i = 0; i < 3000; i++) {
      if (!(await c.query(`SELECT pg_is_in_recovery() AS r`)).rows[0].r) return;
      await sleep(100);
    }
    throw new Error('The recovered database did not finish recovery');
  }

  /**
   * One-click restore to a point in time (gap batch 9): recover into a temporary directory, start
   * PostgreSQL on it, dump the project database at the target, and restore that dump like a
   * backup, into a new database or in place (after a safety backup, in one transaction). Stored
   * files are not rewound. Needs PostgreSQL server binaries of the same major version, as drills do.
   */
  async startRestore(
    opts: {
      target?: Date | string;
      pointId?: number;
      mode: 'new_database' | 'in_place';
      database?: string;
      id?: string;
    },
    backups: BackupService,
  ): Promise<{ id: string; done: Promise<Recovery> }> {
    this.requireEnabled();
    const { target, targetIso, point } = await this.resolveTarget(opts);
    const base = await this.baseFor(target);
    const server = await this.serverBinaries(base.postgres_version ?? '');
    if (typeof server === 'string')
      throw new ApiError(
        409,
        `A restore runs the recovered database to copy it, but ${server}. Choose “Prepare a folder and switch over by hand” instead.`,
        'pitr_restore_unavailable',
      );
    const pgDump = await backups.dumpTool();
    await this.requireStreaming();
    const id = opts.id ?? newId();
    const rec: Recovery = {
      id,
      kind: 'restore',
      state: 'running',
      target_time: targetIso,
      ...(point && { point }),
      base: base.id,
      mode: opts.mode,
      ...(opts.database && { database: opts.database }),
      started_at: new Date().toISOString(),
      details: [],
    };
    await this.saveRecovery(rec);
    const done = this.exclusive('recover', id, async () => {
      const started = Date.now();
      const work = path.join(this.root, 'restores', id);
      const directory = path.join(work, 'data');
      const dump = path.join(work, 'database.dump');
      let stopServer: (() => Promise<void>) | null = null;
      const cleanups: (() => Promise<void>)[] = [];
      try {
        await this.build(rec, base, directory, true);
        const replayStart = Date.now();
        const pg0 = await this.startRecovered(server, directory, work, cleanups);
        stopServer = pg0.stop;
        try {
          await this.waitPromoted(pg0.client);
        } finally {
          await pg0.client.end().catch(() => {});
        }
        rec.details.push(`Recovered to ${rec.target_time} in ${((Date.now() - replayStart) / 1000).toFixed(1)} s`);
        const env: NodeJS.ProcessEnv = {
          PATH: process.env.PATH,
          PGHOST: pg0.socket,
          PGPORT: String(pg0.port),
          PGUSER: pg0.user,
          PGDATABASE: pg0.database,
          PGAPPNAME: 'bauta-pitr-restore',
        };
        const out = createWriteStream(dump, { mode: 0o600 });
        const r = await run(pgDump, ['--format=custom', '--compress=6', '--no-owner'], env, { stdout: out });
        if (r.code !== 0)
          throw new Error(`pg_dump of the recovered database failed: ${r.stderr.trim().slice(0, 1000)}`);
        await stopServer();
        stopServer = null;
        rec.details.push('The recovered database was dumped');
        const restored = await backups.restoreDump(dump, { mode: opts.mode, database: opts.database, label: id });
        rec.database = restored.database;
        if (restored.safety_backup) rec.safety_backup = restored.safety_backup;
        rec.details.push(
          opts.mode === 'in_place'
            ? `${restored.database} now holds the data as of ${rec.target_time} (safety backup ${restored.safety_backup} taken first). Stored files were not changed.`
            : `Restored into the new database ${restored.database}${restored.errors ? ` (${restored.errors} statements reported errors and were skipped)` : ''}`,
        );
        rec.state = 'completed';
      } catch (e) {
        rec.state = 'failed';
        rec.error = (e as Error).message.slice(0, 2000);
      } finally {
        if (stopServer) await stopServer().catch(() => {});
        await rm(work, { recursive: true, force: true }).catch(() => {});
        for (const c of cleanups) await c().catch(() => {});
      }
      rec.finished_at = new Date().toISOString();
      rec.duration_ms = Date.now() - started;
      await this.saveRecovery(rec);
      return rec;
    }).catch(async (e: unknown) => {
      rec.state = 'failed';
      rec.error = (e as Error).message;
      rec.finished_at = new Date().toISOString();
      await this.saveRecovery(rec).catch(() => {});
      throw e;
    });
    return { id, done };
  }

  /** pg_ctl of the same major version as the source, or the reason a drill can't start one. */
  private async serverBinaries(version: string): Promise<{ pgCtl: string } | string> {
    const major = /^(\d+)/.exec(version)?.[1];
    if (!major) return 'the base backup does not record its PostgreSQL version';
    if (process.getuid?.() === 0) return 'PostgreSQL refuses to run as root, and this server runs as root';
    const dirs = [
      this.cfg.backups.pgBinDir,
      `/usr/lib/postgresql/${major}/bin`,
      `/usr/local/pgsql/bin`,
      `/opt/homebrew/opt/postgresql@${major}/bin`,
      ...(process.env.PATH ?? '').split(':'),
    ].filter((d): d is string => Boolean(d));
    for (const dir of dirs) {
      const postgres = path.join(dir, 'postgres');
      const pgCtl = path.join(dir, 'pg_ctl');
      if (!existsSync(postgres) || !existsSync(pgCtl)) continue;
      const out = await new Promise<string>((resolve) => {
        const c = spawn(postgres, ['--version']);
        let s = '';
        c.stdout.on('data', (b) => (s += b));
        c.on('error', () => resolve(''));
        c.on('close', () => resolve(s));
      });
      if (/(\d+)/.exec(out.replace(/^[^\d]*/, ''))?.[1] === major) return { pgCtl };
    }
    return `no PostgreSQL ${major} server binaries (postgres, pg_ctl) were found here; install them or set PG_BIN_DIR to test recoveries automatically`;
  }

  /** Drop the replication slot (when PITR is turned off), so the database server stops keeping WAL for it. */
  async dropSlot() {
    if (this.enabled)
      throw new ApiError(409, 'Turn point-in-time recovery off first (PITR_ENABLED=false)', 'pitr_enabled');
    const s = await this.slot();
    if (!s.exists) throw new ApiError(404, 'There is no replication slot', 'slot_not_found');
    if (s.active) throw new ApiError(409, 'The slot is in use by a running WAL receiver', 'slot_active');
    await this.db.query(`SELECT pg_drop_replication_slot($1)`, [this.cfg.backups.pitr.slot]);
    await this.refreshStats();
  }
}

/**
 * pg_ctl -w returns once the server runs, but with hot_standby off it refuses connections until
 * recovery reaches the target and promotes: retry until it accepts them.
 */
async function connectWhenReady(config: pg.ClientConfig, timeoutMs = 300_000): Promise<pg.Client> {
  const end = Date.now() + timeoutMs;
  for (;;) {
    const c = new pg.Client(config);
    try {
      await c.connect();
      return c;
    } catch (e) {
      await c.end().catch(() => {});
      if (Date.now() > end || !/starting up|not accepting connections|shutting down/.test((e as Error).message))
        throw e;
      await sleep(200);
    }
  }
}

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = createServer();
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const port = (srv.address() as { port: number }).port;
      srv.close(() => resolve(port));
    });
  });
}

function recoveryGuide(rec: Recovery, base: BaseBackup): string {
  const major = /^(\d+)/.exec(base.postgres_version ?? '')?.[1] ?? '<same major version>';
  return `# Point-in-time recovery ${rec.id}

This folder is a PostgreSQL ${major} data directory that recovers to **${rec.target_time}**${
    rec.point ? ` (just before restore point "${rec.point.name}")` : ''
  } and then opens for writes.

- Base backup: ${base.id} (consistent at ${base.consistent_at})
- WAL segments: ${rec.wal_segments} in \`bauta_wal/\`

## Check it

Start a PostgreSQL ${major} server on this folder, on a spare port (as the user that owns the folder, not root):

\`\`\`bash
pg_ctl -D ${rec.directory} -o "-p 5499" -l recovery.log start
psql -p 5499 -h localhost -U <user> <database>
\`\`\`

It replays the WAL to the target time, then promotes itself. Look at the data.

## Switch over

1. Stop BautaBase (or put it behind a maintenance page) and stop the old PostgreSQL.
2. Either run PostgreSQL on this folder in place of the old data directory (for Docker: copy it into the
   database volume, owned by the postgres user, mode 0700), or keep it where it is and point
   \`DATABASE_URL\` at it.
3. Start BautaBase. Take a new base backup from Studio (Backups → Point-in-time recovery): recovery
   started a new timeline.

Stored files are not part of point-in-time recovery: keep the current \`STORAGE_DIR\`, or restore the
files from the regular backup closest to ${rec.target_time}.
`;
}
