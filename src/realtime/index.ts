import { debugLog } from './debug.js';
import { deliver, droppedFor, pressure, tagSocket } from './pressure.js';
import { realtimeStats } from './stats.js';
import pg from 'pg';
import type { FastifyInstance } from 'fastify';
import type { WebSocket } from 'ws';
import type { Ctx } from '../context.js';
import type { Claims } from '../db/index.js';
import { API_TYPES, ApiError, Params, qualified, whereClause } from '../rest/query.js';
import { ident } from '../db/index.js';
import { randomUUID } from 'node:crypto';
import { audit, requireService, claimsFor } from '../context.js';
import {
  channelName,
  PhoenixCodec,
  phoenixFacade,
  parseChangeFilter,
  type PhoenixFrame,
  type PhoenixSession,
} from './phoenix.js';
import { Channels, type ChannelConn } from './channels.js';

interface Subscription {
  id: string;
  table: string;
  events: Set<string>;
  filter: Record<string, string>;
}

/**
 * Subscribers whose claims are the same see the same rows under RLS. exp and iat differ between
 * tokens of one session without changing who the user is, so they are left out of the key.
 */
function groupKey(claims: Claims): string {
  const { exp: _exp, iat: _iat, ...rest } = claims as Record<string, unknown>;
  return JSON.stringify(rest, Object.keys(rest).sort());
}

interface Conn extends ChannelConn {
  subs: Map<string, Subscription>;
  /** The underlying socket (ws is a Phoenix facade for Supabase clients). */
  socket: WebSocket;
  protocol: 'bauta' | 'phoenix';
  connectedAt: Date;
  messagesIn: number;
  /** Closes the connection when its token expires (re-armed when the client sends a new token). */
  expiry?: NodeJS.Timeout;
}

interface Change {
  schema: string;
  table: string;
  type: 'INSERT' | 'UPDATE' | 'DELETE';
  pk: Record<string, unknown>;
}

/**
 * Realtime change feed. Postgres triggers NOTIFY only primary keys; for each
 * subscriber the row is re-read *as that subscriber*, so RLS decides what they
 * see. DELETE events carry only the primary key (the row no longer exists to
 * be checked), which is the same trade-off Supabase makes.
 */
export class Realtime {
  private conns = new Set<Conn>();
  private perIp = new Map<string, number>();
  private perUser = new Map<string, number>();
  private listener?: pg.Client;
  private stopped = false;
  readonly channels: Channels;

  constructor(private ctx: Ctx) {
    this.channels = new Channels(ctx);
    pressure.maxBuffer = ctx.cfg.realtime.maxBufferBytes;
  }

  /** Connections on this server, for the channel debugger (design 12). */
  connections() {
    return [...this.conns].map((c) => ({
      id: c.id,
      ip: c.ip,
      role: c.claims.role ?? null,
      user_id: typeof c.claims.sub === 'string' ? c.claims.sub : null,
      protocol: c.protocol,
      connected_at: c.connectedAt,
      subscriptions: [...c.subs.values()].map((s) => ({
        id: s.id,
        table: s.table,
        events: [...s.events],
        filter: s.filter,
      })),
      channels: [...c.joins.values()].map((j) => ({ topic: j.topic, private: j.private, can_send: j.canSend })),
      messages_in: c.messagesIn,
      dropped: droppedFor(c.socket),
      buffered_bytes: c.socket.bufferedAmount,
    }));
  }

  /** Disconnect one client (it may reconnect). */
  disconnectClient(id: string) {
    for (const c of this.conns)
      if (c.id === id) {
        c.socket.close(4000, 'disconnected by an administrator');
        return true;
      }
    return false;
  }

  get connectionCount() {
    return this.conns.size;
  }

  /** Table subscriptions open across all connections. */
  get subscriptionCount() {
    let n = 0;
    for (const c of this.conns) n += c.subs.size;
    return n;
  }

  get listening() {
    return this.listener !== undefined && !this.stopped;
  }

  private sweep?: NodeJS.Timeout;

  async start() {
    await this.connectListener();
    this.channels.start();
    this.sweep = setInterval(() => this.sweepRevoked(), 30_000);
    this.sweep.unref();
  }

  /** After a database failover: listen on the new primary (the old listener reconnects there). */
  restartListener() {
    const l = this.listener;
    if (l) void l.end().catch(() => {});
    else if (!this.stopped) this.scheduleReconnect(1);
  }

  private async connectListener() {
    const client = new pg.Client({ connectionString: this.ctx.cfg.databaseUrl });
    let up = false;
    client.on('error', (e) => this.ctx.log.warn(`realtime: listener error: ${e.message}`));
    client.on('end', () => {
      if (this.listener === client) this.listener = undefined;
      // Only a listener that was up starts a reconnect chain here. pg also emits 'end' when the
      // connection attempt itself fails, and that attempt is retried by its caller: reconnecting
      // from both places doubled the chains on every failure during an outage, each chain then
      // keeping its own LISTEN connection (every event delivered N times, sockets leaked).
      if (up && !this.stopped) this.scheduleReconnect(1);
    });
    try {
      await client.connect();
      await client.query('LISTEN bauta_realtime');
      await client.query('LISTEN bauta_broadcast');
    } catch (e) {
      await client.end().catch(() => {});
      throw e;
    }
    client.on('notification', (n) => {
      if (!n.payload) return;
      if (n.channel === 'bauta_broadcast') return this.channels.onNotify(n.payload);
      let change: Change;
      try {
        change = JSON.parse(n.payload);
      } catch {
        return; // malformed
      }
      this.enqueue(change);
    });
    if (this.stopped) {
      await client.end().catch(() => {});
      return;
    }
    const previous = this.listener;
    this.listener = client;
    up = true;
    // Never two listeners at once.
    if (previous && previous !== client) await previous.end().catch(() => {});
  }

  /** Reconnect with exponential backoff (1s .. 30s) until the database is back. */
  private scheduleReconnect(attempt: number) {
    const delay = Math.min(30_000, 1000 * 2 ** (attempt - 1));
    const t = setTimeout(() => {
      if (this.stopped) return;
      this.connectListener()
        .then(() => this.ctx.log.info('realtime: listener reconnected'))
        .catch(() => this.scheduleReconnect(attempt + 1));
    }, delay);
    t.unref();
  }

  async stop() {
    this.stopped = true;
    clearInterval(this.sweep);
    this.channels.stop();
    for (const c of this.conns) c.ws.close(1001, 'server shutting down');
    await this.listener?.end().catch(() => {});
  }

  /**
   * A connection lives no longer than its token: at `exp` it is closed (4001), on broadcast and
   * presence channels too (only database changes checked the expiry, when one was dispatched).
   */
  private armExpiry(conn: Conn) {
    clearTimeout(conn.expiry);
    const exp = Number(conn.claims.exp);
    if (!exp) return;
    const close = () => this.endConnection(conn, 'token_expired', 'Access token expired; reconnect with a fresh token');
    const ms = exp * 1000 - Date.now();
    if (ms <= 0) return close();
    conn.expiry = setTimeout(close, Math.min(ms, 2 ** 31 - 1));
    conn.expiry.unref();
  }

  private endConnection(conn: Conn, code: string, message: string) {
    send(conn.ws, { type: 'error', code, message });
    conn.ws.close(4001, code === 'token_expired' ? 'token expired' : 'session revoked');
  }

  /** Sessions that ended (sign-out, ban, deletion) since a client connected lose the connection. */
  private sweepRevoked() {
    const revoked = this.ctx.jwt.revoked;
    if (!revoked) return;
    for (const conn of this.conns) {
      const sid = conn.claims.session_id;
      if (typeof sid === 'string' && revoked.has(sid)) this.endConnection(conn, 'session_revoked', 'Session has ended');
    }
  }

  private selectable = new Map<string, { at: number; ok: boolean }>();

  /** May `role` SELECT from public.`table`? Cached for 10 seconds per role and table. */
  private async canSelect(role: string, table: string): Promise<boolean> {
    if (!['anon', 'authenticated', 'service_role'].includes(role)) return false;
    const key = `${role}\0${table}`;
    const hit = this.selectable.get(key);
    if (hit && Date.now() - hit.at < 10_000) return hit.ok;
    const ok = await this.ctx.db
      .query<{ ok: boolean }>(`SELECT has_table_privilege($1, format('public.%I', $2::text), 'SELECT') AS ok`, [
        role,
        table,
      ])
      .then((r) => r.rows[0]?.ok === true)
      .catch(() => false);
    if (this.selectable.size > 10_000) this.selectable.clear();
    this.selectable.set(key, { at: Date.now(), ok });
    return ok;
  }

  /**
   * Changes are delivered one at a time, in the order the database sent them (commit order), so a
   * client never sees an UPDATE before the INSERT it follows (M6.11). Each change costs one query
   * per group of subscribers with the same claims (see dispatch), not one per subscription.
   */
  private queue: Promise<void> = Promise.resolve();
  private queued = 0;

  private enqueue(change: Change) {
    this.queued++;
    realtimeStats.changesQueued = Math.max(realtimeStats.changesQueued, this.queued);
    this.queue = this.queue
      .then(() => this.dispatch(change))
      .catch(() => {
        /* one failed change must not stop the ones after it */
      })
      .finally(() => {
        this.queued--;
      });
  }

  /** Resolves when every change received so far has been delivered (tests, shutdown). */
  async drained() {
    while (this.queued > 0) await this.queue;
  }

  private async dispatch(change: Change) {
    if (change.schema !== 'public') return;
    const t = await this.ctx.schema.table(change.table);
    if (!t) return;
    realtimeStats.changes++;
    /** Subscriptions that want this change, grouped by the claims RLS will see. */
    const groups = new Map<string, { claims: Claims; subs: { conn: Conn; sub: Subscription }[] }>();
    for (const conn of this.conns) {
      const exp = Number(conn.claims.exp);
      if (exp && exp * 1000 < Date.now()) {
        send(conn.ws, {
          type: 'error',
          code: 'token_expired',
          message: 'Access token expired; reconnect with a fresh token',
        });
        conn.ws.close(4001, 'token expired');
        continue;
      }
      for (const sub of conn.subs.values()) {
        if ((sub.table !== '*' && sub.table !== change.table) || !(sub.events.has('*') || sub.events.has(change.type)))
          continue;
        if (change.type === 'DELETE') {
          // The row is gone, so RLS can't be applied: only its primary key is sent, and only to
          // roles allowed to read the table at all.
          if (await this.canSelect(String(conn.claims.role), change.table))
            send(conn.ws, { type: 'change', id: sub.id, table: change.table, event: 'DELETE', old: change.pk });
          continue;
        }
        const key = groupKey(conn.claims);
        let g = groups.get(key);
        if (!g) groups.set(key, (g = { claims: conn.claims, subs: [] }));
        g.subs.push({ conn, sub });
      }
    }
    if (!groups.size) return;
    const pkEntries = Object.entries(change.pk);
    if (pkEntries.length === 0) return; // tables need a primary key for realtime
    realtimeStats.rlsChecks += groups.size;
    for (const g of groups.values()) {
      // One query for the group: the row as these claims may see it, with one column per distinct
      // filter saying whether it matches.
      const p = new Params();
      const pkConds = pkEntries.map(([k, v]) => `${ident(k)} = ${p.add(v)}`);
      const filters = new Map<string, string>();
      const flagOf = new Map<Subscription, string | null>();
      try {
        for (const { sub } of g.subs) {
          const cond = whereClause(t, sub.filter, p)?.replace(/^ WHERE /, '') ?? '';
          if (!cond) {
            flagOf.set(sub, null);
            continue;
          }
          if (!filters.has(cond)) filters.set(cond, `__bauta_f${filters.size}`);
          flagOf.set(sub, filters.get(cond)!);
        }
      } catch {
        continue; // a filter that no longer fits the table: nothing for this group
      }
      const flags = [...filters].map(([cond, name]) => `, (${cond}) AS ${name}`).join('');
      const sql = `SELECT *${flags} FROM ${qualified(t)} WHERE ${pkConds.join(' AND ')}`;
      let row: Record<string, unknown> | undefined;
      try {
        row = await this.ctx.db.asUser(
          g.claims,
          async (c) => (await c.query({ text: sql, values: p.values, types: API_TYPES })).rows[0],
        );
      } catch {
        continue; // these subscribers lack privileges or the row vanished: deliver nothing
      }
      if (!row) continue;
      const record = { ...row };
      for (const name of filters.values()) delete record[name];
      for (const { conn, sub } of g.subs) {
        const flag = flagOf.get(sub);
        if (flag && row[flag] !== true) continue;
        send(conn.ws, { type: 'change', id: sub.id, table: change.table, event: change.type, record });
      }
    }
  }

  register(app: FastifyInstance) {
    // ---------------------------------------------------------------- channel debugger (design 12)
    // Per server: with several servers, each reports its own connections.
    app.get('/admin/v1/realtime', async (req) => {
      await requireService(this.ctx, req);
      return {
        server: this.channels.instance,
        connections: this.conns.size,
        subscriptions: this.subscriptionCount,
        channels: this.channels.list().length,
        listening: this.listening,
        limits: this.ctx.cfg.realtime,
        stats: realtimeStats,
      };
    });
    app.get('/admin/v1/realtime/connections', async (req) => {
      await requireService(this.ctx, req);
      return this.connections();
    });
    app.delete('/admin/v1/realtime/connections/:id', async (req, reply) => {
      const c = await requireService(this.ctx, req);
      const id = (req.params as { id: string }).id;
      if (!this.disconnectClient(id)) throw new ApiError(404, 'No connection with that id on this server');
      await audit(this.ctx, req, c, 'realtime.disconnect', id);
      return reply.code(204).send();
    });
    app.get('/admin/v1/realtime/channels', async (req) => {
      await requireService(this.ctx, req);
      return this.channels.list();
    });
    app.get('/admin/v1/realtime/log', async (req) => {
      await requireService(this.ctx, req);
      const q = req.query as Record<string, string>;
      return debugLog.list({
        topic: q.topic || undefined,
        conn: q.conn || undefined,
        kind: q.kind || undefined,
        limit: Math.min(Math.max(Number(q.limit) || 200, 1), 1000),
      });
    });

    /**
     * A token for Studio's channel inspector: the public anon key, or a 10-minute service_role token
     * (every channel and table, bypassing RLS and channel policies; issuing one is audited). To act
     * as a user, Studio starts an impersonation instead.
     */
    app.post('/admin/v1/realtime/inspector-token', async (req) => {
      const c = await requireService(this.ctx, req);
      const role = String((req.body as { role?: unknown } | undefined)?.role ?? '');
      if (role === 'anon') {
        // With legacy JWT keys turned off, the server's own publishable key.
        const legacy = this.ctx.cfg.apiKeys.legacyEnabled || !this.ctx.apiKeys;
        const key = legacy ? await this.ctx.jwt.anonKey : this.ctx.apiKeys!.internal.publishable;
        return { role, access_token: key, expires_at: null };
      }
      if (role !== 'service_role') throw new ApiError(400, 'role must be anon or service_role');
      const ttl = 600;
      const token = await this.ctx.jwt.signClaims({ role: 'service_role', inspector: true }, ttl);
      await audit(this.ctx, req, c, 'realtime.inspector.token', 'service_role', { minutes: ttl / 60 });
      return { role, access_token: token, expires_at: Math.floor(Date.now() / 1000) + ttl };
    });

    // Server-side broadcast, e.g. from a backend job. Private topics require send permission.
    app.post('/realtime/v1/api/broadcast', async (req, reply) => {
      const claims = await claimsFor(this.ctx, req);
      const body = (req.body ?? {}) as { messages?: unknown };
      if (!Array.isArray(body.messages) || body.messages.length === 0 || body.messages.length > 100) {
        throw new ApiError(400, 'messages must be an array of 1–100 items');
      }
      for (const m of body.messages as Record<string, unknown>[]) {
        const topic = String(m.topic ?? '');
        const priv = m.private === true;
        if (priv && claims.role !== 'service_role' && !(await this.channels.authorize(claims, topic)).write) {
          throw new ApiError(403, `Not authorized to send on private channel "${topic}"`);
        }
        if (!priv && claims.role === 'anon') {
          // Anonymous keys may only broadcast through WebSocket channels (rate limited per connection).
          await requireService(this.ctx, req);
        }
        await this.channels.serverBroadcast(topic, String(m.event ?? ''), m.payload, priv);
      }
      return reply.code(202).send({ sent: (body.messages as unknown[]).length });
    });

    app.get('/realtime/v1/websocket', { websocket: true }, async (socket, req) => {
      const q = req.query as Record<string, string>;
      let claims: Claims;
      try {
        const token = q.access_token || q.apikey;
        if (!token) throw new ApiError(401, 'apikey query parameter required');
        claims = await this.ctx.jwt.verify(token);
      } catch (e) {
        send(socket, { type: 'error', code: 'unauthorized', message: (e as Error).message });
        socket.close(4001, 'unauthorized');
        return;
      }
      // Quotas (design 12): per server, per IP and per signed-in user.
      const quota = this.ctx.cfg.realtime;
      const user = typeof claims.sub === 'string' ? claims.sub : null;
      const n = (this.perIp.get(req.ip) ?? 0) + 1;
      const nu = user ? (this.perUser.get(user) ?? 0) + 1 : 0;
      const refuse =
        this.conns.size >= quota.maxConnections
          ? 'server'
          : n > quota.maxConnectionsPerIp && !this.ctx.sentinel.isAllowlisted(req.ip)
            ? 'ip'
            : user && nu > quota.maxConnectionsPerUser
              ? 'user'
              : null;
      if (refuse) {
        realtimeStats.quotaRejections++;
        debugLog.add({ conn: '-', kind: 'quota', detail: { quota: refuse, ip: req.ip, user } });
        if (refuse === 'ip') this.ctx.sentinel.record({ ip: req.ip, kind: 'realtime_conn_flood', severity: 3 });
        send(socket, { type: 'error', code: 'too_many_connections', message: `Connection limit reached (${refuse})` });
        socket.close(4029, 'too many connections');
        return;
      }
      this.perIp.set(req.ip, n);
      if (user) this.perUser.set(user, nu);
      // Supabase's client (realtime-js) speaks Phoenix channels and says so with vsn (design 10).
      const vsn = q.vsn === '2.0.0' ? '2.0.0' : q.vsn ? '1.0.0' : undefined;
      const session: PhoenixSession | undefined = vsn
        ? { codec: new PhoenixCodec(vsn), topics: new Map(), subTopic: new Map(), nextSubId: 0 }
        : undefined;
      const conn: Conn = {
        id: randomUUID(),
        ws: session ? phoenixFacade(socket, session, this.ctx.schema) : socket,
        claims,
        ip: req.ip,
        subs: new Map(),
        joins: new Map(),
        bucket: { tokens: this.ctx.cfg.realtime.maxEventsPerSecond * 2, at: Date.now() },
        socket,
        protocol: session ? 'phoenix' : 'bauta',
        connectedAt: new Date(),
        messagesIn: 0,
        trace: (req as typeof req & { trace?: { traceId: string; spanId: string; keep: boolean } }).trace,
      };
      tagSocket(socket, conn.id);
      tagSocket(conn.ws, conn.id);
      this.conns.add(conn);
      this.armExpiry(conn);
      realtimeStats.connects++;
      debugLog.add({
        conn: conn.id,
        kind: 'connect',
        detail: { ip: req.ip, role: claims.role, protocol: conn.protocol },
      });
      socket.on('close', (code) => {
        clearTimeout(conn.expiry);
        this.conns.delete(conn);
        realtimeStats.disconnects++;
        debugLog.add({ conn: conn.id, kind: 'disconnect', detail: { code } });
        this.channels.disconnect(conn);
        const left = (this.perIp.get(req.ip) ?? 1) - 1;
        if (left <= 0) this.perIp.delete(req.ip);
        else this.perIp.set(req.ip, left);
        if (user) {
          const lu = (this.perUser.get(user) ?? 1) - 1;
          if (lu <= 0) this.perUser.delete(user);
          else this.perUser.set(user, lu);
        }
      });
      if (session) {
        socket.on('message', (raw, isBinary) => void this.onPhoenix(conn, socket, session, raw as Buffer, isBinary));
        return;
      }
      socket.on('message', (raw) => void this.onMessage(conn, raw.toString()));
      send(socket, { type: 'connected', role: claims.role });
    });
  }

  /** One Phoenix frame from a Supabase client (design 10). */
  /** One message may carry the largest broadcast payload allowed (REALTIME_MAX_PAYLOAD_BYTES), plus its envelope. */
  private get maxMessageBytes() {
    return Math.max(16_000, this.ctx.cfg.realtime.maxPayloadBytes + 16 * 1024);
  }

  private async onPhoenix(conn: Conn, socket: WebSocket, session: PhoenixSession, raw: Buffer, isBinary: boolean) {
    realtimeStats.messagesIn++;
    conn.messagesIn++;
    if (raw.length > this.maxMessageBytes) return;
    let f: PhoenixFrame | undefined;
    try {
      f = session.codec.decode(raw, isBinary);
    } catch {
      return;
    }
    if (!f) return;
    const frame = f;
    const write = (x: PhoenixFrame) => {
      if (socket.readyState !== 1) return;
      // Replies are small, but a client this far behind gets nothing more (see pressure.ts).
      if (socket.bufferedAmount > pressure.maxBuffer) return void realtimeStats.dropped++;
      realtimeStats.messagesOut++;
      socket.send(session.codec.encode(x));
    };
    const reply = (status: 'ok' | 'error', response: Record<string, unknown>) => {
      if (status === 'error') realtimeStats.errors++;
      write({
        join_ref: frame.join_ref,
        ref: frame.ref,
        topic: frame.topic,
        event: 'phx_reply',
        payload: { status, response },
      });
    };
    const name = channelName(frame.topic);
    const p = frame.payload as Record<string, any>;
    const dropTopic = (topic: string) => {
      const t = session.topics.get(topic);
      if (!t) return;
      for (const id of t.subIds) {
        conn.subs.delete(id);
        session.subTopic.delete(id);
      }
      session.topics.delete(topic);
      this.channels.leave(conn, channelName(topic));
    };
    try {
      if (frame.topic === 'phoenix') {
        if (frame.event === 'heartbeat') reply('ok', {});
        return;
      }
      switch (frame.event) {
        case 'phx_join': {
          if (typeof p.access_token === 'string' && p.access_token) {
            conn.claims = await this.ctx.jwt.verify(p.access_token);
            this.armExpiry(conn);
          }
          const config = (p.config ?? {}) as Record<string, any>;
          dropTopic(frame.topic);
          session.topics.set(frame.topic, { joinRef: frame.join_ref, subIds: [] });
          try {
            await this.channels.join(conn, {
              topic: name,
              config: { private: config.private === true, broadcast: config.broadcast, presence: config.presence },
            });
            realtimeStats.joins++;
            const wanted = Array.isArray(config.postgres_changes)
              ? (config.postgres_changes as Record<string, unknown>[])
              : [];
            const response = [];
            for (const pc of wanted) {
              if (conn.subs.size >= this.ctx.cfg.realtime.maxSubscriptionsPerConnection)
                throw new ApiError(400, 'too many subscriptions');
              const schemaName = typeof pc.schema === 'string' && pc.schema !== '*' ? pc.schema : 'public';
              if (schemaName !== 'public') throw new ApiError(400, 'Changes are available for the public schema');
              const table = typeof pc.table === 'string' && pc.table && pc.table !== '*' ? pc.table : '*';
              const filter = parseChangeFilter(pc.filter);
              if (table !== '*') {
                const t = await this.ctx.schema.table(table);
                if (!t) throw new ApiError(404, `unknown table ${table}`);
                whereClause(t, filter, new Params());
              }
              const id = String(++session.nextSubId);
              conn.subs.set(id, { id, table, events: new Set([String(pc.event ?? '*').toUpperCase()]), filter });
              session.subTopic.set(id, frame.topic);
              session.topics.get(frame.topic)!.subIds.push(id);
              response.push({ id: Number(id), event: pc.event, schema: pc.schema, table: pc.table, filter: pc.filter });
              debugLog.add({
                conn: conn.id,
                kind: 'subscribe',
                topic: name,
                detail: { table, event: pc.event ?? '*', filter },
              });
            }
            reply('ok', { postgres_changes: response });
            if (wanted.length)
              write({
                join_ref: frame.join_ref,
                ref: null,
                topic: frame.topic,
                event: 'system',
                payload: {
                  status: 'ok',
                  message: 'Subscribed to PostgreSQL',
                  extension: 'postgres_changes',
                  channel: name,
                },
              });
          } catch (e) {
            dropTopic(frame.topic);
            debugLog.add({
              conn: conn.id,
              kind: 'error',
              topic: name,
              detail: { event: 'phx_join', message: (e as Error).message },
            });
            reply('error', { reason: (e as Error).message });
          }
          return;
        }
        case 'broadcast': {
          await this.channels.broadcast(conn, { topic: name, event: p.event, payload: p.payload });
          if (frame.ref) reply('ok', {});
          return;
        }
        case 'presence': {
          const join = conn.joins.get(name);
          if (p.event === 'untrack') {
            if (join) await this.channels.untrack(conn, join);
          } else await this.channels.track(conn, { topic: name, payload: p.payload });
          reply('ok', {});
          return;
        }
        case 'access_token': {
          if (typeof p.access_token === 'string' && p.access_token) {
            conn.claims = await this.ctx.jwt.verify(p.access_token);
            this.armExpiry(conn);
          }
          if (frame.ref) reply('ok', {});
          return;
        }
        case 'phx_leave': {
          dropTopic(frame.topic);
          reply('ok', {});
          write({ join_ref: frame.join_ref, ref: null, topic: frame.topic, event: 'phx_close', payload: {} });
          return;
        }
        default:
          reply('error', { reason: `unknown event ${frame.event}` });
      }
    } catch (e) {
      debugLog.add({
        conn: conn.id,
        kind: 'error',
        topic: name,
        detail: { event: frame.event, message: (e as Error).message },
      });
      reply('error', { reason: (e as Error).message });
    }
  }

  private async onMessage(conn: Conn, raw: string) {
    realtimeStats.messagesIn++;
    conn.messagesIn++;
    if (Buffer.byteLength(raw) > this.maxMessageBytes)
      return send(conn.ws, { type: 'error', message: 'message too large' });
    let msg: Record<string, unknown>;
    try {
      msg = JSON.parse(raw);
    } catch {
      return send(conn.ws, { type: 'error', message: 'invalid JSON' });
    }
    const id = String(msg.id ?? '').slice(0, 64);
    try {
      if (msg.type === 'subscribe') {
        if (conn.subs.size >= this.ctx.cfg.realtime.maxSubscriptionsPerConnection)
          throw new ApiError(400, 'too many subscriptions');
        const table = String(msg.table ?? '');
        const t = await this.ctx.schema.table(table);
        if (!t) throw new ApiError(404, `unknown table ${table}`);
        const filter = (msg.filter && typeof msg.filter === 'object' ? msg.filter : {}) as Record<string, string>;
        whereClause(t, filter, new Params()); // validate now, fail fast
        const events = new Set(
          (Array.isArray(msg.events) ? msg.events : [msg.event ?? '*']).map((e) => String(e).toUpperCase()),
        );
        conn.subs.set(id, { id, table, events, filter });
        debugLog.add({ conn: conn.id, kind: 'subscribe', detail: { table, events: [...events], filter } });
        send(conn.ws, { type: 'subscribed', id });
      } else if (msg.type === 'unsubscribe') {
        conn.subs.delete(id);
        send(conn.ws, { type: 'unsubscribed', id });
      } else if (msg.type === 'join') {
        send(conn.ws, { type: 'joined', id, ...(await this.channels.join(conn, msg)) });
        realtimeStats.joins++;
      } else if (msg.type === 'leave') {
        this.channels.leave(conn, String(msg.topic ?? ''));
        send(conn.ws, { type: 'left', id, topic: msg.topic });
      } else if (msg.type === 'broadcast') {
        if (await this.channels.broadcast(conn, msg)) send(conn.ws, { type: 'ack', id });
      } else if (msg.type === 'presence') {
        const join = conn.joins.get(String(msg.topic ?? ''));
        if (msg.event === 'untrack' && join) await this.channels.untrack(conn, join);
        else await this.channels.track(conn, msg);
        send(conn.ws, { type: 'ack', id });
      } else if (msg.type === 'ping') {
        send(conn.ws, { type: 'pong', id });
      } else {
        throw new ApiError(400, 'unknown message type');
      }
    } catch (e) {
      debugLog.add({
        conn: conn.id,
        kind: 'error',
        topic: typeof msg.topic === 'string' ? msg.topic : undefined,
        detail: { type: msg.type, message: (e as Error).message },
      });
      send(conn.ws, { type: 'error', id, message: (e as Error).message });
    }
  }
}

function send(ws: WebSocket, msg: unknown) {
  deliver(ws, msg);
}
