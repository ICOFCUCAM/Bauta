import type { WebSocket } from 'ws';
import type { Claims } from '../db/index.js';
import type { SchemaCache } from '../rest/schema.js';

/**
 * Supabase Realtime's wire protocol (design 10), so @supabase/supabase-js (realtime-js) works
 * unchanged: Phoenix channels (vsn 1.0.0 objects or 2.0.0 arrays, plus realtime-js's binary user
 * broadcasts), translated to and from Stopalava's realtime (same authorization, presence, change
 * feed and fan-out).
 *
 * Inbound: phx_join (config: broadcast, presence, postgres_changes, private; access_token),
 * broadcast, presence track/untrack, access_token, phx_leave, heartbeat.
 * Outbound: phx_reply, broadcast, presence_state, presence_diff, postgres_changes, system, phx_close.
 */

export interface PhoenixFrame {
  join_ref: string | null;
  ref: string | null;
  topic: string;
  event: string;
  payload: Record<string, unknown>;
}

/** PostgreSQL type names realtime-js uses to convert change records. */
export function pgTypeName(formatType: string): string {
  const t = formatType.replace(/\(.*\)/, '').trim();
  const map: Record<string, string> = {
    smallint: 'int2',
    integer: 'int4',
    bigint: 'int8',
    real: 'float4',
    'double precision': 'float8',
    boolean: 'bool',
    'timestamp with time zone': 'timestamptz',
    'timestamp without time zone': 'timestamp',
    'time without time zone': 'time',
    'time with time zone': 'timetz',
    'character varying': 'varchar',
    character: 'bpchar',
  };
  if (t.endsWith('[]')) return `_${pgTypeName(t.slice(0, -2))}`;
  return map[t] ?? t;
}

export class PhoenixCodec {
  constructor(private vsn: '1.0.0' | '2.0.0') {}

  decode(raw: Buffer | ArrayBuffer | Buffer[], isBinary: boolean): PhoenixFrame | undefined {
    const buf = Buffer.isBuffer(raw) ? raw : Array.isArray(raw) ? Buffer.concat(raw) : Buffer.from(raw);
    if (isBinary) return this.decodeUserBroadcastPush(buf);
    const text = buf.toString('utf8');
    const v = JSON.parse(text) as unknown;
    if (Array.isArray(v)) {
      const [join_ref, ref, topic, event, payload] = v as [
        string | null,
        string | null,
        string,
        string,
        Record<string, unknown>,
      ];
      return { join_ref, ref, topic, event, payload: payload ?? {} };
    }
    const o = v as PhoenixFrame;
    return {
      join_ref: o.join_ref ?? null,
      ref: o.ref ?? null,
      topic: o.topic,
      event: o.event,
      payload: o.payload ?? {},
    };
  }

  /** realtime-js's binary "user broadcast push" (kind 3): header lengths, then fields, then payload. */
  private decodeUserBroadcastPush(b: Buffer): PhoenixFrame | undefined {
    if (b.length < 7 || b[0] !== 3) return undefined;
    const [joinRefLen, refLen, topicLen, eventLen, metaLen, encoding] = [b[1], b[2], b[3], b[4], b[5], b[6]];
    let o = 7;
    const take = (n: number) => {
      const s = b.subarray(o, o + n).toString('utf8');
      o += n;
      return s;
    };
    const join_ref = take(joinRefLen) || null;
    const ref = take(refLen) || null;
    const topic = take(topicLen);
    const event = take(eventLen);
    const meta = take(metaLen);
    const body = b.subarray(o);
    const payload = encoding === 1 ? JSON.parse(body.toString('utf8') || 'null') : { binary: body.toString('base64') };
    return {
      join_ref,
      ref,
      topic,
      event: 'broadcast',
      payload: { type: 'broadcast', event, payload, ...(meta ? { meta: JSON.parse(meta) } : {}) },
    };
  }

  encode(f: PhoenixFrame): string {
    return this.vsn === '2.0.0'
      ? JSON.stringify([f.join_ref, f.ref, f.topic, f.event, f.payload])
      : JSON.stringify({ join_ref: f.join_ref, ref: f.ref, topic: f.topic, event: f.event, payload: f.payload });
  }
}

/** Per-connection state: which Phoenix topic maps to which channel and change subscriptions. */
export interface PhoenixSession {
  codec: PhoenixCodec;
  /** realtime:<name> → its join ref and the change subscription ids it registered. */
  topics: Map<string, { joinRef: string | null; subIds: string[] }>;
  /** change subscription id → realtime:<name> */
  subTopic: Map<string, string>;
  nextSubId: number;
}

export const channelName = (topic: string) => topic.replace(/^realtime:/, '');

/**
 * A WebSocket-like facade: Stopalava's realtime code sends its own messages (broadcast,
 * presence_state, presence_diff, change) through it, and they leave as Phoenix frames.
 */
export function phoenixFacade(ws: WebSocket, session: PhoenixSession, schema: SchemaCache): WebSocket {
  const out = (f: PhoenixFrame) => {
    if (ws.readyState === 1) ws.send(session.codec.encode(f));
  };
  const facade = {
    get readyState() {
      return ws.readyState;
    },
    get bufferedAmount() {
      return ws.bufferedAmount;
    },
    close: (code?: number, reason?: string) => ws.close(code, reason),
    send: (text: string) => {
      const m = JSON.parse(text) as Record<string, any>;
      const topic = m.topic ? `realtime:${m.topic}` : undefined;
      const joinRef = topic ? (session.topics.get(topic)?.joinRef ?? null) : null;
      switch (m.type) {
        case 'broadcast':
          return out({
            join_ref: null,
            ref: null,
            topic: topic!,
            event: 'broadcast',
            payload: { type: 'broadcast', event: m.event, payload: m.payload },
          });
        case 'presence_state':
          return out({
            join_ref: joinRef,
            ref: null,
            topic: topic!,
            event: 'presence_state',
            payload: presence(m.state),
          });
        case 'presence_diff':
          return out({
            join_ref: joinRef,
            ref: null,
            topic: topic!,
            event: 'presence_diff',
            payload: { joins: presence(m.joins), leaves: presence(m.leaves) },
          });
        case 'change': {
          const t = session.subTopic.get(m.id);
          if (!t) return;
          const table = schema.tables.get(m.table);
          const columns = table
            ? [...table.columns.values()].map((c) => ({ name: c.name, type: pgTypeName(c.type) }))
            : [];
          const data: Record<string, unknown> = {
            schema: table?.schema ?? 'public',
            table: m.table,
            commit_timestamp: new Date().toISOString(),
            type: m.event,
            columns,
            errors: null,
          };
          if (m.record) data.record = m.record;
          if (m.old) data.old_record = m.old;
          return out({
            join_ref: session.topics.get(t)?.joinRef ?? null,
            ref: null,
            topic: t,
            event: 'postgres_changes',
            payload: { ids: [Number(m.id)], data },
          });
        }
        default:
          // connected, joined, ack, pong and Stopalava-protocol errors have Phoenix equivalents
          // sent by the adapter itself (phx_reply), or none.
          return;
      }
    },
  };
  return facade as unknown as WebSocket;
}

/** Stopalava's presence map ({key: [{...meta, presence_ref}]}) as Phoenix's ({key: {metas: [...]}}). */
function presence(state: Record<string, { presence_ref?: string }[]> | undefined) {
  const out: Record<string, { metas: Record<string, unknown>[] }> = {};
  for (const [key, list] of Object.entries(state ?? {}))
    out[key] = { metas: list.map(({ presence_ref, ...meta }) => ({ ...meta, phx_ref: presence_ref })) };
  return out;
}

/** "col=eq.value" (realtime-js filter) → {col: "eq.value"} (Stopalava's filter). */
export function parseChangeFilter(filter: unknown): Record<string, string> {
  if (typeof filter !== 'string' || !filter) return {};
  const m = /^([A-Za-z_][A-Za-z0-9_]*)=(eq|neq|lt|lte|gt|gte|in)\.(.*)$/s.exec(filter);
  if (!m) throw new Error(`Unsupported filter "${filter}" (use column=op.value with eq, neq, lt, lte, gt, gte or in)`);
  return { [m[1]]: `${m[2]}.${m[3]}` };
}

export type { Claims };
