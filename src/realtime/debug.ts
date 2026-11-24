/**
 * The channel debugger's log (design 12): recent joins, denials, broadcasts, subscriptions, quota
 * refusals and errors on this server, newest last. Payloads of private channels are never kept;
 * public ones are kept truncated, since anyone may join a public channel and read them anyway.
 */
export type DebugKind =
  | 'connect'
  | 'disconnect'
  | 'quota'
  | 'subscribe'
  | 'join'
  | 'join_denied'
  | 'leave'
  | 'broadcast'
  | 'presence'
  | 'error'
  | 'slow_consumer';

export interface DebugEntry {
  at: string;
  conn: string;
  kind: DebugKind;
  topic?: string;
  detail?: Record<string, unknown>;
}

const MAX = 1000;

export class DebugLog {
  private entries: DebugEntry[] = [];

  add(e: Omit<DebugEntry, 'at'>) {
    this.entries.push({ at: new Date().toISOString(), ...e });
    if (this.entries.length > MAX) this.entries.splice(0, this.entries.length - MAX);
  }

  list(f: { topic?: string; conn?: string; kind?: string; limit?: number } = {}) {
    const out = this.entries.filter(
      (e) => (!f.topic || e.topic === f.topic) && (!f.conn || e.conn === f.conn) && (!f.kind || e.kind === f.kind),
    );
    return out.slice(-(f.limit ?? 200));
  }

  clear() {
    this.entries = [];
  }
}

export const debugLog = new DebugLog();

/** A short preview of a public payload. */
export function preview(payload: unknown) {
  const s = JSON.stringify(payload ?? null);
  return s.length > 300 ? `${s.slice(0, 300)}…` : s;
}
