import type { WebSocket } from 'ws';
import { debugLog } from './debug.js';
import { realtimeStats } from './stats.js';

/**
 * Backpressure (design 12). A client that reads too slowly would make the server buffer messages
 * for it without limit. Above maxBuffer bytes queued, further messages to that client are dropped
 * (and counted); at twice that, it is disconnected with close code 4008, so one slow consumer can't
 * exhaust the server's memory. Clients reconnect and resynchronise.
 */
export const pressure = { maxBuffer: 4 * 1024 * 1024 };

const dropped = new WeakMap<object, number>();
const ids = new WeakMap<object, string>();

/** Messages dropped for this socket so far. */
export const droppedFor = (ws: object) => dropped.get(ws) ?? 0;

/** Remember a socket's connection id, for the debugger. */
export const tagSocket = (ws: object, id: string) => ids.set(ws, id);

/** Send one JSON message, unless the client is too far behind. Returns whether it was sent. */
export function deliver(ws: WebSocket, msg: unknown): boolean {
  if ((msg as { type?: string })?.type === 'error') realtimeStats.errors++;
  if (ws.readyState !== 1) return false;
  const buffered = (ws as { bufferedAmount?: number }).bufferedAmount ?? 0;
  if (buffered > pressure.maxBuffer) {
    realtimeStats.dropped++;
    const n = (dropped.get(ws) ?? 0) + 1;
    dropped.set(ws, n);
    if (buffered > pressure.maxBuffer * 2) {
      realtimeStats.slowDisconnects++;
      debugLog.add({ conn: ids.get(ws) ?? '?', kind: 'slow_consumer', detail: { buffered, dropped: n } });
      ws.close(4008, 'slow consumer');
    }
    return false;
  }
  realtimeStats.messagesOut++;
  ws.send(JSON.stringify(msg));
  return true;
}
