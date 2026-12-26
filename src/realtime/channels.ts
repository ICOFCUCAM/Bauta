import { recordAuthz } from './stats.js';
import { debugLog, preview } from './debug.js';
import { deliver } from './pressure.js';
import { randomBytes, randomUUID } from 'node:crypto';
import type { WebSocket } from 'ws';
import type { Ctx } from '../context.js';
import type { Claims } from '../db/index.js';
import { ApiError } from '../rest/query.js';

/** A WebSocket connection as far as channels are concerned. */
export interface ChannelConn {
  id: string;
  ws: WebSocket;
  claims: Claims;
  ip: string;
  joins: Map<string, Join>;
  /** Token bucket for broadcasts from this client. */
  bucket: { tokens: number; at: number };
  /** Token bucket for presence updates from this client (created on first use). */
  presenceBucket?: { tokens: number; at: number };
  /** The trace of the request that opened the connection (M3.4): joins are spans in it. */
  trace?: { traceId: string; spanId: string; keep: boolean };
}

interface Join {
  topic: string;
  private: boolean;
  self: boolean;
  ack: boolean;
  presenceKey: string;
  /** May send broadcasts (an INSERT policy on realtime.messages for extension 'broadcast'). */
  canSend: boolean;
  /** May track presence (an INSERT policy for extension 'presence'). */
  canTrack: boolean;
  /** Receives broadcasts (SELECT for 'broadcast'). */
  readBroadcast: boolean;
  /** Receives presence (SELECT for 'presence'). */
  readPresence: boolean;
  /** This connection's presence ref in this channel, when tracking. */
  presenceRef?: string;
}

interface PresenceEntry {
  key: string;
  meta: Record<string, unknown>;
  instance: string;
  seenAt: number;
}

/** Wire format of cross-instance messages carried by NOTIFY. */
interface Wire {
  i: string; // origin instance ('db' for realtime.send)
  k: 'b' | 'pj' | 'pl' | 'ps';
  t?: string; // topic
  v?: boolean; // private
  e?: string; // event
  p?: unknown; // payload
  c?: string; // sender connection id
  r?: string; // presence ref
  key?: string;
  m?: Record<string, unknown>;
  all?: { t: string; v: boolean; r: string; key: string; m: Record<string, unknown> }[];
}

const PRESENCE_SYNC_MS = 15_000;
const PRESENCE_EXPIRY_MS = 45_000;
const TOPIC_RE = /^[\w:.\-/@]{1,255}$/;

const channelKey = (topic: string, priv: boolean) => `${priv ? 'p' : 'o'}:${topic}`;

/**
 * Broadcast and Presence. Messages fan out through Postgres NOTIFY so every
 * BautaBase instance delivers them; presence is gossiped the same way with
 * periodic re-announcement, and entries from instances that stop announcing
 * expire. Private channels are authorized by RLS on realtime.messages.
 */
/** Messages this size or larger don't fit in NOTIFY (8000 bytes, less some headroom). */
const LARGE_MESSAGE_BYTES = 7900;

export class Channels {
  readonly instance = randomUUID();
  private members = new Map<string, Set<ChannelConn>>();
  private presence = new Map<string, Map<string, PresenceEntry>>(); // channelKey -> ref -> entry
  private timer?: NodeJS.Timeout;

  constructor(private ctx: Ctx) {}

  start() {
    this.timer = setInterval(() => void this.sync(), PRESENCE_SYNC_MS);
    this.timer.unref();
  }

  stop() {
    if (this.timer) clearInterval(this.timer);
  }

  // ------------------------------------------------------------------ authorization

  /**
   * Evaluate the caller's RLS policies on realtime.messages for this topic, as Supabase does, for
   * each extension: SELECT on 'broadcast' rows lets them receive broadcasts, on 'presence' rows
   * receive presence; INSERT lets them send broadcasts or track presence. Either SELECT lets them
   * join. Runs in a transaction that is always rolled back.
   */
  async authorize(
    claims: Claims,
    topic: string,
  ): Promise<{ read: boolean; write: boolean; presenceRead: boolean; presenceWrite: boolean }> {
    if (claims.role === 'service_role') return { read: true, write: true, presenceRead: true, presenceWrite: true };
    const started = performance.now();
    let result = { read: false, write: false, presenceRead: false, presenceWrite: false };
    const client = await this.ctx.db.pool.connect();
    try {
      await client.query('BEGIN');
      const probes = await client.query<{ id: string; extension: string }>(
        `INSERT INTO realtime.messages (topic, extension, private)
         VALUES ($1, 'broadcast', true), ($1, 'presence', true) RETURNING id, extension`,
        [topic],
      );
      const idOf = (ext: string) => probes.rows.find((r) => r.extension === ext)!.id;
      const role = claims.role === 'authenticated' ? 'authenticated' : 'anon';
      await client.query(`SET LOCAL ROLE ${role}`);
      await client.query(`SELECT set_config('request.jwt.claims', $1, true), set_config('realtime.topic', $2, true)`, [
        JSON.stringify(claims),
        topic,
      ]);
      const canRead = async (ext: string) =>
        (await client.query(`SELECT 1 FROM realtime.messages WHERE id = $1`, [idOf(ext)])).rowCount === 1;
      const canInsert = async (ext: string) => {
        await client.query('SAVEPOINT w');
        try {
          await client.query(`INSERT INTO realtime.messages (topic, extension, private) VALUES ($1, $2, true)`, [
            topic,
            ext,
          ]);
          await client.query('RELEASE SAVEPOINT w');
          return true;
        } catch {
          await client.query('ROLLBACK TO SAVEPOINT w');
          return false;
        }
      };
      result = {
        read: await canRead('broadcast'),
        write: await canInsert('broadcast'),
        presenceRead: await canRead('presence'),
        presenceWrite: await canInsert('presence'),
      };
      return result;
    } finally {
      await client.query('ROLLBACK').catch(() => {});
      client.release();
      // How long RLS on realtime.messages takes to decide, for the Realtime dashboard and alerts.
      recordAuthz(performance.now() - started, result.read || result.presenceRead);
    }
  }

  /** Channels with members on this server, for the debugger. */
  list() {
    return [...this.members].map(([key, conns]) => ({
      topic: key.slice(2),
      private: key.startsWith('p:'),
      members: conns.size,
      presence: this.presence.get(key)?.size ?? 0,
    }));
  }

  // ------------------------------------------------------------------ client messages

  /** Join a channel; the join (and its policy check) is a span in the connection's trace. */
  async join(conn: ChannelConn, msg: Record<string, any>): Promise<Record<string, unknown>> {
    const start = performance.now();
    let failed: Error | undefined;
    try {
      return await this.joinChannel(conn, msg);
    } catch (e) {
      failed = e as Error;
      throw e;
    } finally {
      const t = conn.trace;
      if (t && (t.keep || failed))
        this.ctx.telemetry?.addDetachedSpan(t.traceId, {
          span_id: randomBytes(8).toString('hex'),
          parent_id: t.spanId,
          name: `realtime join ${String(msg.topic ?? '').slice(0, 100)}`,
          service: 'realtime',
          start,
          duration_ms: performance.now() - start,
          status: failed ? 'error' : 'ok',
          attrs: {
            private: (msg.config as { private?: boolean } | undefined)?.private === true,
            ...(failed ? { error: failed.message.slice(0, 200) } : {}),
          },
        });
    }
  }

  private async joinChannel(conn: ChannelConn, msg: Record<string, any>): Promise<Record<string, unknown>> {
    const topic = String(msg.topic ?? '');
    if (!TOPIC_RE.test(topic)) throw new ApiError(400, 'Invalid topic');
    if (conn.joins.size >= this.ctx.cfg.realtime.maxChannelsPerConnection && !conn.joins.has(topic))
      throw new ApiError(400, 'Too many channels joined');
    const config = (msg.config ?? {}) as Record<string, any>;
    const priv = config.private === true;
    if (!priv && this.ctx.cfg.realtime.privateOnly && conn.claims.role !== 'service_role') {
      debugLog.add({ conn: conn.id, kind: 'join_denied', topic, detail: { private: false, reason: 'private_only' } });
      throw new ApiError(403, `Only private channels can be joined: set config.private to true for "${topic}"`);
    }
    let canSend = true;
    let canTrack = true;
    let readBroadcast = true;
    let readPresence = true;
    if (priv) {
      const perms = await this.authorize(conn.claims, topic);
      if (!perms.read && !perms.presenceRead) {
        this.ctx.sentinel.record({ ip: conn.ip, kind: 'realtime_denied', severity: 2, detail: { topic } });
        debugLog.add({ conn: conn.id, kind: 'join_denied', topic, detail: { private: true, role: conn.claims.role } });
        throw new ApiError(403, `Not authorized to join private channel "${topic}"`);
      }
      canSend = perms.write;
      canTrack = perms.presenceWrite;
      readBroadcast = perms.read;
      readPresence = perms.presenceRead;
    }
    const key = channelKey(topic, priv);
    this.leave(conn, topic);
    const join: Join = {
      topic,
      private: priv,
      self: config.broadcast?.self === true,
      ack: config.broadcast?.ack === true,
      presenceKey: String(config.presence?.key ?? conn.claims.sub ?? conn.id).slice(0, 255),
      canSend,
      canTrack,
      readBroadcast,
      readPresence,
    };
    conn.joins.set(topic, join);
    if (!this.members.has(key)) this.members.set(key, new Set());
    this.members.get(key)!.add(conn);
    if (readPresence) send(conn.ws, { type: 'presence_state', topic, state: this.state(key) });
    debugLog.add({
      conn: conn.id,
      kind: 'join',
      topic,
      detail: { private: priv, can_send: canSend, role: conn.claims.role },
    });
    return { topic, private: priv, can_send: canSend, can_track: canTrack };
  }

  leave(conn: ChannelConn, topic: string) {
    const join = conn.joins.get(topic);
    if (!join) return;
    if (join.presenceRef) void this.untrack(conn, join);
    conn.joins.delete(topic);
    debugLog.add({ conn: conn.id, kind: 'leave', topic });
    const key = channelKey(topic, join.private);
    this.members.get(key)?.delete(conn);
    if (this.members.get(key)?.size === 0) this.members.delete(key);
  }

  disconnect(conn: ChannelConn) {
    for (const topic of [...conn.joins.keys()]) this.leave(conn, topic);
  }

  /**
   * Token buckets per connection (one for broadcasts, one for presence), so one client can't
   * flood a channel. The rates are read on each message, so a settings change applies at once.
   */
  private allow(conn: ChannelConn, kind: 'broadcast' | 'presence'): boolean {
    const rate =
      kind === 'broadcast'
        ? this.ctx.cfg.realtime.maxEventsPerSecond
        : this.ctx.cfg.realtime.maxPresenceEventsPerSecond;
    const now = Date.now();
    const b = kind === 'broadcast' ? conn.bucket : (conn.presenceBucket ??= { tokens: rate * 2, at: now });
    b.tokens = Math.min(rate * 2, b.tokens + ((now - b.at) / 1000) * rate);
    b.at = now;
    if (b.tokens < 1) return false;
    b.tokens -= 1;
    return true;
  }

  private requireJoin(conn: ChannelConn, msg: Record<string, any>, kind: 'broadcast' | 'presence'): Join {
    const join = conn.joins.get(String(msg.topic ?? ''));
    if (!join) throw new ApiError(400, 'Join the channel first');
    if (kind === 'presence' ? !join.canTrack : !join.canSend)
      throw new ApiError(
        403,
        kind === 'presence'
          ? 'Not authorized to track presence on this channel'
          : 'Not authorized to send on this channel',
      );
    if (!this.allow(conn, kind)) {
      this.ctx.sentinel.record({ ip: conn.ip, kind: 'realtime_rate_limited', severity: 2 });
      throw new ApiError(429, 'Too many realtime messages');
    }
    return join;
  }

  async broadcast(conn: ChannelConn, msg: Record<string, any>) {
    const join = this.requireJoin(conn, msg, 'broadcast');
    const event = String(msg.event ?? '').slice(0, 100);
    if (!event) throw new ApiError(400, 'event is required');
    const payload = msg.payload ?? {};
    const max = this.ctx.cfg.realtime.maxPayloadBytes;
    if (Buffer.byteLength(JSON.stringify(payload)) > max) {
      throw new ApiError(413, `Broadcast payload exceeds ${max} bytes`);
    }
    await this.publish({ i: this.instance, k: 'b', t: join.topic, v: join.private, e: event, p: payload, c: conn.id });
    debugLog.add({
      conn: conn.id,
      kind: 'broadcast',
      topic: join.topic,
      detail: {
        event,
        bytes: Buffer.byteLength(JSON.stringify(payload)),
        ...(join.private ? { private: true } : { payload: preview(payload) }),
      },
    });
    return join.ack;
  }

  async track(conn: ChannelConn, msg: Record<string, any>) {
    const join = this.requireJoin(conn, msg, 'presence');
    const meta = (msg.payload ?? {}) as Record<string, unknown>;
    if (typeof meta !== 'object' || Array.isArray(meta)) throw new ApiError(400, 'payload must be an object');
    if (Buffer.byteLength(JSON.stringify(meta)) > 1024) throw new ApiError(413, 'Presence state exceeds 1024 bytes');
    join.presenceRef ??= randomUUID();
    debugLog.add({ conn: conn.id, kind: 'presence', topic: join.topic, detail: { key: join.presenceKey } });
    await this.publish({
      i: this.instance,
      k: 'pj',
      t: join.topic,
      v: join.private,
      r: join.presenceRef,
      key: join.presenceKey,
      m: meta,
    });
  }

  async untrack(conn: ChannelConn, join: Join) {
    if (!join.presenceRef) return;
    const ref = join.presenceRef;
    join.presenceRef = undefined;
    await this.publish({ i: this.instance, k: 'pl', t: join.topic, v: join.private, r: ref });
  }

  /** Server-side broadcast (HTTP API). */
  async serverBroadcast(topic: string, event: string, payload: unknown, priv: boolean) {
    if (!TOPIC_RE.test(topic)) throw new ApiError(400, 'Invalid topic');
    if (Buffer.byteLength(JSON.stringify(payload ?? {})) > this.ctx.cfg.realtime.maxPayloadBytes)
      throw new ApiError(413, 'Payload too large');
    await this.publish({ i: this.instance, k: 'b', t: topic, v: priv, e: event.slice(0, 100), p: payload ?? {} });
  }

  // ------------------------------------------------------------------ fan-out

  private async publish(w: Wire) {
    const text = JSON.stringify(w);
    // NOTIFY refuses payloads of 8000 bytes or more: a larger message is stored, and its id notified.
    if (Buffer.byteLength(text) < LARGE_MESSAGE_BYTES) {
      await this.ctx.db.query(`SELECT pg_notify('bauta_broadcast', $1)`, [text]);
      return;
    }
    await this.ctx.db.query(
      `WITH m AS (INSERT INTO bauta.realtime_messages (wire) VALUES ($1) RETURNING id)
       SELECT pg_notify('bauta_broadcast', json_build_object('L', id)::text) FROM m`,
      [text],
    );
    if (Date.now() - this.prunedAt > 60_000) {
      this.prunedAt = Date.now();
      await this.ctx.db
        .query(`DELETE FROM bauta.realtime_messages WHERE created_at < now() - interval '1 minute'`)
        .catch(() => undefined);
    }
  }

  private prunedAt = 0;

  /** Every instance (including the sender's) receives every message here. */
  onNotify(raw: string) {
    let w: Wire;
    try {
      w = JSON.parse(raw);
    } catch {
      return;
    }
    const large = (w as unknown as { L?: unknown }).L;
    if (typeof large === 'number' || typeof large === 'string') {
      // A stored large message: read it, then handle it like any other.
      void this.ctx.db
        .query<{ wire: string }>(`SELECT wire FROM bauta.realtime_messages WHERE id = $1`, [large])
        .then((r) => r.rows[0] && this.onNotify(r.rows[0].wire))
        .catch(() => undefined);
      return;
    }
    if (w.k === 'b' && w.t) {
      const key = channelKey(w.t, w.v !== false);
      for (const conn of this.members.get(key) ?? []) {
        const join = conn.joins.get(w.t);
        if (!join) continue;
        if (conn.id === w.c && !join.self) continue;
        if (!join.readBroadcast) continue;
        send(conn.ws, { type: 'broadcast', topic: w.t, event: w.e, payload: w.p });
      }
    } else if (w.k === 'pj' && w.t && w.r && w.key) {
      const key = channelKey(w.t, w.v === true);
      if (!this.presence.has(key)) this.presence.set(key, new Map());
      const existed = this.presence.get(key)!.has(w.r);
      this.presence.get(key)!.set(w.r, { key: w.key, meta: w.m ?? {}, instance: w.i, seenAt: Date.now() });
      this.diff(key, w.t, { [w.key]: [{ ...w.m, presence_ref: w.r }] }, {}, existed);
    } else if (w.k === 'pl' && w.t && w.r) {
      const key = channelKey(w.t, w.v === true);
      const entry = this.presence.get(key)?.get(w.r);
      if (!entry) return;
      this.presence.get(key)!.delete(w.r);
      this.diff(key, w.t, {}, { [entry.key]: [{ ...entry.meta, presence_ref: w.r }] });
    } else if (w.k === 'ps' && w.all) {
      // Periodic re-announcement from an instance: refresh liveness.
      for (const e of w.all) {
        const key = channelKey(e.t, e.v);
        if (!this.presence.has(key)) this.presence.set(key, new Map());
        const known = this.presence.get(key)!.get(e.r);
        this.presence.get(key)!.set(e.r, { key: e.key, meta: e.m, instance: w.i, seenAt: Date.now() });
        if (!known) this.diff(key, e.t, { [e.key]: [{ ...e.m, presence_ref: e.r }] }, {});
      }
    }
  }

  private diff(
    key: string,
    topic: string,
    joins: Record<string, unknown[]>,
    leaves: Record<string, unknown[]>,
    isUpdate = false,
  ) {
    for (const conn of this.members.get(key) ?? []) {
      if (conn.joins.get(topic)?.readPresence === false) continue;
      send(conn.ws, { type: 'presence_diff', topic, joins, leaves, ...(isUpdate && { update: true }) });
    }
  }

  private state(key: string): Record<string, unknown[]> {
    const out: Record<string, unknown[]> = {};
    for (const [ref, e] of this.presence.get(key) ?? []) (out[e.key] ??= []).push({ ...e.meta, presence_ref: ref });
    return out;
  }

  /** Re-announce local presences and expire those from instances that went away. */
  private async sync() {
    const all: NonNullable<Wire['all']> = [];
    const now = Date.now();
    for (const [key, entries] of this.presence) {
      for (const [ref, e] of entries) {
        if (e.instance === this.instance) {
          e.seenAt = now;
          all.push({ t: key.slice(2), v: key.startsWith('p:'), r: ref, key: e.key, m: e.meta });
        } else if (now - e.seenAt > PRESENCE_EXPIRY_MS) {
          entries.delete(ref);
          this.diff(key, key.slice(2), {}, { [e.key]: [{ ...e.meta, presence_ref: ref }] });
        }
      }
      if (entries.size === 0) this.presence.delete(key);
    }
    // NOTIFY payloads are limited to 8000 bytes: announce in chunks.
    let chunk: typeof all = [];
    let size = 0;
    for (const e of all) {
      const n = JSON.stringify(e).length;
      if (size + n > 6000 && chunk.length) {
        await this.publish({ i: this.instance, k: 'ps', all: chunk }).catch(() => {});
        chunk = [];
        size = 0;
      }
      chunk.push(e);
      size += n;
    }
    if (chunk.length) await this.publish({ i: this.instance, k: 'ps', all: chunk }).catch(() => {});
  }
}

function send(ws: WebSocket, msg: unknown) {
  deliver(ws, msg);
}
