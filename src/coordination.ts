import { randomBytes } from 'node:crypto';
import os from 'node:os';
import pg from 'pg';
import type { Database } from './db/index.js';
import { VERSION } from './version.js';

/**
 * Instant messages between the servers of one project (design 03), over PostgreSQL
 * LISTEN/NOTIFY, plus a heartbeat so every server knows how many are running.
 *
 * Messages are hints that make changes apply everywhere at once (a block, a rule, a revoked
 * credential). Everything they carry is also in the database, and the periodic syncs catch up
 * on anything missed while a server was disconnected.
 */

const CHANNEL = 'bauta_coordination';
/** NOTIFY payloads are limited to 8000 bytes. */
const MAX_PAYLOAD = 7900;

export type CoordinationMessage =
  | { type: 'block'; ip: string; reason: string; expiresAt: number }
  | { type: 'unblock'; ip: string }
  | { type: 'rules' }
  | { type: 'access'; tokenHash?: string; all?: boolean }
  | { type: 'keys' }
  | { type: 'api_keys' }
  | { type: 'storage_keys' }
  | { type: 'project_webhooks' }
  | { type: 'session_revoked'; id: string }
  | { type: 'settings' }
  /** The database schema changed: every server reloads its schema cache. */
  | { type: 'schema' }
  /** Restrictions from OPALAVA decisions changed: every server reloads them. */
  | { type: 'opalava' }
  /** Settings → General: every server restarts (each at its own moment). */
  | { type: 'restart' };

type Handler = (m: CoordinationMessage) => void;

export class Coordinator {
  readonly nodeId = `${os.hostname()}-${process.pid}-${randomBytes(3).toString('hex')}`;
  private listener?: pg.Client;
  private handlers: Handler[] = [];
  private stopped = false;
  private timer?: NodeJS.Timeout;
  /** Servers seen in the last minute (this one included), refreshed with the heartbeat. */
  servers = 1;
  connected = false;

  constructor(
    private databaseUrl: string,
    private db: Database,
    private log: (msg: string) => void,
    /** What this server reports in its heartbeat. */
    private status: () => { store: string; syncError: string | null },
  ) {}

  on(handler: Handler) {
    this.handlers.push(handler);
  }

  async start() {
    await this.connect().catch((e) => {
      this.log(`coordination: listener failed to start: ${(e as Error).message}`);
      this.scheduleReconnect(1);
    });
    await this.heartbeat();
    this.timer = setInterval(() => void this.heartbeat(), 15_000);
    this.timer.unref();
  }

  private async connect() {
    const client = new pg.Client({ connectionString: this.databaseUrl, application_name: 'bauta-coordination' });
    client.on('error', (e) => this.log(`coordination: listener error: ${e.message}`));
    client.on('end', () => {
      if (this.listener === client) {
        this.listener = undefined;
        this.connected = false;
      }
      if (!this.stopped) this.scheduleReconnect(1);
    });
    await client.connect();
    await client.query(`LISTEN ${CHANNEL}`);
    client.on('notification', (n) => {
      if (n.channel !== CHANNEL || !n.payload) return;
      let msg: { from?: string } & CoordinationMessage;
      try {
        msg = JSON.parse(n.payload);
      } catch {
        return;
      }
      if (msg.from === this.nodeId) return; // our own message: already applied
      for (const h of this.handlers) {
        try {
          h(msg);
        } catch (e) {
          this.log(`coordination: handler failed: ${(e as Error).message}`);
        }
      }
    });
    this.listener = client;
    this.connected = true;
  }

  private scheduleReconnect(attempt: number) {
    const t = setTimeout(
      () => {
        if (this.stopped || this.listener) return;
        this.connect()
          .then(() => this.log('coordination: listener reconnected'))
          .catch(() => this.scheduleReconnect(attempt + 1));
      },
      Math.min(30_000, 1000 * 2 ** (attempt - 1)),
    );
    t.unref();
  }

  /** Tell the other servers. Best effort: failures are logged, the periodic syncs catch up. */
  async publish(msg: CoordinationMessage) {
    const payload = JSON.stringify({ ...msg, from: this.nodeId });
    if (payload.length > MAX_PAYLOAD) return;
    await this.db
      .query(`SELECT pg_notify($1, $2)`, [CHANNEL, payload])
      .catch((e) => this.log(`coordination: publish failed: ${(e as Error).message}`));
  }

  async heartbeat() {
    try {
      const s = this.status();
      await this.db.query(
        `INSERT INTO sentinel.nodes (id, hostname, version, store, sync_error) VALUES ($1, $2, $3, $4, $5)
         ON CONFLICT (id) DO UPDATE SET last_seen = now(), store = EXCLUDED.store, sync_error = EXCLUDED.sync_error`,
        [this.nodeId, os.hostname(), VERSION, s.store, s.syncError],
      );
      const r = await this.db.query(
        `SELECT count(*)::int AS n FROM sentinel.nodes WHERE last_seen > now() - interval '1 minute'`,
      );
      this.servers = Math.max(1, r.rows[0].n);
      await this.db.query(`DELETE FROM sentinel.nodes WHERE last_seen < now() - interval '1 day'`);
    } catch (e) {
      this.log(`coordination: heartbeat failed: ${(e as Error).message}`);
    }
  }

  /** The servers seen in the last minute. */
  async nodes() {
    const r = await this.db.query(
      `SELECT id, hostname, version, store, started_at, last_seen, sync_error FROM sentinel.nodes
        WHERE last_seen > now() - interval '1 minute' ORDER BY started_at`,
    );
    return r.rows.map((n) => ({ ...n, current: n.id === this.nodeId }));
  }

  async stop() {
    this.stopped = true;
    if (this.timer) clearInterval(this.timer);
    await this.db.query(`DELETE FROM sentinel.nodes WHERE id = $1`, [this.nodeId]).catch(() => {});
    await this.listener?.end().catch(() => {});
  }
}

/** Advisory lock key held by the leader for as long as it runs ("LEAD"). */
export const LEADER_LOCK = 0x4c454144;

/**
 * Leader election for the jobs that must run on one server only, when several BautaBase servers share
 * a database (`bauta deploy add-app-server`): the hourly retention and housekeeping deletes, branch
 * expiry and the recorded posture audit. The leader holds a session-level advisory lock on its own
 * connection; if that server stops or loses the database, the lock is released and another server
 * takes over within `intervalMs`. Jobs that coordinate on their own (backups, point-in-time recovery,
 * the advisor, scheduled functions and SQL cron, webhooks, alerts) don't need it.
 */
export class Leader {
  private client?: pg.Client;
  private timer?: NodeJS.Timeout;
  private stopped = false;
  private trying = false;
  /** When this server became the leader, or null while it isn't. */
  since: string | null = null;

  constructor(
    /** Read on each attempt, so the leader follows a database failover. */
    private databaseUrl: () => string,
    private log: (msg: string) => void,
  ) {}

  get isLeader() {
    return this.client !== undefined;
  }

  async start(intervalMs = 10_000) {
    await this.tryLead();
    this.timer = setInterval(() => void this.tryLead(), intervalMs);
    this.timer.unref();
  }

  /** Take the lock if nobody holds it. Returns whether this server leads. */
  async tryLead(): Promise<boolean> {
    if (this.client || this.stopped || this.trying) return this.isLeader;
    this.trying = true;
    const c = new pg.Client({ connectionString: this.databaseUrl(), application_name: 'bauta-leader' });
    c.on('error', () => {});
    try {
      await c.connect();
      if (!(await c.query(`SELECT pg_try_advisory_lock($1) AS ok`, [LEADER_LOCK])).rows[0].ok) {
        await c.end().catch(() => {});
        return false;
      }
    } catch {
      await c.end().catch(() => {});
      return false;
    } finally {
      this.trying = false;
    }
    if (this.stopped) {
      await c.end().catch(() => {});
      return false;
    }
    c.on('end', () => {
      // Lost the connection, and with it the lock: another server may take over.
      if (this.client === c) {
        this.client = undefined;
        this.since = null;
        if (!this.stopped) this.log('leader: lost the database connection; another server may take over');
      }
    });
    this.client = c;
    this.since = new Date().toISOString();
    this.log('leader: this server runs the once-only jobs (retention, branch expiry, posture audit)');
    return true;
  }

  async stop() {
    this.stopped = true;
    if (this.timer) clearInterval(this.timer);
    const c = this.client;
    this.client = undefined;
    this.since = null;
    await c?.end().catch(() => {});
  }
}
