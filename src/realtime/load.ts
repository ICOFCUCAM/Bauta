import { WebSocket } from 'ws';

/**
 * Realtime load test (design 12): open many WebSocket clients, join one broadcast channel, send
 * messages from one client and measure how many arrive and how fast. Used by `npm run bench:realtime`
 * against a running server and by the test suite at a small scale.
 *
 * Run it from a machine you control against a server you operate: from one address, raise
 * REALTIME_MAX_CONNECTIONS_PER_IP on the server for the duration (or add the address to
 * SENTINEL_ALLOWLIST), or the per-IP quota refuses the extra connections.
 */

export interface LoadOptions {
  /** Base URL of the server, e.g. http://localhost:8000 */
  url: string;
  /** Anon or user key used by every client. */
  key: string;
  connections: number;
  messages: number;
  topic?: string;
  /** Milliseconds between messages (the per-client send limit is 25 a second). */
  intervalMs?: number;
  timeoutMs?: number;
}

export interface LoadResult {
  connections: number;
  connected: number;
  refused: number;
  connect_ms: { p50: number; p95: number; max: number };
  messages_sent: number;
  deliveries_expected: number;
  deliveries: number;
  delivery_rate: number;
  latency_ms: { p50: number; p95: number; p99: number; max: number };
  duration_ms: number;
}

const pct = (sorted: number[], p: number) =>
  sorted.length ? Math.round(sorted[Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length))] * 10) / 10 : 0;

export async function runLoad(o: LoadOptions): Promise<LoadResult> {
  const topic = o.topic ?? `load-${Date.now()}`;
  const wsUrl = `${o.url.replace(/^http/, 'ws').replace(/\/$/, '')}/realtime/v1/websocket?apikey=${encodeURIComponent(o.key)}`;
  const started = performance.now();
  const latencies: number[] = [];
  const connectTimes: number[] = [];
  let refused = 0;
  let deliveries = 0;

  const open = () =>
    new Promise<WebSocket | null>((resolve) => {
      const t0 = performance.now();
      const ws = new WebSocket(wsUrl);
      let joined = false;
      const timer = setTimeout(() => {
        ws.terminate();
        resolve(null);
      }, o.timeoutMs ?? 15_000);
      ws.on('message', (raw) => {
        const m = JSON.parse(raw.toString());
        if (m.type === 'connected') ws.send(JSON.stringify({ type: 'join', id: 'j', topic }));
        else if (m.type === 'joined' && !joined) {
          joined = true;
          clearTimeout(timer);
          connectTimes.push(performance.now() - t0);
          resolve(ws);
        } else if (m.type === 'broadcast' && m.event === 'load') {
          deliveries++;
          latencies.push(Date.now() - Number(m.payload.sent));
        }
      });
      ws.on('close', (code) => {
        if (!joined) {
          clearTimeout(timer);
          if (code === 4029) refused++;
          resolve(null);
        }
      });
      ws.on('error', () => {});
    });

  // Open in waves of 50 so the test measures the server, not a thundering herd of handshakes.
  const clients: WebSocket[] = [];
  for (let i = 0; i < o.connections; i += 50) {
    const wave = await Promise.all(Array.from({ length: Math.min(50, o.connections - i) }, open));
    for (const w of wave) if (w) clients.push(w);
  }
  const sender = clients[0];
  let sent = 0;
  if (sender) {
    for (let i = 0; i < o.messages; i++) {
      // self: false by default, so the sender doesn't receive its own messages.
      sender.send(
        JSON.stringify({ type: 'broadcast', id: `m${i}`, topic, event: 'load', payload: { sent: Date.now(), i } }),
      );
      sent++;
      await new Promise((r) => setTimeout(r, o.intervalMs ?? 50));
    }
  }
  const expected = sent * Math.max(0, clients.length - 1);
  const deadline = Date.now() + (o.timeoutMs ?? 15_000);
  while (deliveries < expected && Date.now() < deadline) await new Promise((r) => setTimeout(r, 50));
  for (const c of clients) c.close();

  latencies.sort((a, b) => a - b);
  connectTimes.sort((a, b) => a - b);
  return {
    connections: o.connections,
    connected: clients.length,
    refused,
    connect_ms: { p50: pct(connectTimes, 50), p95: pct(connectTimes, 95), max: pct(connectTimes, 100) },
    messages_sent: sent,
    deliveries_expected: expected,
    deliveries,
    delivery_rate: expected ? Math.round((deliveries / expected) * 1000) / 10 : 100,
    latency_ms: { p50: pct(latencies, 50), p95: pct(latencies, 95), p99: pct(latencies, 99), max: pct(latencies, 100) },
    duration_ms: Math.round(performance.now() - started),
  };
}
