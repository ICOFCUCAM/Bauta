import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import pg from 'pg';
import { SecretBox } from '../auth/mfa.js';
import { audit, requireService, type Ctx } from '../context.js';
import { ApiError } from '../rest/query.js';
import { Database } from './index.js';

/**
 * Read replicas (gap batch 8): standbys of this database that answer read-only API requests.
 *
 * Bauta doesn't create a standby (PostgreSQL streaming replication does); it is told where one is,
 * checks every few seconds that it is still a standby of this database and how far behind it is,
 * and sends REST reads there while it keeps within its limit. A read that fails on a replica for
 * any reason a replica can cause (connection lost, recovery conflict, a write in a view) is run
 * again on the primary, so routing never turns a working request into an error.
 */

export interface ReplicaConnection {
  host: string;
  port: number;
  dbname: string;
  user: string;
  sslmode: 'disable' | 'prefer' | 'require' | 'verify-full';
}

export interface ReplicaRow {
  id: string;
  name: string;
  connection: ReplicaConnection;
  secret: string | null;
  region: string | null;
  serve_reads: boolean;
  max_lag_seconds: number;
  status: 'unknown' | 'healthy' | 'lagging' | 'unreachable' | 'not_a_replica';
  lag_seconds: number | null;
  lag_bytes: number | null;
  last_error: string | null;
  checked_at: Date | null;
  created_by: string | null;
  created_at: Date;
  updated_at: Date;
}

interface Live {
  row: ReplicaRow;
  db: Database;
  /** The connection settings it was opened with, to notice a change. */
  key: string;
  healthy: boolean;
  reads: number;
  fallbacks: number;
}

export interface CheckResult {
  status: ReplicaRow['status'];
  lag_seconds: number | null;
  lag_bytes: number | null;
  error: string | null;
}

const CHECK_MS = 5000;
const SSL = ['disable', 'prefer', 'require', 'verify-full'] as const;
const NAME = /^[a-z0-9][a-z0-9_-]{0,62}$/;

function poolOptions(c: ReplicaConnection, password: string | undefined): pg.PoolConfig {
  return {
    host: c.host,
    port: c.port,
    database: c.dbname,
    user: c.user,
    password,
    ssl:
      c.sslmode === 'require' || c.sslmode === 'verify-full'
        ? { rejectUnauthorized: c.sslmode === 'verify-full' }
        : false,
    connectionTimeoutMillis: 5000,
  };
}

/** Errors a replica can cause that the primary won't: worth running the read again there. */
export function replicaRetryable(e: unknown): boolean {
  const code = (e as { code?: unknown })?.code;
  if (typeof code !== 'string' || !/^[0-9A-Z]{5}$/.test(code)) return true; // connection-level
  // 08 connection, 53 resources, 57P shutdown / 57014 cancel, 40001 recovery conflict, 25006 a write.
  return /^(08|53|57P)/.test(code) || code === '40001' || code === '25006' || code === '57014';
}

export class ReplicaSet {
  private live = new Map<string, Live>();
  private timer?: NodeJS.Timeout;
  private running?: Promise<void>;
  private box: SecretBox;
  private stopped = false;

  constructor(private ctx: Ctx) {
    this.box = new SecretBox(ctx.cfg.jwtSecret, 'read-replica-secrets');
  }

  seal(s: string) {
    return this.box.seal(Buffer.from(s, 'utf8'));
  }

  password(row: ReplicaRow) {
    return row.secret ? this.box.open(row.secret).toString('utf8') : undefined;
  }

  start() {
    const tick = () => {
      if (this.stopped) return;
      this.running = this.refresh()
        .catch((e) => this.ctx.log.warn({ err: e }, 'read replica check failed'))
        .finally(() => {
          if (!this.stopped) this.timer = setTimeout(tick, CHECK_MS);
        });
    };
    tick();
  }

  async stop() {
    this.stopped = true;
    clearTimeout(this.timer);
    await this.running?.catch(() => {});
    await Promise.all([...this.live.values()].map((l) => l.db.close().catch(() => {})));
    this.live.clear();
  }

  /** Whether any replica is registered (then answers say which database served them). */
  get configured() {
    return this.live.size > 0;
  }

  /** A healthy replica to read from, or undefined for the primary. */
  pick(): Live | undefined {
    const ok = [...this.live.values()].filter((l) => l.healthy && l.row.serve_reads);
    return ok.length ? ok[Math.floor(Math.random() * ok.length)] : undefined;
  }

  /** A read failed on this replica: stop sending it reads until its next good check. */
  failed(l: Live, e: unknown) {
    l.fallbacks++;
    const code = (e as { code?: string })?.code;
    if (!code || /^(08|57P)/.test(String(code))) {
      if (l.healthy)
        this.event(l, 'warn', 'replica.read_failed', `A read failed; reads go to the primary until the next check`, {
          error: String((e as Error)?.message ?? e).slice(0, 500),
          ...(code ? { sqlstate: code } : {}),
        });
      l.healthy = false;
    }
  }

  /**
   * An event in the unified log (service "replicas"): a replica becoming healthy, falling behind,
   * becoming unreachable or failing a read. It shows in the logs explorer and as replica_logs in
   * SQL over logs. Status changes are logged by the server that first sees them.
   */
  private event(
    l: Live,
    level: 'info' | 'warn' | 'error',
    event: string,
    message: string,
    data: Record<string, unknown>,
  ) {
    this.ctx.telemetry?.log({
      service: 'replicas',
      level,
      event,
      message,
      data: { replica: l.row.name, region: l.row.region ?? null, ...data },
    });
  }

  stats(id: string) {
    const l = [...this.live.values()].find((x) => x.row.id === id);
    return {
      reads_served: l?.reads ?? 0,
      fallbacks: l?.fallbacks ?? 0,
      routing: Boolean(l?.healthy && l.row.serve_reads),
    };
  }

  /** Load the registry, open and close pools to match it, and check each replica. */
  async refresh() {
    const rows = (await this.ctx.db.query<ReplicaRow>(`SELECT * FROM bauta.read_replicas ORDER BY name`)).rows;
    const seen = new Set<string>();
    for (const row of rows) {
      seen.add(row.id);
      const key = JSON.stringify([row.connection, row.secret]);
      let l = this.live.get(row.id);
      if (l && l.key !== key) {
        await l.db.close().catch(() => {});
        l = undefined;
      }
      if (!l) {
        l = {
          row,
          db: new Database(
            '',
            8,
            { 'bauta.vault_key': this.ctx.cfg.vaultKey },
            poolOptions(row.connection, this.password(row)),
          ),
          key,
          healthy: false,
          reads: 0,
          fallbacks: 0,
        };
        this.live.set(row.id, l);
      }
      l.row = row;
    }
    for (const [id, l] of this.live)
      if (!seen.has(id)) {
        this.live.delete(id);
        await l.db.close().catch(() => {});
      }
    await Promise.all([...this.live.values()].map((l) => this.checkLive(l)));
  }

  /** Check one replica now and record the answer. */
  async check(id: string): Promise<CheckResult> {
    await this.refresh();
    const l = this.live.get(id);
    if (!l) throw new ApiError(404, 'No such replica');
    return this.checkLive(l);
  }

  private async checkLive(l: Live): Promise<CheckResult> {
    const r = await measure(this.ctx.db, l.db.pool, l.row.max_lag_seconds);
    l.healthy = r.status === 'healthy';
    const changed =
      l.row.status !== r.status ||
      l.row.last_error !== r.error ||
      !l.row.checked_at ||
      Date.now() - new Date(l.row.checked_at).getTime() > 30_000;
    // Every server checks; the stored row is for people, so only rewrite it when it says something new.
    if (l.row.status !== r.status) {
      const level = r.status === 'healthy' ? 'info' : r.status === 'lagging' ? 'warn' : 'error';
      const what = {
        healthy: 'Healthy: serving reads',
        lagging: 'Behind the primary: reads go to the primary',
        unreachable: 'Unreachable',
        not_a_replica: 'Not a replica of this database',
        unknown: 'Unknown',
      }[r.status];
      this.event(l, level, 'replica.status', r.error ? `${what}. ${r.error}` : what, {
        status: r.status,
        from: l.row.status,
        lag_seconds: r.lag_seconds,
        lag_bytes: r.lag_bytes,
      });
    }
    if (changed) {
      await this.ctx.db.query(
        `UPDATE bauta.read_replicas SET status = $2, lag_seconds = $3, lag_bytes = $4, last_error = $5, checked_at = now()
          WHERE id = $1`,
        [l.row.id, r.status, r.lag_seconds, r.lag_bytes, r.error],
      );
      Object.assign(l.row, {
        status: r.status,
        lag_seconds: r.lag_seconds,
        lag_bytes: r.lag_bytes,
        last_error: r.error,
        checked_at: new Date(),
      });
    } else Object.assign(l.row, { lag_seconds: r.lag_seconds, lag_bytes: r.lag_bytes });
    return r;
  }

  /**
   * The database a REST read runs on, and the header saying which one. `x-bauta-read-from: primary`
   * asks for the primary (to read what the same client just wrote).
   */
  route(req: FastifyRequest, reply: FastifyReply): Live | undefined {
    if (!this.configured) return undefined;
    const forced = String(req.headers['x-bauta-read-from'] ?? '').toLowerCase() === 'primary';
    const l = forced ? undefined : this.pick();
    reply.header('x-bauta-served-by', l ? `replica:${l.row.name}` : 'primary');
    return l;
  }

  /** Run a read on the chosen replica, falling back to the primary when the replica can't answer. */
  async read<T>(l: Live | undefined, reply: FastifyReply, run: (db: Database) => Promise<T>): Promise<T> {
    if (!l) return run(this.ctx.db);
    try {
      const out = await run(l.db);
      l.reads++;
      return out;
    } catch (e) {
      if (!replicaRetryable(e)) throw e;
      this.failed(l, e);
      reply.header('x-bauta-served-by', 'primary');
      return run(this.ctx.db);
    }
  }
}

/** How far behind the primary a standby is. */
export async function measure(primary: Database, replica: pg.Pool, maxLag: number): Promise<CheckResult> {
  // The primary's position first: a standby that has replayed past it is caught up.
  const p = (
    await primary
      .query<{ lsn: string; sysid: string | null }>(
        `SELECT pg_current_wal_lsn()::text AS lsn,
              (SELECT system_identifier::text FROM pg_control_system()) AS sysid`,
      )
      .catch(() =>
        primary.query<{ lsn: string; sysid: string | null }>(`SELECT pg_current_wal_lsn()::text AS lsn, NULL AS sysid`),
      )
  ).rows[0];
  let s: { rec: boolean; replay: string | null; age: number | null; sysid: string | null };
  try {
    const c = await replica.connect();
    try {
      await c.query(`SET statement_timeout = '5s'`);
      s = (
        await c.query(
          `SELECT pg_is_in_recovery() AS rec, pg_last_wal_replay_lsn()::text AS replay,
                  EXTRACT(EPOCH FROM clock_timestamp() - pg_last_xact_replay_timestamp())::float8 AS age`,
        )
      ).rows[0];
      s.sysid =
        (await c.query(`SELECT system_identifier::text AS id FROM pg_control_system()`).catch(() => null))?.rows[0]
          ?.id ?? null;
    } finally {
      c.release();
    }
  } catch (e) {
    return { status: 'unreachable', lag_seconds: null, lag_bytes: null, error: (e as Error).message };
  }
  if (!s.rec)
    return {
      status: 'not_a_replica',
      lag_seconds: null,
      lag_bytes: null,
      error: 'This database accepts writes: it is not a standby (or it was promoted).',
    };
  if (p.sysid && s.sysid && p.sysid !== s.sysid)
    return {
      status: 'not_a_replica',
      lag_seconds: null,
      lag_bytes: null,
      error: 'This is a standby of a different database cluster.',
    };
  const bytes = s.replay
    ? Math.max(
        0,
        Number(
          (await primary.query(`SELECT pg_wal_lsn_diff($1::pg_lsn, $2::pg_lsn)::bigint AS d`, [p.lsn, s.replay]))
            .rows[0].d,
        ),
      )
    : null;
  // Caught up: nothing to wait for, however long ago the last commit was.
  const lag = bytes === 0 ? 0 : s.age === null ? null : Math.max(0, s.age);
  const status = lag !== null && lag <= maxLag ? 'healthy' : 'lagging';
  return {
    status,
    lag_seconds: lag === null ? null : Math.round(lag * 1000) / 1000,
    lag_bytes: bytes,
    error:
      status === 'lagging'
        ? lag === null
          ? 'It has not replayed any changes yet.'
          : `${lag.toFixed(1)} s behind; the limit is ${maxLag} s.`
        : null,
  };
}

function connectionFrom(b: Record<string, unknown>, base?: ReplicaConnection): ReplicaConnection {
  const host = String(b.host ?? base?.host ?? '').trim();
  const port = Number(b.port ?? base?.port ?? 5432);
  const dbname = String(b.dbname ?? base?.dbname ?? '').trim();
  const user = String(b.user ?? base?.user ?? '').trim();
  const sslmode = String(b.sslmode ?? base?.sslmode ?? 'require') as ReplicaConnection['sslmode'];
  if (!host || /[\s/]/.test(host)) throw new ApiError(400, 'host is required');
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new ApiError(400, 'port must be 1-65535');
  if (!dbname) throw new ApiError(400, 'dbname is required');
  if (!user) throw new ApiError(400, 'user is required');
  if (!SSL.includes(sslmode)) throw new ApiError(400, `sslmode must be one of ${SSL.join(', ')}`);
  return { host, port, dbname, user, sslmode };
}

function maxLagFrom(v: unknown, fallback: number) {
  if (v === undefined || v === null || v === '') return fallback;
  const n = Number(v);
  if (!Number.isInteger(n) || n < 1 || n > 3600) throw new ApiError(400, 'max_lag_seconds must be 1-3600');
  return n;
}

export function replicaRoutes(app: FastifyInstance, ctx: Ctx, set: ReplicaSet) {
  const { db } = ctx;
  const shape = (r: ReplicaRow) => {
    const { secret, ...rest } = r;
    return {
      ...rest,
      has_password: Boolean(secret),
      lag_bytes: r.lag_bytes === null ? null : Number(r.lag_bytes),
      ...set.stats(r.id),
    };
  };
  const byName = async (name: string) => {
    const r = (await db.query<ReplicaRow>(`SELECT * FROM bauta.read_replicas WHERE name = $1`, [name])).rows[0];
    if (!r) throw new ApiError(404, `No replica named ${name}`);
    return r;
  };
  /** Try a connection before saving it: it must answer, and be a standby of this database. */
  const probe = async (c: ReplicaConnection, password: string | undefined, maxLag: number) => {
    const pool = new pg.Pool({ ...poolOptions(c, password), max: 1 });
    pool.on('error', () => {});
    try {
      const r = await measure(db, pool, maxLag);
      if (r.status === 'unreachable')
        throw new ApiError(400, `Can't connect to the replica: ${r.error}`, 'replica_unreachable');
      if (r.status === 'not_a_replica') throw new ApiError(400, r.error ?? 'Not a standby', 'not_a_replica');
      return r;
    } finally {
      await pool.end().catch(() => {});
    }
  };

  app.get('/admin/v1/replicas', async (req) => {
    await requireService(ctx, req);
    const rows = (await db.query<ReplicaRow>(`SELECT * FROM bauta.read_replicas ORDER BY name`)).rows;
    return rows.map(shape);
  });

  app.post('/admin/v1/replicas', async (req, reply) => {
    const c = await requireService(ctx, req);
    const b = (req.body ?? {}) as Record<string, unknown>;
    const name = String(b.name ?? '').trim();
    if (!NAME.test(name)) throw new ApiError(400, 'name: lowercase letters, digits, - and _ (up to 63)');
    const conn = connectionFrom(b);
    const password = b.password ? String(b.password) : undefined;
    const maxLag = maxLagFrom(b.max_lag_seconds, 10);
    const region = b.region ? String(b.region).slice(0, 64) : null;
    await probe(conn, password, maxLag);
    const row = (
      await db
        .query<ReplicaRow>(
          `INSERT INTO bauta.read_replicas (name, connection, secret, region, serve_reads, max_lag_seconds, created_by)
           VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING *`,
          [
            name,
            conn,
            password ? set.seal(password) : null,
            region,
            b.serve_reads !== false,
            maxLag,
            req.adminActor?.label ?? c.role ?? null,
          ],
        )
        .catch((e) => {
          if ((e as { code?: string }).code === '23505') throw new ApiError(409, 'A replica with that name exists');
          throw e;
        })
    ).rows[0];
    await set.check(row.id);
    await audit(ctx, req, c, 'replica.create', name, { host: conn.host, dbname: conn.dbname });
    return reply.code(201).send(shape(await byName(name)));
  });

  app.get('/admin/v1/replicas/:name', async (req) => {
    await requireService(ctx, req);
    return shape(await byName((req.params as { name: string }).name));
  });

  app.patch('/admin/v1/replicas/:name', async (req) => {
    const c = await requireService(ctx, req);
    const r = await byName((req.params as { name: string }).name);
    const b = (req.body ?? {}) as Record<string, unknown>;
    const moved = ['host', 'port', 'dbname', 'user', 'sslmode', 'password'].some((k) => k in b);
    const conn = connectionFrom(b, r.connection);
    const maxLag = maxLagFrom(b.max_lag_seconds, r.max_lag_seconds);
    const secret = 'password' in b ? (b.password ? set.seal(String(b.password)) : null) : r.secret;
    if (moved) {
      const pw = 'password' in b ? (b.password ? String(b.password) : undefined) : set.password(r);
      await probe(conn, pw, maxLag);
    }
    await db.query(
      `UPDATE bauta.read_replicas SET connection = $2, secret = $3, region = $4, serve_reads = $5, max_lag_seconds = $6,
              updated_at = now() WHERE id = $1`,
      [
        r.id,
        conn,
        secret,
        'region' in b ? (b.region ? String(b.region).slice(0, 64) : null) : r.region,
        'serve_reads' in b ? b.serve_reads === true : r.serve_reads,
        maxLag,
      ],
    );
    await set.check(r.id);
    await audit(ctx, req, c, 'replica.update', r.name, { fields: Object.keys(b).filter((k) => k !== 'password') });
    return shape(await byName(r.name));
  });

  app.post('/admin/v1/replicas/:name/check', async (req) => {
    await requireService(ctx, req);
    const r = await byName((req.params as { name: string }).name);
    await set.check(r.id);
    return shape(await byName(r.name));
  });

  app.delete('/admin/v1/replicas/:name', async (req, reply) => {
    const c = await requireService(ctx, req);
    const r = await byName((req.params as { name: string }).name);
    await db.query(`DELETE FROM bauta.read_replicas WHERE id = $1`, [r.id]);
    await set.refresh();
    await audit(ctx, req, c, 'replica.delete', r.name, {});
    return reply.code(204).send();
  });
}
