import { open, readdir, stat } from 'node:fs/promises';
import { join } from 'node:path';
import type pg from 'pg';
import type { Database } from '../db/index.js';

/**
 * PostgreSQL's own server log in the logs explorer (service "postgres", gap batch 5): errors,
 * slow statements, connections, checkpoints and autovacuum, next to BautaBase's logs.
 *
 * The log files are read from a directory BautaBase can see (POSTGRES_LOG_DIR: the same machine or a
 * shared volume) or through PostgreSQL itself (pg_ls_logdir and pg_read_binary_file, which need
 * the pg_monitor and pg_read_server_files roles). jsonlog, csvlog and the default stderr format are
 * understood. Where each file has been read up to is kept in bauta.log_sources, and one server
 * reads at a time (an advisory lock), so lines are stored once.
 */

export type PgLogSource = 'off' | 'auto' | 'sql' | 'dir';

export interface PgLogRecord {
  at: Date;
  level: 'debug' | 'info' | 'warn' | 'error';
  event: string;
  role: string | null;
  ip: string | null;
  duration_ms: number | null;
  message: string;
  data: Record<string, unknown>;
}

interface Reader {
  /** Log files, oldest first. */
  list(): Promise<{ name: string; size: number }[]>;
  read(name: string, offset: number, length: number): Promise<Buffer>;
}

const LOCK = 7_310_455_001; // pg_try_advisory_xact_lock key for the collector
const MAX_READ = 2 * 1024 * 1024;

function fsReader(dir: string): Reader {
  return {
    async list() {
      const names = (await readdir(dir)).filter((n) => /\.(json|csv|log)$/.test(n));
      const files = await Promise.all(
        names.map(async (name) => {
          const s = await stat(join(dir, name));
          return { name, size: s.size, mtime: s.mtimeMs };
        }),
      );
      return files.sort((a, b) => a.mtime - b.mtime || a.name.localeCompare(b.name));
    },
    async read(name, offset, length) {
      const fh = await open(join(dir, name), 'r');
      try {
        const buf = Buffer.alloc(length);
        const { bytesRead } = await fh.read(buf, 0, length, offset);
        return buf.subarray(0, bytesRead);
      } finally {
        await fh.close();
      }
    },
  };
}

function sqlReader(c: pg.PoolClient): Reader {
  return {
    async list() {
      const r = await c.query<{ name: string; size: string }>(
        `SELECT name, size FROM pg_ls_logdir() WHERE name ~ '\\.(json|csv|log)$' ORDER BY modification, name`,
      );
      return r.rows.map((x) => ({ name: x.name, size: Number(x.size) }));
    },
    async read(name, offset, length) {
      const r = await c.query<{ b: Buffer | null }>(
        `SELECT pg_read_binary_file(current_setting('log_directory') || '/' || $1, $2, $3, true) AS b`,
        [name, offset, length],
      );
      return r.rows[0]?.b ?? Buffer.alloc(0);
    },
  };
}

// ------------------------------------------------------------------ parsing

const SEVERITY: Record<string, PgLogRecord['level']> = {
  DEBUG1: 'debug',
  DEBUG2: 'debug',
  DEBUG3: 'debug',
  DEBUG4: 'debug',
  DEBUG5: 'debug',
  LOG: 'info',
  INFO: 'info',
  NOTICE: 'info',
  STATEMENT: 'info',
  DETAIL: 'info',
  HINT: 'info',
  CONTEXT: 'info',
  WARNING: 'warn',
  ERROR: 'error',
  FATAL: 'error',
  PANIC: 'error',
};

/**
 * The SQL command a statement line ran (COMMIT, INSERT, CREATE TABLE...), from
 * "statement: …", "execute <name>: …" or "duration: … ms  statement: …". Null for other lines.
 */
export function commandOf(message: string, tag?: string | null): string | null {
  const m =
    /(?:^|\s)(?:statement|execute [^:]*): \s*(?:\/\*[\s\S]*?\*\/\s*)?([A-Za-z]+(?:\s+(?:TABLE|INDEX|VIEW|FUNCTION|SCHEMA|ROLE|POLICY|TRIGGER|TYPE|EXTENSION|SEQUENCE|DATABASE|PREPARED|TRANSACTION|WORK))?)/i.exec(
      message,
    );
  if (m) {
    const c = m[1].toUpperCase().replace(/\s+/g, ' ');
    // END is COMMIT; START TRANSACTION is BEGIN; COMMIT PREPARED stays as it is.
    if (c === 'END' || c === 'COMMIT WORK' || c === 'COMMIT TRANSACTION' || c === 'END WORK' || c === 'END TRANSACTION')
      return 'COMMIT';
    if (c === 'START TRANSACTION' || c === 'BEGIN WORK' || c === 'BEGIN TRANSACTION') return 'BEGIN';
    if (c === 'ROLLBACK WORK' || c === 'ROLLBACK TRANSACTION' || c === 'ABORT') return 'ROLLBACK';
    return c;
  }
  // csvlog / jsonlog also carry the command tag of the statement being run.
  const t = String(tag ?? '')
    .trim()
    .toUpperCase();
  return t && /^[A-Z ]{2,30}$/.test(t) && t !== 'IDLE' && !t.startsWith('IDLE ') && t !== 'AUTHENTICATION' ? t : null;
}

/** The event name and duration of a log message. */
export function classify(severity: string, message: string): { event: string; duration_ms: number | null } {
  const dur = /^duration: ([\d.]+) ms/.exec(message);
  if (dur) return { event: 'postgres.slow_query', duration_ms: Number(dur[1]) };
  // log_statement = 'all' / 'mod' / 'ddl': one line per statement.
  if (/^(statement|execute [^:]*): /.test(message)) return { event: 'postgres.statement', duration_ms: null };
  if (['ERROR', 'FATAL', 'PANIC'].includes(severity)) return { event: 'postgres.error', duration_ms: null };
  if (/^(connection (received|authorized|authenticated)|disconnection:|replication connection)/.test(message)) {
    const s = /session time: (\d+):(\d+):([\d.]+)/.exec(message);
    return {
      event: 'postgres.connection',
      duration_ms: s ? Math.round((Number(s[1]) * 3600 + Number(s[2]) * 60 + Number(s[3])) * 1000) : null,
    };
  }
  if (/^(checkpoint|restartpoint)/.test(message)) return { event: 'postgres.checkpoint', duration_ms: null };
  if (
    /replication slot|logical decoding|starting logical decoding|walsender|WAL sender|walreceiver|started streaming WAL|replication terminated|standby "[^"]*" is now/i.test(
      message,
    )
  )
    return { event: 'postgres.replication', duration_ms: null };
  if (/^automatic (vacuum|analyze|aggressive vacuum)/.test(message))
    return { event: 'postgres.autovacuum', duration_ms: null };
  if (/^(database system|server process|shutting down|received .* shutdown|starting PostgreSQL)/.test(message))
    return { event: 'postgres.lifecycle', duration_ms: null };
  if (severity === 'WARNING') return { event: 'postgres.warning', duration_ms: null };
  return { event: 'postgres.log', duration_ms: null };
}

function record(fields: {
  at: string | undefined;
  severity: string;
  message: string;
  user?: string | null;
  database?: string | null;
  ip?: string | null;
  pid?: number | string | null;
  sqlstate?: string | null;
  detail?: string | null;
  hint?: string | null;
  statement?: string | null;
  context?: string | null;
  application?: string | null;
  backend_type?: string | null;
  command_tag?: string | null;
}): PgLogRecord | null {
  const raw = String(fields.at ?? '').trim();
  let at = new Date(raw.replace(/ (UTC|GMT)$/, 'Z'));
  // Other zone abbreviations (CET...) aren't parsed everywhere: read the time as UTC then.
  if (!Number.isFinite(at.getTime())) at = new Date(`${raw.replace(/ [A-Za-z+\-\d:]+$/, '')}Z`);
  if (!Number.isFinite(at.getTime()) || !fields.message) return null;
  const sev = fields.severity.toUpperCase();
  const { event, duration_ms } = classify(sev, fields.message);
  const data: Record<string, unknown> = { severity: sev };
  for (const k of [
    'database',
    'pid',
    'sqlstate',
    'detail',
    'hint',
    'statement',
    'context',
    'application',
    'backend_type',
  ] as const) {
    const v = fields[k];
    if (v !== null && v !== undefined && v !== '') data[k] = k === 'pid' ? Number(v) : v;
  }
  const command = event === 'postgres.statement' || event === 'postgres.slow_query' ? commandOf(fields.message) : null;
  if (command) data.command = command;
  else if (fields.command_tag && (event === 'postgres.error' || event === 'postgres.slow_query')) {
    const tag = commandOf('', fields.command_tag);
    if (tag) data.command = tag;
  }
  // "10.0.0.5(5432)" (stderr/json) or "10.0.0.5:5432" (csv): the address without the port.
  const ip = fields.ip
    ? String(fields.ip)
        .replace(/\(\d+\)$/, '')
        .replace(/^(\d+\.\d+\.\d+\.\d+):\d+$/, '$1')
    : null;
  return {
    at,
    level: SEVERITY[sev] ?? 'info',
    event,
    role: fields.user || null,
    ip: ip && ip !== '[local]' ? ip : null,
    duration_ms,
    message: fields.message.slice(0, 10_000),
    data,
  };
}

/** One RFC 4180 CSV record per call; returns the fields and where the next record starts. */
function csvRecord(s: string, start: number): { fields: string[]; next: number } | null {
  const fields: string[] = [];
  let i = start;
  let cur = '';
  let quoted = false;
  while (i < s.length) {
    const ch = s[i];
    if (quoted) {
      if (ch === '"') {
        if (s[i + 1] === '"') {
          cur += '"';
          i += 2;
          continue;
        }
        quoted = false;
      } else cur += ch;
    } else if (ch === '"') quoted = true;
    else if (ch === ',') {
      fields.push(cur);
      cur = '';
    } else if (ch === '\n') {
      fields.push(cur);
      return { fields, next: i + 1 };
    } else if (ch !== '\r') cur += ch;
    i++;
  }
  return null; // incomplete: wait for the rest
}

const STDERR =
  /^(\d{4}-\d\d-\d\d \d\d:\d\d:\d\d(?:\.\d+)? ?[A-Z+\-\d:]*) \[(\d+)\](?: (\S*?)@(\S*?))?(?: \S+)? ?(DEBUG\d|LOG|INFO|NOTICE|WARNING|ERROR|FATAL|PANIC|DETAIL|HINT|STATEMENT|CONTEXT):\s+(.*)$/;

/**
 * Parse complete records from a chunk of a log file. Returns them and how many bytes were used;
 * an incomplete last record is left for the next read.
 */
export function parseChunk(name: string, chunk: Buffer): { records: PgLogRecord[]; used: number } {
  const text = chunk.toString('utf8');
  const records: PgLogRecord[] = [];
  const bytes = (n: number) => Buffer.byteLength(text.slice(0, n), 'utf8');
  if (name.endsWith('.csv')) {
    let pos = 0;
    for (;;) {
      const r = csvRecord(text, pos);
      if (!r) break;
      pos = r.next;
      const f = r.fields;
      if (f.length < 14) continue;
      const rec = record({
        at: f[0],
        user: f[1],
        database: f[2],
        pid: f[3],
        ip: f[4],
        severity: f[11],
        sqlstate: f[12],
        message: f[13],
        detail: f[14],
        hint: f[15],
        context: f[18],
        statement: f[19],
        application: f[22],
        backend_type: f[23],
        command_tag: f[7],
      });
      if (rec) records.push(rec);
    }
    return { records, used: bytes(pos) };
  }
  const end = text.lastIndexOf('\n') + 1;
  const lines = text.slice(0, end).split('\n');
  if (name.endsWith('.json')) {
    for (const line of lines) {
      if (!line.trim()) continue;
      let j: Record<string, unknown>;
      try {
        j = JSON.parse(line);
      } catch {
        continue;
      }
      const rec = record({
        at: j.timestamp as string,
        severity: String(j.error_severity ?? 'LOG'),
        message: String(j.message ?? ''),
        user: (j.user as string) ?? null,
        database: (j.dbname as string) ?? null,
        ip: (j.remote_host as string) ?? null,
        pid: (j.pid as number) ?? null,
        sqlstate: (j.state_code as string) ?? null,
        detail: (j.detail as string) ?? null,
        hint: (j.hint as string) ?? null,
        statement: (j.statement as string) ?? null,
        context: (j.context as string) ?? null,
        application: (j.application_name as string) ?? null,
        backend_type: (j.backend_type as string) ?? null,
        command_tag: (j.ps as string) ?? null,
      });
      if (rec) records.push(rec);
    }
    return { records, used: bytes(end) };
  }
  // stderr: "2026-12-17 10:00:00.123 UTC [1234] user@db LOG:  message". DETAIL, HINT and STATEMENT
  // lines (and tab-indented continuations) are attached to the record before them.
  let last: PgLogRecord | null = null;
  for (const line of lines) {
    if (!line) continue;
    const m = STDERR.exec(line);
    if (!m) {
      if (last && /^\s/.test(line)) last.message += `\n${line.trim()}`;
      continue;
    }
    const [, at, pid, user, db, sev, msg] = m;
    if (last && ['DETAIL', 'HINT', 'STATEMENT', 'CONTEXT'].includes(sev)) {
      last.data[sev.toLowerCase() === 'statement' ? 'statement' : sev.toLowerCase()] = msg;
      continue;
    }
    last = record({ at, pid, user: user || null, database: db || null, severity: sev, message: msg });
    if (last) records.push(last);
  }
  return { records, used: bytes(end) };
}

// ------------------------------------------------------------------ the collector

export class PgLogCollector {
  private timer?: NodeJS.Timeout;
  private busy = false;
  /** Why the collector is not reading, when it isn't (shown in Studio). */
  status: { mode: PgLogSource | 'unavailable'; reason?: string; last_read_at?: string; files?: number } = {
    mode: 'off',
  };

  constructor(
    private db: Database,
    private opts: { source: PgLogSource; dir?: string; log?: (msg: string) => void },
  ) {
    this.status = { mode: opts.source };
  }

  start(intervalMs = 10_000) {
    if (this.opts.source === 'off') return;
    this.timer = setInterval(() => void this.tick(), intervalMs);
    this.timer.unref();
    void this.tick();
  }

  stop() {
    if (this.timer) clearInterval(this.timer);
  }

  /** Read what is new in the log files. Returns how many records were stored. */
  async tick(): Promise<number> {
    if (this.busy || this.opts.source === 'off') return 0;
    this.busy = true;
    // The database can be down (an outage, a failover): try again on the next tick.
    const c = await this.db.pool.connect().catch(() => null);
    if (!c) {
      this.busy = false;
      return 0;
    }
    try {
      await c.query('BEGIN');
      if (!(await c.query(`SELECT pg_try_advisory_xact_lock($1) AS ok`, [LOCK])).rows[0].ok) {
        await c.query('ROLLBACK');
        return 0;
      }
      const reader = await this.reader(c);
      if (!reader) {
        await c.query('ROLLBACK');
        return 0;
      }
      const files = await reader.list();
      const offsets = new Map(
        (await c.query<{ name: string; offset: string }>(`SELECT name, "offset" FROM bauta.log_sources`)).rows.map(
          (r) => [r.name, Number(r.offset)],
        ),
      );
      let stored = 0;
      let budget = MAX_READ * 4;
      for (const f of files) {
        let offset = offsets.get(f.name) ?? 0;
        if (f.size < offset) offset = 0; // truncated and reused
        while (offset < f.size && budget > 0) {
          const chunk = await reader.read(f.name, offset, Math.min(MAX_READ, f.size - offset));
          if (!chunk.length) break;
          const { records, used } = parseChunk(f.name, chunk);
          if (records.length) await this.insert(c, records);
          stored += records.length;
          budget -= chunk.length;
          if (used === 0) {
            // One record larger than a read: skip past it so the collector doesn't stall.
            if (chunk.length >= MAX_READ) offset += chunk.length;
            break;
          }
          offset += used;
        }
        await c.query(
          `INSERT INTO bauta.log_sources (name, "offset") VALUES ($1, $2)
           ON CONFLICT (name) DO UPDATE SET "offset" = excluded."offset", updated_at = now()`,
          [f.name, offset],
        );
      }
      // Forget files that are gone.
      await c.query(`DELETE FROM bauta.log_sources WHERE NOT (name = ANY($1))`, [files.map((f) => f.name)]);
      await c.query('COMMIT');
      this.status = { ...this.status, last_read_at: new Date().toISOString(), files: files.length };
      return stored;
    } catch (e) {
      await c.query('ROLLBACK').catch(() => {});
      this.status = { mode: 'unavailable', reason: (e as Error).message };
      this.opts.log?.(`postgres log collector: ${(e as Error).message}`);
      return 0;
    } finally {
      c.release();
      this.busy = false;
    }
  }

  private async reader(c: pg.PoolClient): Promise<Reader | null> {
    const { source, dir } = this.opts;
    if (source === 'dir' || (source === 'auto' && dir)) {
      if (!dir) {
        this.status = { mode: 'unavailable', reason: 'POSTGRES_LOG_DIR is not set' };
        return null;
      }
      this.status = { ...this.status, mode: 'dir' };
      return fsReader(dir);
    }
    // Through PostgreSQL: needs the collector on, and the roles to list and read its files.
    const r = (
      await c.query<{ collector: string; ls: boolean; read: boolean }>(
        `SELECT current_setting('logging_collector') AS collector,
                pg_has_role(current_user, 'pg_monitor', 'USAGE') OR (SELECT rolsuper FROM pg_roles WHERE rolname = current_user) AS ls,
                pg_has_role(current_user, 'pg_read_server_files', 'USAGE') OR (SELECT rolsuper FROM pg_roles WHERE rolname = current_user) AS read`,
      )
    ).rows[0];
    if (r.collector !== 'on') {
      this.status = {
        mode: 'unavailable',
        reason: 'logging_collector is off: turn it on, or set POSTGRES_LOG_DIR to where the log files are',
      };
      return null;
    }
    if (!r.ls || !r.read) {
      this.status = {
        mode: 'unavailable',
        reason: "BautaBase's database role needs pg_monitor and pg_read_server_files to read the server log",
      };
      return null;
    }
    this.status = { ...this.status, mode: 'sql' };
    return sqlReader(c);
  }

  private async insert(c: pg.PoolClient, records: PgLogRecord[]) {
    // One statement per 500 records.
    for (let i = 0; i < records.length; i += 500) {
      const part = records.slice(i, i + 500);
      await c.query(
        `INSERT INTO bauta.logs (at, service, level, event, role, ip, duration_ms, message, data)
         SELECT at, 'postgres', level, event, role, ip, duration_ms, message, data
           FROM jsonb_to_recordset($1::jsonb) AS x(at timestamptz, level text, event text, role text, ip text,
                                                  duration_ms real, message text, data jsonb)`,
        [JSON.stringify(part)],
      );
    }
  }
}
