import type { AuthClient } from './auth.js';
import type { Http } from './http.js';

export interface ChangeEvent<Row = Record<string, unknown>> {
  table: string;
  event: 'INSERT' | 'UPDATE' | 'DELETE';
  /** The row as the subscriber may see it (INSERT/UPDATE). */
  record?: Row;
  /** Primary key of the deleted row (DELETE). */
  old?: Record<string, unknown>;
}

interface Subscription {
  id: string;
  table: string;
  events: string[];
  filter?: Record<string, string>;
  callback: (e: ChangeEvent<any>) => void;
}

export type RealtimeStatus = 'connecting' | 'open' | 'closed';
export type ChannelStatus = 'SUBSCRIBED' | 'CHANNEL_ERROR' | 'CLOSED';
export type PresenceState = Record<string, (Record<string, unknown> & { presence_ref: string })[]>;

export interface ChannelOptions {
  /** Private channels are authorized by RLS policies on realtime.messages. */
  private?: boolean;
  broadcast?: { self?: boolean; ack?: boolean };
  presence?: { key?: string };
}

type Pending = { resolve: (msg: Record<string, any>) => void };

/**
 * One WebSocket for database change feeds and Broadcast/Presence channels.
 * It connects on first use, reconnects with exponential backoff, uses a
 * fresh access token on every reconnect, and re-subscribes everything.
 */
export class RealtimeClient {
  private ws?: WebSocket;
  private subs = new Map<string, Subscription>();
  private channels = new Map<string, RealtimeChannel>();
  private pending = new Map<string, Pending>();
  private seq = 0;
  private attempt = 0;
  private reconnectTimer?: ReturnType<typeof setTimeout>;
  private closedByUser = false;
  private statusListeners = new Set<(s: RealtimeStatus) => void>();
  status: RealtimeStatus = 'closed';

  constructor(
    private http: Http,
    private auth: AuthClient,
    private WS: typeof WebSocket | undefined,
  ) {}

  /**
   * Subscribe to row changes. `filter` uses REST syntax, e.g. `{ room: 'eq.general' }`.
   * Returns a function that unsubscribes.
   */
  subscribe<Row = Record<string, unknown>>(
    options: { table: string; event?: 'INSERT' | 'UPDATE' | 'DELETE' | '*'; filter?: Record<string, string> },
    callback: (e: ChangeEvent<Row>) => void,
  ): () => void {
    const sub: Subscription = {
      id: this.nextId(),
      table: options.table,
      events: [options.event ?? '*'],
      filter: options.filter,
      callback,
    };
    this.subs.set(sub.id, sub);
    this.ensureConnected(() => this.sendSubscribe(sub));
    return () => {
      this.subs.delete(sub.id);
      this.sendRaw({ type: 'unsubscribe', id: sub.id });
      this.maybeDisconnect();
    };
  }

  /** A Broadcast/Presence channel. Call `.subscribe()` to join it. */
  channel(topic: string, options: ChannelOptions = {}): RealtimeChannel {
    const existing = this.channels.get(topic);
    if (existing) return existing;
    const ch = new RealtimeChannel(this, topic, options);
    this.channels.set(topic, ch);
    return ch;
  }

  onStatusChange(listener: (s: RealtimeStatus) => void): () => void {
    this.statusListeners.add(listener);
    return () => this.statusListeners.delete(listener);
  }

  disconnect() {
    this.closedByUser = true;
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    this.ws?.close(1000);
    this.ws = undefined;
    this.setStatus('closed');
  }

  // ------------------------------------------------------------------ internals used by channels

  /** @internal */
  nextId() {
    return `r${++this.seq}`;
  }

  /** @internal Send a message and wait for the reply with the same id. */
  request(msg: Record<string, unknown>, timeoutMs = 10_000): Promise<Record<string, any>> {
    const id = (msg.id as string) ?? this.nextId();
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        resolve({ type: 'error', id, message: 'timeout' });
      }, timeoutMs);
      this.pending.set(id, {
        resolve: (m) => {
          clearTimeout(timer);
          resolve(m);
        },
      });
      this.ensureConnected(() => this.sendRaw({ ...msg, id }));
    });
  }

  /** @internal */
  sendRaw(msg: Record<string, unknown>) {
    if (this.ws?.readyState === 1) this.ws.send(JSON.stringify(msg));
  }

  /** @internal */
  removeChannel(topic: string) {
    this.channels.delete(topic);
    this.maybeDisconnect();
  }

  private maybeDisconnect() {
    if (this.subs.size === 0 && this.channels.size === 0) this.disconnect();
  }

  private ensureConnected(onOpen: () => void) {
    this.closedByUser = false;
    if (this.ws?.readyState === 1) onOpen();
    else if (!this.ws || this.ws.readyState > 1) void this.connect();
    // Otherwise it is connecting; everything is (re)sent in onopen.
  }

  private setStatus(s: RealtimeStatus) {
    if (this.status === s) return;
    this.status = s;
    for (const l of this.statusListeners) l(s);
  }

  private async connect() {
    const WS = this.WS ?? globalThis.WebSocket;
    if (!WS) throw new Error('No WebSocket implementation available; pass options.WebSocket');
    this.setStatus('connecting');
    const params = new URLSearchParams({ apikey: this.http.apiKey });
    const token = await this.auth.accessToken();
    if (token) params.set('access_token', token);
    const ws = new WS(`${this.http.baseUrl.replace(/^http/, 'ws')}/realtime/v1/websocket?${params}`);
    this.ws = ws;
    ws.onopen = () => {
      this.attempt = 0;
      this.setStatus('open');
      for (const sub of this.subs.values()) this.sendSubscribe(sub);
      for (const ch of this.channels.values()) void ch.rejoin();
    };
    ws.onmessage = (ev) => {
      let msg: Record<string, any>;
      try {
        msg = JSON.parse(String(ev.data));
      } catch {
        return;
      }
      if (msg.id && this.pending.has(msg.id)) {
        this.pending.get(msg.id)!.resolve(msg);
        this.pending.delete(msg.id);
      }
      if (msg.type === 'change') {
        const { type: _t, id, ...change } = msg;
        this.subs.get(id)?.callback(change as ChangeEvent);
      } else if (msg.topic && this.channels.has(msg.topic)) {
        this.channels.get(msg.topic)!.handle(msg);
      }
    };
    ws.onclose = () => {
      if (this.ws !== ws) return;
      this.setStatus('closed');
      for (const ch of this.channels.values()) ch.markDisconnected();
      if (this.closedByUser || (this.subs.size === 0 && this.channels.size === 0)) return;
      const delay = Math.min(30_000, 500 * 2 ** this.attempt++);
      this.reconnectTimer = setTimeout(() => void this.connect(), delay);
    };
  }

  private sendSubscribe(sub: Subscription) {
    this.sendRaw({ type: 'subscribe', id: sub.id, table: sub.table, events: sub.events, filter: sub.filter });
  }
}

type BroadcastHandler = (msg: { event: string; payload: any }) => void;
type PresenceHandler = (e: { key?: string; newPresences?: unknown[]; leftPresences?: unknown[] }) => void;

export class RealtimeChannel {
  private broadcastHandlers: { event: string; cb: BroadcastHandler }[] = [];
  private presenceHandlers: { event: 'sync' | 'join' | 'leave'; cb: PresenceHandler }[] = [];
  private state: PresenceState = {};
  private tracked?: Record<string, unknown>;
  private statusCb?: (status: ChannelStatus, err?: Error) => void;
  private joined = false;
  private wanted = false;

  constructor(
    private rt: RealtimeClient,
    readonly topic: string,
    private options: ChannelOptions,
  ) {}

  on(type: 'broadcast', filter: { event: string }, cb: BroadcastHandler): this;
  on(type: 'presence', filter: { event: 'sync' | 'join' | 'leave' }, cb: PresenceHandler): this;
  on(type: 'broadcast' | 'presence', filter: { event: string }, cb: BroadcastHandler | PresenceHandler): this {
    if (type === 'broadcast') this.broadcastHandlers.push({ event: filter.event, cb: cb as BroadcastHandler });
    else this.presenceHandlers.push({ event: filter.event as 'sync' | 'join' | 'leave', cb: cb as PresenceHandler });
    return this;
  }

  subscribe(cb?: (status: ChannelStatus, err?: Error) => void): this {
    this.statusCb = cb;
    this.wanted = true;
    void this.rejoin();
    return this;
  }

  /** @internal (Re)join after connecting; restores tracked presence. */
  async rejoin() {
    if (!this.wanted) return;
    const reply = await this.rt.request({
      type: 'join',
      topic: this.topic,
      config: { private: this.options.private, broadcast: this.options.broadcast, presence: this.options.presence },
    });
    if (reply.type !== 'joined') {
      this.statusCb?.('CHANNEL_ERROR', new Error(reply.message ?? 'join failed'));
      return;
    }
    this.joined = true;
    if (this.tracked) await this.track(this.tracked);
    this.statusCb?.('SUBSCRIBED');
  }

  /** @internal */
  markDisconnected() {
    if (this.joined) this.statusCb?.('CLOSED');
    this.joined = false;
    this.state = {};
  }

  /** Send a broadcast. Resolves 'ok' (acknowledged when broadcast.ack is set) or 'error'. */
  async send(msg: { type: 'broadcast'; event: string; payload?: unknown }): Promise<'ok' | 'error'> {
    if (!this.joined) return 'error';
    if (this.options.broadcast?.ack) {
      const reply = await this.rt.request({
        type: 'broadcast',
        topic: this.topic,
        event: msg.event,
        payload: msg.payload ?? {},
      });
      return reply.type === 'ack' ? 'ok' : 'error';
    }
    this.rt.sendRaw({ type: 'broadcast', topic: this.topic, event: msg.event, payload: msg.payload ?? {} });
    return 'ok';
  }

  /** Share this client's presence state with the channel. */
  async track(state: Record<string, unknown>): Promise<'ok' | 'error'> {
    this.tracked = state;
    if (!this.joined) return 'ok'; // sent on join
    const reply = await this.rt.request({ type: 'presence', topic: this.topic, event: 'track', payload: state });
    return reply.type === 'ack' ? 'ok' : 'error';
  }

  async untrack(): Promise<'ok' | 'error'> {
    this.tracked = undefined;
    if (!this.joined) return 'ok';
    const reply = await this.rt.request({ type: 'presence', topic: this.topic, event: 'untrack' });
    return reply.type === 'ack' ? 'ok' : 'error';
  }

  presenceState(): PresenceState {
    return this.state;
  }

  async unsubscribe(): Promise<void> {
    this.wanted = false;
    if (this.joined) await this.rt.request({ type: 'leave', topic: this.topic });
    this.joined = false;
    this.rt.removeChannel(this.topic);
    this.statusCb?.('CLOSED');
  }

  /** @internal */
  handle(msg: Record<string, any>) {
    if (msg.type === 'broadcast') {
      for (const h of this.broadcastHandlers) {
        if (h.event === '*' || h.event === msg.event) h.cb({ event: msg.event, payload: msg.payload });
      }
    } else if (msg.type === 'presence_state') {
      this.state = msg.state ?? {};
      this.emitPresence('sync', {});
    } else if (msg.type === 'presence_diff') {
      for (const [key, metas] of Object.entries(msg.leaves ?? {}) as [string, any[]][]) {
        const refs = new Set(metas.map((m) => m.presence_ref));
        this.state[key] = (this.state[key] ?? []).filter((m) => !refs.has(m.presence_ref));
        if (this.state[key].length === 0) delete this.state[key];
        this.emitPresence('leave', { key, leftPresences: metas });
      }
      for (const [key, metas] of Object.entries(msg.joins ?? {}) as [string, any[]][]) {
        const refs = new Set(metas.map((m) => m.presence_ref));
        this.state[key] = [...(this.state[key] ?? []).filter((m) => !refs.has(m.presence_ref)), ...metas];
        this.emitPresence('join', { key, newPresences: metas });
      }
      this.emitPresence('sync', {});
    }
  }

  private emitPresence(event: 'sync' | 'join' | 'leave', payload: Parameters<PresenceHandler>[0]) {
    for (const h of this.presenceHandlers) if (h.event === event) h.cb(payload);
  }
}
