import { realtimeStats } from './stats.js';
import pg from 'pg';
import type { FastifyInstance } from 'fastify';
import type { WebSocket } from 'ws';
import type { Ctx } from '../context.js';
import type { Claims } from '../db/index.js';
import { ApiError, Params, qualified, whereClause } from '../rest/query.js';
import { ident } from '../db/index.js';
import { randomUUID } from 'node:crypto';
import { requireService, claimsFor } from '../context.js';
import { Channels, type ChannelConn } from './channels.js';

interface Subscription {
  id: string;
  table: string;
  events: Set<string>;
  filter: Record<string, string>;
}

interface Conn extends ChannelConn {
  subs: Map<string, Subscription>;
}

interface Change {
  schema: string;
  table: string;
  type: 'INSERT' | 'UPDATE' | 'DELETE';
  pk: Record<string, unknown>;
}

const MAX_SUBS_PER_CONN = 100;
const MAX_CONNS_PER_IP = 50;

/**
 * Realtime change feed. Postgres triggers NOTIFY only primary keys; for each
 * subscriber the row is re-read *as that subscriber*, so RLS decides what they
 * see. DELETE events carry only the primary key (the row no longer exists to
 * be checked), which is the same trade-off Supabase makes.
 */
export class Realtime {
  private conns = new Set<Conn>();
  private perIp = new Map<string, number>();
  private listener?: pg.Client;
  private stopped = false;
  readonly channels: Channels;

  constructor(private ctx: Ctx) {
    this.channels = new Channels(ctx);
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

  async start() {
    await this.connectListener();
    this.channels.start();
  }

  private async connectListener() {
    const client = new pg.Client({ connectionString: this.ctx.cfg.databaseUrl });
    client.on('error', (e) => this.ctx.log.warn(`realtime: listener error: ${e.message}`));
    client.on('end', () => {
      if (this.listener === client) this.listener = undefined;
      if (!this.stopped) this.scheduleReconnect(1);
    });
    await client.connect();
    await client.query('LISTEN stopalava_realtime');
    await client.query('LISTEN stopalava_broadcast');
    client.on('notification', (n) => {
      if (!n.payload) return;
      if (n.channel === 'stopalava_broadcast') return this.channels.onNotify(n.payload);
      try {
        void this.dispatch(JSON.parse(n.payload));
      } catch {
        /* ignore malformed */
      }
    });
    this.listener = client;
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
    this.channels.stop();
    for (const c of this.conns) c.ws.close(1001, 'server shutting down');
    await this.listener?.end().catch(() => {});
  }

  private async dispatch(change: Change) {
    if (change.schema !== 'public') return;
    const t = await this.ctx.schema.table(change.table);
    if (!t) return;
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
        if (sub.table !== change.table || !(sub.events.has('*') || sub.events.has(change.type))) continue;
        if (change.type === 'DELETE') {
          send(conn.ws, { type: 'change', id: sub.id, table: change.table, event: 'DELETE', old: change.pk });
          continue;
        }
        try {
          const p = new Params();
          const pkConds = Object.entries(change.pk).map(([k, v]) => `${ident(k)} = ${p.add(v)}`);
          if (pkConds.length === 0) continue; // tables need a primary key for realtime
          const filter = whereClause(t, sub.filter, p);
          const sql = `SELECT * FROM ${qualified(t)} WHERE ${pkConds.join(' AND ')}${filter ? ' AND ' + filter.replace(/^ WHERE /, '') : ''}`;
          const rows = await this.ctx.db.asUser(conn.claims, async (c) => (await c.query(sql, p.values)).rows);
          if (rows.length)
            send(conn.ws, { type: 'change', id: sub.id, table: change.table, event: change.type, record: rows[0] });
        } catch {
          /* subscriber lacks privileges or the row vanished: deliver nothing */
        }
      }
    }
  }

  register(app: FastifyInstance) {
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
      const n = (this.perIp.get(req.ip) ?? 0) + 1;
      if (n > MAX_CONNS_PER_IP && !this.ctx.sentinel.isAllowlisted(req.ip)) {
        this.ctx.sentinel.record({ ip: req.ip, kind: 'realtime_conn_flood', severity: 3 });
        socket.close(4029, 'too many connections');
        return;
      }
      this.perIp.set(req.ip, n);
      const conn: Conn = {
        id: randomUUID(),
        ws: socket,
        claims,
        ip: req.ip,
        subs: new Map(),
        joins: new Map(),
        bucket: { tokens: 50, at: Date.now() },
      };
      this.conns.add(conn);
      realtimeStats.connects++;
      socket.on('close', () => {
        this.conns.delete(conn);
        realtimeStats.disconnects++;
        this.channels.disconnect(conn);
        const left = (this.perIp.get(req.ip) ?? 1) - 1;
        if (left <= 0) this.perIp.delete(req.ip);
        else this.perIp.set(req.ip, left);
      });
      socket.on('message', (raw) => void this.onMessage(conn, raw.toString()));
      send(socket, { type: 'connected', role: claims.role });
    });
  }

  private async onMessage(conn: Conn, raw: string) {
    realtimeStats.messagesIn++;
    if (raw.length > 16_000) return send(conn.ws, { type: 'error', message: 'message too large' });
    let msg: Record<string, unknown>;
    try {
      msg = JSON.parse(raw);
    } catch {
      return send(conn.ws, { type: 'error', message: 'invalid JSON' });
    }
    const id = String(msg.id ?? '').slice(0, 64);
    try {
      if (msg.type === 'subscribe') {
        if (conn.subs.size >= MAX_SUBS_PER_CONN) throw new ApiError(400, 'too many subscriptions');
        const table = String(msg.table ?? '');
        const t = await this.ctx.schema.table(table);
        if (!t) throw new ApiError(404, `unknown table ${table}`);
        const filter = (msg.filter && typeof msg.filter === 'object' ? msg.filter : {}) as Record<string, string>;
        whereClause(t, filter, new Params()); // validate now, fail fast
        const events = new Set(
          (Array.isArray(msg.events) ? msg.events : [msg.event ?? '*']).map((e) => String(e).toUpperCase()),
        );
        conn.subs.set(id, { id, table, events, filter });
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
      send(conn.ws, { type: 'error', id, message: (e as Error).message });
    }
  }
}

function send(ws: WebSocket, msg: unknown) {
  realtimeStats.messagesOut++;
  if ((msg as { type?: string })?.type === 'error') realtimeStats.errors++;
  if (ws.readyState === 1) ws.send(JSON.stringify(msg));
}
