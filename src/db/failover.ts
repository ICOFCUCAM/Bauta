import { existsSync } from 'node:fs';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import path from 'node:path';
import type { FastifyInstance } from 'fastify';
import pg from 'pg';
import type { Config } from '../config.js';
import { audit, requireService, type Ctx } from '../context.js';
import { ApiError } from '../rest/query.js';
import { ident } from './index.js';

/**
 * Database failover (docs/database.md#failover). The database is DATABASE_URL's server plus the
 * standbys in DATABASE_FAILOVER_HOSTS, all copies of one cluster kept by streaming replication.
 *
 * Which server is the primary is decided by PostgreSQL itself, never by a flag BautaBase keeps: a
 * promoted standby starts a new timeline, so the primary is the read-write server on the newest
 * timeline. Every BautaBase server applies that same rule, at start-up and every few seconds, so they
 * all follow a failover made by any of them, and none goes back to an old primary that returns.
 *
 * - Planned switchover (primary up): the primary is made read-only, the standby catches up to its
 *   last write, then is promoted. No committed write is lost.
 * - Promotion (primary down): the standby is promoted as it is; writes it hadn't received are lost
 *   (at most its lag, which the status shows).
 * - Automatic failover (DATABASE_FAILOVER_AUTO): only when the primary has been unreachable for
 *   DATABASE_FAILOVER_AFTER seconds *and the standby has lost it too*. A BautaBase server that only
 *   lost its own network path to the primary never promotes, since the standby still streams.
 */

export interface NodeState {
  host: string;
  reachable: boolean;
  error?: string;
  role?: 'primary' | 'standby';
  systemId?: string;
  timeline?: number;
  lsn?: string | null;
  /** A primary made read-only (fenced by a switchover). */
  readOnly?: boolean;
  /** A standby's WAL receiver: 'streaming' while it follows its primary. */
  receiver?: string | null;
  receiverAgeSeconds?: number | null;
  /** Whether the WAL receiver's status is visible (pg_read_all_stats), needed for automatic failover. */
  canSeeReceiver?: boolean;
  /** Whether BautaBase's role may run pg_promote(). */
  canPromote?: boolean;
  /** A standby's distance behind the primary (bytes), as last seen while the primary was up. */
  lagBytes?: number | null;
  checkedAt: string;
}

interface Recorded {
  systemId: string;
  timeline: number;
  host: string;
  at: string;
}

export class FailoverError extends Error {
  constructor(
    public code: string,
    message: string,
  ) {
    super(message);
  }
}

const PROBE = `SELECT pg_is_in_recovery() AS in_recovery,
  (pg_control_system()).system_identifier::text AS system_id,
  CASE WHEN pg_is_in_recovery()
    THEN coalesce((SELECT received_tli FROM pg_stat_wal_receiver), (pg_control_checkpoint()).timeline_id)
    ELSE ('x' || substr(pg_walfile_name(pg_current_wal_lsn()), 1, 8))::bit(32)::int END AS timeline,
  (CASE WHEN pg_is_in_recovery() THEN pg_last_wal_replay_lsn() ELSE pg_current_wal_lsn() END)::text AS lsn,
  (SELECT status FROM pg_stat_wal_receiver) AS receiver,
  extract(epoch FROM now() - (SELECT last_msg_receipt_time FROM pg_stat_wal_receiver))::float8 AS receiver_age,
  pg_has_role('pg_read_all_stats', 'USAGE') AS can_see_receiver,
  has_function_privilege('pg_promote(boolean, integer)', 'EXECUTE') AS can_promote,
  current_setting('default_transaction_read_only') = 'on' AS read_only`;

/** host:port of a connection URL. */
export function hostOf(url: string): string {
  const u = new URL(url);
  return `${u.hostname}:${u.port || 5432}`;
}

/** The URL with another server's host and port (same user, password, database and options). */
export function withHost(url: string, hostport: string): string {
  const m = /^(\[[^\]]+\]|[^:]+)(?::(\d+))?$/.exec(hostport);
  if (!m) throw new FailoverError('bad_host', `Not a host or host:port: ${hostport}`);
  const u = new URL(url);
  u.hostname = m[1];
  u.port = m[2] ?? '5432';
  return u.toString();
}

const normal = (h: string) => (/:\d+$/.test(h) && !h.endsWith(']') ? h : `${h}:5432`);

/** Every server of the database, in priority order: DATABASE_URL's first, then the standbys. */
export function failoverNodes(cfg: Config): string[] {
  const first = cfg.failover.primaryHost ?? hostOf(cfg.databaseUrl);
  return [...new Set([first, ...cfg.failover.hosts.map(normal)])];
}

/** Bytes of a PostgreSQL LSN ("16/B374D848"). */
export function lsnBytes(lsn: string): bigint {
  const [hi, lo] = lsn.split('/');
  return (BigInt(`0x${hi}`) << 32n) + BigInt(`0x${lo}`);
}

export async function probe(url: string, host: string, timeoutMs = 3000): Promise<NodeState> {
  const checkedAt = new Date().toISOString();
  const c = new pg.Client({
    connectionString: url,
    connectionTimeoutMillis: timeoutMs,
    query_timeout: timeoutMs,
    application_name: 'bauta-failover',
  });
  c.on('error', () => {});
  try {
    await c.connect();
    const r = (await c.query(PROBE)).rows[0];
    return {
      host,
      reachable: true,
      role: r.in_recovery ? 'standby' : 'primary',
      systemId: r.system_id,
      timeline: Number(r.timeline),
      lsn: r.lsn,
      readOnly: !r.in_recovery && r.read_only,
      receiver: r.receiver ?? null,
      receiverAgeSeconds: r.receiver_age === null ? null : Math.round(Number(r.receiver_age)),
      canSeeReceiver: r.can_see_receiver,
      canPromote: r.can_promote,
      checkedAt,
    };
  } catch (e) {
    return { host, reachable: false, error: (e as Error).message, checkedAt };
  } finally {
    await c.end().catch(() => {});
  }
}

/**
 * The primary among the servers: the read-write one on the newest timeline. Refused: servers of
 * different clusters, two primaries on the same timeline (two standbys promoted separately), and
 * a primary older than one this server has already used.
 */
export function choosePrimary(nodes: NodeState[], recorded?: Recorded | null) {
  const ids = new Set(nodes.filter((n) => n.systemId).map((n) => n.systemId));
  if (ids.size > 1)
    throw new FailoverError(
      'different_clusters',
      `The database servers are not copies of one database (${nodes
        .filter((n) => n.systemId)
        .map((n) => `${n.host}: system ${n.systemId}`)
        .join(', ')}): check DATABASE_URL and DATABASE_FAILOVER_HOSTS`,
    );
  if (recorded && ids.size === 1 && !ids.has(recorded.systemId))
    throw new FailoverError(
      'different_clusters',
      `These servers are a different database (system ${[...ids][0]}) from the one this server used before (system ${recorded.systemId}, ${recorded.host}). If that is intended, delete ${'DATABASE_FAILOVER_STATE_FILE'}.`,
    );
  const primaries = nodes
    .filter((n) => n.reachable && n.role === 'primary')
    .sort((a, b) => (b.timeline ?? 0) - (a.timeline ?? 0));
  const top = primaries[0];
  if (!top) return { primary: null, stale: [] as NodeState[] };
  const twin = primaries.find((p) => p !== top && p.timeline === top.timeline);
  if (twin)
    throw new FailoverError(
      'two_primaries',
      `${top.host} and ${twin.host} are both primaries on timeline ${top.timeline}: two standbys were promoted separately, and their data has diverged. Keep one, and rebuild the other as its standby (docs/database.md#failover).`,
    );
  if (recorded && (top.timeline ?? 0) < recorded.timeline)
    throw new FailoverError(
      'older_primary',
      `The newest primary (timeline ${recorded.timeline}, last at ${recorded.host}) can't be reached, and ${top.host} is an older one (timeline ${top.timeline}). Using it would lose the writes made since the failover. Bring the newest primary back, or, to go back to ${top.host} on purpose, delete the failover state file.`,
    );
  return { primary: top, stale: primaries.slice(1) };
}

async function readRecorded(file: string): Promise<Recorded | null> {
  if (!existsSync(file)) return null;
  try {
    const r = JSON.parse(await readFile(file, 'utf8')) as Recorded;
    return typeof r.timeline === 'number' && typeof r.systemId === 'string' ? r : null;
  } catch {
    return null;
  }
}

async function writeRecorded(file: string, r: Recorded) {
  const old = await readRecorded(file);
  if (old && old.systemId === r.systemId && old.timeline > r.timeline) return;
  if (old && old.systemId === r.systemId && old.timeline === r.timeline && old.host === r.host) return;
  try {
    await mkdir(path.dirname(file), { recursive: true });
    const tmp = `${file}.${process.pid}.tmp`;
    await writeFile(tmp, `${JSON.stringify(r, null, 2)}\n`, { mode: 0o600 });
    await rename(tmp, file);
  } catch {
    /* a read-only folder: the timeline rule still applies to the servers that can be reached */
  }
}

/**
 * At start-up, before anything connects: point DATABASE_URL at the current primary. Returns what
 * was found, for the log. Throws a FailoverError when the servers can't be used safely.
 */
export async function resolvePrimary(
  cfg: Config,
): Promise<{ primary: string | null; moved: boolean; stale: string[] }> {
  if (!cfg.failover.hosts.length) return { primary: null, moved: false, stale: [] };
  cfg.failover.primaryHost ??= hostOf(cfg.databaseUrl);
  const nodes = await Promise.all(failoverNodes(cfg).map((h) => probe(withHost(cfg.databaseUrl, h), h)));
  const recorded = await readRecorded(cfg.failover.stateFile);
  const { primary, stale } = choosePrimary(nodes, recorded);
  if (!primary) return { primary: null, moved: false, stale: [] };
  const moved = primary.host !== hostOf(cfg.databaseUrl);
  if (moved) {
    const old = cfg.databaseUrl;
    cfg.databaseUrl = withHost(old, primary.host);
    if (cfg.backups.pitr.replicationUrl === old) cfg.backups.pitr.replicationUrl = cfg.databaseUrl;
  }
  await writeRecorded(cfg.failover.stateFile, {
    systemId: primary.systemId!,
    timeline: primary.timeline!,
    host: primary.host,
    at: new Date().toISOString(),
  });
  return { primary: primary.host, moved, stale: stale.map((s) => s.host) };
}

export interface FailoverEvent {
  at: string;
  kind: 'switchover' | 'promotion' | 'automatic' | 'followed' | 'blocked' | 'conflict' | 'failed';
  from_host: string | null;
  to_host: string | null;
  actor: string | null;
  detail: Record<string, unknown>;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export class Failover {
  /** Every server, in priority order (follows the settings, which Studio can change). */
  get nodes(): string[] {
    return failoverNodes(this.ctx.cfg);
  }
  private states = new Map<string, NodeState>();
  private lastLag = new Map<string, number>();
  private downSince: number | null = null;
  private blockedNoted = false;
  private conflictNoted = '';
  private timer?: NodeJS.Timeout;
  private busy = false;
  private memory: FailoverEvent[] = [];
  /** Called after BautaBase has moved to a new primary (the pooler, realtime and others follow). */
  readonly onSwitch: ((url: string) => void)[] = [];

  constructor(private ctx: Ctx) {
    ctx.cfg.failover.primaryHost ??= hostOf(ctx.cfg.databaseUrl);
  }

  get enabled() {
    return this.ctx.cfg.failover.hosts.length > 0;
  }

  get current() {
    return hostOf(this.ctx.cfg.databaseUrl);
  }

  private urlFor(host: string) {
    return withHost(this.ctx.cfg.databaseUrl, host);
  }

  start() {
    if (!this.enabled || this.timer) return;
    this.timer = setInterval(() => void this.tick().catch(() => {}), this.ctx.cfg.failover.intervalSeconds * 1000);
    this.timer.unref();
    void this.tick().catch(() => {});
  }

  stop() {
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
  }

  private async probeAll() {
    const states = await Promise.all(this.nodes.map((h) => probe(this.urlFor(h), h)));
    const cur = states.find((s) => s.host === this.current);
    const primaryUp = cur?.reachable && cur.role === 'primary' && cur.lsn;
    for (const s of states) {
      if (s.role !== 'standby' || !s.lsn) continue;
      if (primaryUp) {
        const lag = lsnBytes(cur.lsn!) - lsnBytes(s.lsn);
        this.lastLag.set(s.host, Number(lag > 0n ? lag : 0n));
      }
      s.lagBytes = this.lastLag.get(s.host) ?? null;
    }
    for (const s of states) this.states.set(s.host, s);
    return states;
  }

  /** One check: follow a newer primary, notice an outage, and fail over automatically if allowed. */
  async tick() {
    if (this.busy) return;
    this.busy = true;
    try {
      const states = await this.probeAll();
      const cur = states.find((s) => s.host === this.current)!;
      const sys = states.find((s) => s.systemId)?.systemId;
      // Another BautaBase server (or an operator) promoted a standby: follow it.
      const newer = states
        .filter(
          (s) =>
            s.reachable &&
            s.role === 'primary' &&
            s.host !== cur.host &&
            s.systemId === sys &&
            (s.timeline ?? 0) > (cur.reachable && cur.role === 'primary' ? (cur.timeline ?? 0) : -1),
        )
        .sort((a, b) => (b.timeline ?? 0) - (a.timeline ?? 0));
      const twin = states.find(
        (s) =>
          s.reachable &&
          s.role === 'primary' &&
          s.host !== cur.host &&
          cur.role === 'primary' &&
          s.timeline === cur.timeline,
      );
      if (twin && this.conflictNoted !== twin.host) {
        this.conflictNoted = twin.host;
        await this.note({
          kind: 'conflict',
          from_host: cur.host,
          to_host: twin.host,
          actor: null,
          detail: { timeline: cur.timeline, message: 'Two primaries on the same timeline: their data has diverged' },
        });
      }
      if (newer[0] && !twin) {
        await this.apply(newer[0], 'followed', null, {});
        return;
      }
      if (cur.reachable && cur.role === 'primary') {
        this.downSince = null;
        this.blockedNoted = false;
        return;
      }
      this.downSince ??= Date.now();
      const cfg = this.ctx.cfg.failover;
      if (cfg.auto && (Date.now() - this.downSince) / 1000 >= cfg.afterSeconds) await this.automatic(states);
    } finally {
      this.busy = false;
    }
  }

  /** Why each standby can or can't be promoted on its own, in priority order. */
  candidates(states: NodeState[]) {
    const cfg = this.ctx.cfg.failover;
    const sys = states.find((s) => s.host === this.current)?.systemId ?? states.find((s) => s.systemId)?.systemId;
    return states
      .filter((s) => s.host !== this.current)
      .map((s) => {
        let reason: string | null = null;
        if (!s.reachable) reason = `unreachable (${s.error})`;
        else if (s.role !== 'standby') reason = 'not a standby';
        else if (sys && s.systemId !== sys) reason = 'a different database';
        else if (!s.canPromote) reason = 'BautaBase may not promote it (GRANT EXECUTE ON FUNCTION pg_promote TO bauta)';
        else if (!s.canSeeReceiver) reason = "its replication status isn't visible (GRANT pg_read_all_stats TO bauta)";
        else if (s.receiver === 'streaming' && (s.receiverAgeSeconds ?? 0) < cfg.afterSeconds)
          reason = 'it still receives from the primary, so the primary is up: only this server lost it';
        else if (s.lagBytes === null || s.lagBytes === undefined) reason = 'its lag before the outage is unknown';
        else if (s.lagBytes > cfg.maxLagBytes) reason = `it was ${s.lagBytes} bytes behind (limit ${cfg.maxLagBytes})`;
        return { host: s.host, reason };
      });
  }

  private async automatic(states: NodeState[]) {
    const list = this.candidates(states);
    const pick = list.find((c) => !c.reason);
    if (!pick) {
      if (!this.blockedNoted) {
        this.blockedNoted = true;
        await this.note({
          kind: 'blocked',
          from_host: this.current,
          to_host: null,
          actor: null,
          detail: { message: 'The primary is down; no standby can be promoted automatically', standbys: list },
        });
      }
      return;
    }
    const lag = this.states.get(pick.host)?.lagBytes ?? null;
    await this.promoteAndApply(pick.host, 'automatic', null, {
      down_seconds: Math.round((Date.now() - this.downSince!) / 1000),
      lag_bytes: lag,
    });
  }

  /** Promote a standby and move to it. Already promoted (by another BautaBase server) counts as done. */
  private async promoteAndApply(
    host: string,
    kind: FailoverEvent['kind'],
    actor: string | null,
    detail: Record<string, unknown>,
  ) {
    const c = new pg.Client({
      connectionString: this.urlFor(host),
      connectionTimeoutMillis: 5000,
      application_name: 'bauta-failover',
    });
    c.on('error', () => {});
    try {
      await c.connect();
      try {
        const r = await c.query<{ ok: boolean }>(`SELECT pg_promote(true, 60) AS ok`);
        if (!r.rows[0].ok)
          throw new FailoverError('promote_timeout', `${host} didn't finish promotion within 60 seconds`);
      } catch (e) {
        const code = (e as { code?: string }).code;
        if (code === '42501')
          throw new FailoverError(
            'promote_not_allowed',
            `Bauta's database role may not promote ${host}. On the primary, as postgres: GRANT EXECUTE ON FUNCTION pg_promote(boolean, integer) TO bauta;`,
          );
        if (!/recovery is not in progress/i.test((e as Error).message)) throw e;
      }
      // A switchover made the old primary read-only, and the setting replicated: lift it here.
      await c.query(`SET default_transaction_read_only = off`);
      const fenced = await c.query<{ datname: string }>(
        `SELECT d.datname FROM pg_db_role_setting s JOIN pg_database d ON d.oid = s.setdatabase
          WHERE s.setrole = 0 AND 'default_transaction_read_only=on' = ANY (s.setconfig)`,
      );
      for (const f of fenced.rows)
        await c.query(`ALTER DATABASE ${ident(f.datname)} RESET default_transaction_read_only`);
    } finally {
      await c.end().catch(() => {});
    }
    const s = await probe(this.urlFor(host), host);
    if (!s.reachable || s.role !== 'primary')
      throw new FailoverError('promote_failed', `${host} isn't a primary after promotion`);
    await this.apply(s, kind, actor, detail);
  }

  /** Move BautaBase to `to`, the new primary. */
  private async apply(
    to: NodeState,
    kind: FailoverEvent['kind'],
    actor: string | null,
    detail: Record<string, unknown>,
  ) {
    const cfg = this.ctx.cfg;
    const from = this.current;
    const old = cfg.databaseUrl;
    const url = this.urlFor(to.host);
    cfg.databaseUrl = url;
    if (cfg.backups.pitr.replicationUrl === old) cfg.backups.pitr.replicationUrl = url;
    this.ctx.db.switchTo(url);
    for (const f of this.onSwitch)
      try {
        f(url);
      } catch {
        /* each follower reconnects on its own */
      }
    this.downSince = null;
    this.blockedNoted = false;
    this.states.set(to.host, to);
    await writeRecorded(cfg.failover.stateFile, {
      systemId: to.systemId!,
      timeline: to.timeline!,
      host: to.host,
      at: new Date().toISOString(),
    });
    await this.note({ kind, from_host: from, to_host: to.host, actor, detail: { ...detail, timeline: to.timeline } });
  }

  private async note(e: Omit<FailoverEvent, 'at'>) {
    const ev: FailoverEvent = { at: new Date().toISOString(), ...e };
    this.memory = [ev, ...this.memory].slice(0, 20);
    const level = e.kind === 'followed' ? 'info' : e.kind === 'switchover' ? 'warn' : 'error';
    this.ctx.telemetry?.log({
      service: 'system',
      level,
      event: `database.failover.${e.kind}`,
      message:
        e.kind === 'blocked' || e.kind === 'conflict'
          ? String(e.detail.message)
          : e.kind === 'failed'
            ? `Failover to ${e.to_host} failed: ${String(e.detail.error)}`
            : `Database primary is now ${e.to_host} (was ${e.from_host}; ${e.kind})`,
    });
    this.ctx.log.warn(`database failover: ${e.kind} ${e.from_host ?? ''} -> ${e.to_host ?? ''}`);
    await this.ctx.db
      .query(
        `INSERT INTO bauta.failover_events (kind, from_host, to_host, actor, detail) VALUES ($1, $2, $3, $4, $5)`,
        [e.kind, e.from_host, e.to_host, e.actor, e.detail],
      )
      .catch(() => {});
  }

  async status() {
    const states = this.busy ? [...this.states.values()] : await this.probeAll();
    const events = await this.ctx.db
      .query(`SELECT at, kind, from_host, to_host, actor, detail FROM bauta.failover_events ORDER BY at DESC LIMIT 20`)
      .then((r) => r.rows as FailoverEvent[])
      .catch(() => this.memory);
    const cfg = this.ctx.cfg.failover;
    return {
      enabled: this.enabled,
      automatic: cfg.auto,
      after_seconds: cfg.afterSeconds,
      max_lag_bytes: cfg.maxLagBytes,
      primary: this.current,
      primary_down_since: this.downSince ? new Date(this.downSince).toISOString() : null,
      servers: this.nodes.map((h) => {
        const s = states.find((x) => x.host === h) ?? this.states.get(h);
        const state =
          !s || !s.reachable
            ? 'unreachable'
            : h === this.current
              ? s.role === 'primary'
                ? 'primary'
                : 'not_primary'
              : s.role === 'standby'
                ? s.receiver === 'streaming'
                  ? 'standby'
                  : 'standby_not_streaming'
                : 'old_primary';
        return {
          host: h,
          state,
          timeline: s?.timeline ?? null,
          lag_bytes: s?.lagBytes ?? null,
          receiver: s?.receiver ?? null,
          read_only: s?.readOnly ?? null,
          can_promote: s?.canPromote ?? null,
          error: s?.error ?? null,
          checked_at: s?.checkedAt ?? null,
        };
      }),
      automatic_candidates: this.candidates(states),
      events,
    };
  }

  /**
   * Planned switchover: no committed write is lost. The databases BautaBase owns are made read-only
   * and its sessions ended; once the standby has replayed the primary's last write it is
   * promoted. If it doesn't catch up within `waitSeconds`, the primary is made writable again.
   */
  async switchover(target: string, actor: string, waitSeconds = 30) {
    if (this.busy) throw new FailoverError('busy', 'A failover check or switchover is already running');
    this.busy = true;
    try {
      const host = this.known(target);
      const [cur, t] = await Promise.all([
        probe(this.urlFor(this.current), this.current),
        probe(this.urlFor(host), host),
      ]);
      if (!cur.reachable || cur.role !== 'primary')
        throw new FailoverError('primary_down', `The primary (${this.current}) is down: promote ${host} instead`);
      this.mustBeStandby(t, cur);
      if (t.receiver !== 'streaming')
        throw new FailoverError('not_streaming', `${host} isn't streaming from the primary`);
      // One connection of its own does the fencing: once a database is read-only, every new
      // session on it is too, and this one must still be able to lift it if the standby lags.
      const c = new pg.Client({ connectionString: this.urlFor(this.current), application_name: 'bauta-failover' });
      c.on('error', () => {});
      await c.connect();
      let last: string;
      try {
        await c.query(`SET default_transaction_read_only = off`);
        const dbs = (
          await c.query<{ datname: string }>(
            `SELECT datname FROM pg_database WHERE datdba = (SELECT oid FROM pg_roles WHERE rolname = current_user) AND datallowconn`,
          )
        ).rows.map((r) => r.datname);
        const fence = async (on: boolean) => {
          for (const d of dbs)
            await c.query(
              on
                ? `ALTER DATABASE ${ident(d)} SET default_transaction_read_only = on`
                : `ALTER DATABASE ${ident(d)} RESET default_transaction_read_only`,
            );
        };
        await fence(true);
        // Sessions already open keep writing until they end: end them (new ones are read-only).
        await c.query(
          `SELECT pg_terminate_backend(pid) FROM pg_stat_activity
            WHERE pid <> pg_backend_pid() AND datname = ANY ($1) AND backend_type = 'client backend' AND pg_has_role(usesysid, 'MEMBER')`,
          [dbs],
        );
        last = (await c.query<{ lsn: string }>(`SELECT pg_current_wal_lsn()::text AS lsn`)).rows[0].lsn;
        const deadline = Date.now() + waitSeconds * 1000;
        let caught = false;
        while (Date.now() < deadline) {
          const s = await probe(this.urlFor(host), host);
          if (s.lsn && lsnBytes(s.lsn) >= lsnBytes(last)) {
            caught = true;
            break;
          }
          await sleep(200);
        }
        if (!caught) {
          await fence(false);
          throw new FailoverError(
            'standby_behind',
            `${host} didn't catch up within ${waitSeconds} seconds; the primary is writable again`,
          );
        }
      } finally {
        await c.end().catch(() => {});
      }
      await this.promoteAndApply(host, 'switchover', actor, { from_lsn: last, timeline_before: cur.timeline });
      return this.status();
    } catch (e) {
      if (e instanceof FailoverError && e.code !== 'busy')
        await this.note({
          kind: 'failed',
          from_host: this.current,
          to_host: target,
          actor,
          detail: { error: e.message, code: e.code },
        });
      throw e;
    } finally {
      this.busy = false;
    }
  }

  /** Promotion when the primary is down: the standby takes over as it is. */
  async promote(target: string, actor: string) {
    if (this.busy) throw new FailoverError('busy', 'A failover check or switchover is already running');
    this.busy = true;
    try {
      const host = this.known(target);
      const [cur, t] = await Promise.all([
        probe(this.urlFor(this.current), this.current),
        probe(this.urlFor(host), host),
      ]);
      if (cur.reachable && cur.role === 'primary')
        throw new FailoverError(
          'primary_up',
          `The primary (${this.current}) is up: use a switchover, which loses nothing`,
        );
      this.mustBeStandby(t, null);
      await this.promoteAndApply(host, 'promotion', actor, { lag_bytes: this.lastLag.get(host) ?? null });
      return this.status();
    } catch (e) {
      if (e instanceof FailoverError && e.code !== 'busy')
        await this.note({
          kind: 'failed',
          from_host: this.current,
          to_host: target,
          actor,
          detail: { error: e.message, code: e.code },
        });
      throw e;
    } finally {
      this.busy = false;
    }
  }

  private known(target: string) {
    const host = normal(target);
    if (!this.nodes.includes(host))
      throw new FailoverError(
        'unknown_server',
        `${target} isn't one of the database servers (${this.nodes.join(', ')})`,
      );
    if (host === this.current) throw new FailoverError('already_primary', `${host} is already the primary`);
    return host;
  }

  private mustBeStandby(t: NodeState, cur: NodeState | null) {
    if (!t.reachable) throw new FailoverError('unreachable', `${t.host} can't be reached: ${t.error}`);
    if (t.role !== 'standby') throw new FailoverError('not_standby', `${t.host} isn't a standby`);
    const sys = cur?.systemId ?? this.states.get(this.current)?.systemId;
    if (sys && t.systemId !== sys)
      throw new FailoverError('different_clusters', `${t.host} is a copy of another database`);
    if (!t.canPromote)
      throw new FailoverError(
        'promote_not_allowed',
        `Bauta's database role may not promote ${t.host}. On the primary, as postgres: GRANT EXECUTE ON FUNCTION pg_promote(boolean, integer) TO bauta;`,
      );
  }

  /** For the health score: is there a standby to fail over to? */
  health(): { status: 'ok' | 'warn' | 'fail'; title: string } | null {
    if (!this.enabled) return null;
    const standbys = this.nodes.filter((h) => h !== this.current).map((h) => this.states.get(h));
    if (!standbys.some(Boolean)) return null;
    const ready = standbys.filter((s) => s?.reachable && s.role === 'standby' && s.receiver === 'streaming');
    if (!ready.length)
      return { status: 'fail', title: 'No standby is following the primary: a failover is not possible' };
    const behind = ready.filter((s) => (s!.lagBytes ?? 0) > this.ctx.cfg.failover.maxLagBytes);
    if (behind.length === ready.length) return { status: 'warn', title: 'Every standby is behind the primary' };
    return { status: 'ok', title: `${ready.length} standby${ready.length === 1 ? '' : 's'} ready for failover` };
  }
}

export function failoverRoutes(app: FastifyInstance, ctx: Ctx, f: Failover) {
  app.get('/admin/v1/database/failover', async (req) => {
    await requireService(ctx, req);
    return f.status();
  });
  app.post('/admin/v1/database/failover', async (req) => {
    const claims = await requireService(ctx, req);
    const b = (req.body ?? {}) as { target?: unknown; mode?: unknown; confirm?: unknown };
    if (!f.enabled) throw new ApiError(400, 'No standbys are set up (DATABASE_FAILOVER_HOSTS)', 'failover_off');
    if (typeof b.target !== 'string' || !b.target)
      throw new ApiError(400, 'target is required: the standby to promote');
    if (b.mode !== 'switchover' && b.mode !== 'promote')
      throw new ApiError(400, 'mode must be "switchover" or "promote"');
    if (b.confirm !== b.target) throw new ApiError(400, 'confirm must repeat the target', 'confirm_required');
    const actor = String(claims.sub ?? claims.role);
    await audit(ctx, req, claims, `database.failover.${b.mode}`, b.target, {});
    try {
      return b.mode === 'switchover' ? await f.switchover(b.target, actor) : await f.promote(b.target, actor);
    } catch (e) {
      if (e instanceof FailoverError) throw new ApiError(e.code === 'busy' ? 409 : 409, e.message, e.code);
      throw e;
    }
  });
}
