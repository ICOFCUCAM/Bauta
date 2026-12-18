import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import WebSocket from 'ws';
import type { Server } from '../../src/server.js';
import { runLoad } from '../../src/realtime/load.js';
import { deliver, droppedFor, pressure } from '../../src/realtime/pressure.js';
import { realtimeStats } from '../../src/realtime/stats.js';
import { freshServer } from './helpers.js';

/** Realtime quotas, backpressure, the channel debugger and load testing (design 12). */

let s: Server;
let base: string;
let anon: string;
let service: string;

before(async () => {
  s = await freshServer('bauta_test_realtime_ops', {
    REALTIME_MAX_CONNECTIONS_PER_IP: '400',
    REALTIME_MAX_CONNECTIONS_PER_USER: '2',
    REALTIME_MAX_CHANNELS_PER_CONNECTION: '3',
  });
  await s.app.listen({ port: 0, host: '127.0.0.1' });
  base = `http://127.0.0.1:${(s.app.server.address() as { port: number }).port}`;
  anon = await s.ctx.jwt.anonKey;
  service = await s.ctx.jwt.serviceKey;
});

after(async () => {
  await s.close();
});

const admin = (method: string, url: string) =>
  s.app.inject({ method: method as 'GET', url, remoteAddress: '127.0.0.1', headers: { apikey: service } });

/** A client of the plain protocol that collects messages. */
function client(token = anon) {
  const ws = new WebSocket(`${base.replace('http', 'ws')}/realtime/v1/websocket?apikey=${anon}&access_token=${token}`);
  const msgs: any[] = [];
  const closed = new Promise<number>((r) => ws.on('close', (code) => r(code)));
  ws.on('message', (raw) => msgs.push(JSON.parse(raw.toString())));
  const until = async (pred: () => boolean, ms = 5000) => {
    const end = Date.now() + ms;
    while (!pred() && Date.now() < end) await new Promise((r) => setTimeout(r, 20));
    assert.ok(pred(), `timed out; got ${JSON.stringify(msgs.slice(-3))}`);
  };
  return { ws, msgs, closed, until, send: (m: object) => ws.send(JSON.stringify(m)) };
}

test('quotas: connections per user and channels per connection come from configuration', async () => {
  const signup = await s.app.inject({
    method: 'POST',
    url: '/auth/v1/signup',
    headers: { apikey: anon },
    payload: { email: 'rt-quota@example.com', password: 'realtime quota passphrase' },
  });
  const token = signup.json().access_token;
  const a = client(token);
  const b = client(token);
  await a.until(() => a.msgs.some((m) => m.type === 'connected'));
  await b.until(() => b.msgs.some((m) => m.type === 'connected'));
  const before = realtimeStats.quotaRejections;
  const c = client(token);
  assert.equal(await c.closed, 4029, 'a third connection for the same user is refused');
  assert.equal(c.msgs[0].code, 'too_many_connections');
  assert.equal(realtimeStats.quotaRejections, before + 1);

  for (const t of ['one', 'two', 'three']) a.send({ type: 'join', id: t, topic: t });
  await a.until(() => a.msgs.filter((m) => m.type === 'joined').length === 3);
  a.send({ type: 'join', id: 'four', topic: 'four' });
  await a.until(() => a.msgs.some((m) => m.type === 'error' && m.id === 'four'));
  assert.match(a.msgs.find((m) => m.id === 'four' && m.type === 'error').message, /Too many channels/);
  a.ws.close();
  b.ws.close();
});

test('channel debugger: connections, channels and a log of joins, denials and public broadcasts', async () => {
  const listener = client();
  const talker = client();
  await listener.until(() => listener.msgs.some((m) => m.type === 'connected'));
  await talker.until(() => talker.msgs.some((m) => m.type === 'connected'));
  listener.send({ type: 'join', id: 'j', topic: 'lobby' });
  talker.send({ type: 'join', id: 'j', topic: 'lobby' });
  talker.send({ type: 'join', id: 'p', topic: 'secret-room', config: { private: true } });
  await talker.until(() => talker.msgs.some((m) => m.type === 'error' && m.id === 'p'));
  await talker.until(() => talker.msgs.some((m) => m.type === 'joined'));
  talker.send({ type: 'broadcast', id: 'b', topic: 'lobby', event: 'hello', payload: { text: 'hi all' } });
  await listener.until(() => listener.msgs.some((m) => m.type === 'broadcast'));

  const summary = (await admin('GET', '/admin/v1/realtime')).json();
  assert.ok(summary.connections >= 2);
  assert.equal(summary.limits.maxConnectionsPerUser, 2);
  const conns = (await admin('GET', '/admin/v1/realtime/connections')).json();
  const mine = conns.find(
    (c: { channels: { topic: string }[]; messages_in: number }) =>
      c.channels.some((ch) => ch.topic === 'lobby') && c.messages_in >= 3,
  );
  assert.ok(mine, 'the talker is listed with its channels and message count');
  assert.equal(mine.protocol, 'bauta');
  const channels = (await admin('GET', '/admin/v1/realtime/channels')).json();
  assert.deepEqual(
    channels.find((c: { topic: string }) => c.topic === 'lobby'),
    { topic: 'lobby', private: false, members: 2, presence: 0 },
  );
  const log = (await admin('GET', '/admin/v1/realtime/log?topic=lobby&kind=broadcast')).json();
  assert.equal(log.at(-1).detail.event, 'hello');
  assert.match(log.at(-1).detail.payload, /hi all/);
  const denied = (await admin('GET', '/admin/v1/realtime/log?kind=join_denied')).json();
  assert.equal(denied.at(-1).topic, 'secret-room');

  // An administrator can disconnect a client.
  assert.equal((await admin('DELETE', `/admin/v1/realtime/connections/${mine.id}`)).statusCode, 204);
  assert.equal(await talker.closed, 4000);
  assert.equal((await admin('DELETE', '/admin/v1/realtime/connections/nope')).statusCode, 404);
  listener.ws.close();
  // Not for ordinary users.
  const anonTry = await s.app.inject({
    method: 'GET',
    url: '/admin/v1/realtime/connections',
    headers: { apikey: anon },
  });
  assert.equal(anonTry.statusCode, 403);
});

test('backpressure: messages to a client too far behind are dropped, then it is disconnected', () => {
  const sent: string[] = [];
  const closes: number[] = [];
  const fake = {
    readyState: 1,
    bufferedAmount: 0,
    send: (m: string) => sent.push(m),
    close: (code: number) => closes.push(code),
  } as unknown as WebSocket;
  const was = pressure.maxBuffer;
  pressure.maxBuffer = 1000;
  try {
    assert.equal(deliver(fake, { type: 'x' }), true);
    (fake as unknown as { bufferedAmount: number }).bufferedAmount = 1500;
    assert.equal(deliver(fake, { type: 'x' }), false, 'dropped while behind');
    assert.equal(droppedFor(fake), 1);
    assert.deepEqual(closes, []);
    (fake as unknown as { bufferedAmount: number }).bufferedAmount = 2500;
    assert.equal(deliver(fake, { type: 'x' }), false);
    assert.deepEqual(closes, [4008], 'disconnected at twice the limit');
    assert.equal(sent.length, 1);
  } finally {
    pressure.maxBuffer = was;
  }
});

test('load test: 300 clients on one channel all receive every broadcast', async () => {
  const r = await runLoad({ url: base, key: anon, connections: 300, messages: 10, intervalMs: 40 });
  assert.equal(r.connected, 300, JSON.stringify(r));
  assert.equal(r.refused, 0);
  assert.equal(r.deliveries_expected, 10 * 299);
  assert.equal(r.delivery_rate, 100, JSON.stringify(r));
  assert.ok(r.latency_ms.p95 < 2000, `p95 latency ${r.latency_ms.p95} ms`);
});

test('after a database outage the listener comes back once: one LISTEN connection, no duplicates', async () => {
  const rt = s.realtime as unknown as { listener?: { end(): Promise<void> } };
  const listeners = async () =>
    (
      await s.ctx.db.query(
        `SELECT count(*)::int AS n FROM pg_stat_activity
          WHERE datname = current_database() AND query = 'LISTEN bauta_broadcast'`,
      )
    ).rows[0].n;
  assert.equal(await listeners(), 1);
  const url = s.ctx.cfg.databaseUrl;
  // The database "goes away": reconnect attempts fail for a few rounds.
  (s.ctx.cfg as { databaseUrl: string }).databaseUrl = 'postgres://postgres@127.0.0.1:1/none';
  await rt.listener!.end();
  await new Promise((r) => setTimeout(r, 4500)); // attempts at ~1 s and ~3 s fail
  (s.ctx.cfg as { databaseUrl: string }).databaseUrl = url;
  const end = Date.now() + 15_000;
  while (!s.realtime.listening && Date.now() < end) await new Promise((r) => setTimeout(r, 100));
  assert.ok(s.realtime.listening, 'the listener reconnected');
  await new Promise((r) => setTimeout(r, 9000)); // any duplicate chains would have connected by now
  assert.equal(await listeners(), 1);
});

test('realtime settings: private channels only, payload size and per-client rates apply at once', async () => {
  const set = async (values: Record<string, unknown>) => {
    const r = await s.app.inject({
      method: 'PATCH',
      url: '/admin/v1/settings',
      remoteAddress: '127.0.0.1',
      headers: { apikey: service },
      payload: { values },
    });
    assert.equal(r.statusCode, 200, r.body);
  };
  await set({
    REALTIME_PRIVATE_ONLY: true,
    REALTIME_MAX_PAYLOAD_BYTES: 300,
    REALTIME_MAX_EVENTS_PER_SECOND: 2,
    REALTIME_MAX_PRESENCE_EVENTS_PER_SECOND: 1,
  });
  try {
    // A public join is refused for clients; the service role may still join.
    const c = client();
    await c.until(() => c.msgs.some((m) => m.type === 'connected'));
    c.send({ type: 'join', id: 'pub', topic: 'lobby' });
    await c.until(() => c.msgs.some((m) => m.id === 'pub' && m.type === 'error'));
    assert.match(c.msgs.find((m) => m.id === 'pub').message, /Only private channels/);
    c.ws.close();

    const svc = client(service);
    await svc.until(() => svc.msgs.some((m) => m.type === 'connected'));
    svc.send({ type: 'join', id: 'j', topic: 'ops' });
    await svc.until(() => svc.msgs.some((m) => m.id === 'j' && m.type === 'joined'));

    // Payload limit
    svc.send({ type: 'broadcast', id: 'big', topic: 'ops', event: 'e', payload: { x: 'y'.repeat(400) } });
    await svc.until(() => svc.msgs.some((m) => m.id === 'big' && m.type === 'error'));
    assert.match(svc.msgs.find((m) => m.id === 'big').message, /exceeds 300 bytes/);

    // Broadcast rate: 2/s with bursts of 4. The bucket was filled at connect under the old rate,
    // so drain it first, then count what a fast burst gets through.
    for (let i = 0; i < 60; i++) svc.send({ type: 'broadcast', id: `d${i}`, topic: 'ops', event: 'e', payload: {} });
    await svc.until(() => svc.msgs.some((m) => m.id === 'd59'));
    const limited = svc.msgs.filter((m) => /^d\d+$/.test(m.id) && m.type === 'error');
    assert.ok(limited.length >= 50, `rate limited ${limited.length} of 60`);
    assert.match(limited[0].message, /Too many realtime messages/);

    // Presence has its own, separate budget: 1/s with bursts of 2.
    for (let i = 0; i < 5; i++)
      svc.send({ type: 'presence', event: 'track', id: `p${i}`, topic: 'ops', payload: { n: i } });
    await svc.until(() => svc.msgs.some((m) => m.id === 'p4'));
    const pLimited = svc.msgs.filter((m) => /^p\d$/.test(m.id) && m.type === 'error');
    assert.equal(pLimited.length, 3, JSON.stringify(svc.msgs.filter((m) => /^p\d$/.test(m.id))));
    svc.ws.close();
  } finally {
    await set({
      REALTIME_PRIVATE_ONLY: null,
      REALTIME_MAX_PAYLOAD_BYTES: null,
      REALTIME_MAX_EVENTS_PER_SECOND: null,
      REALTIME_MAX_PRESENCE_EVENTS_PER_SECOND: null,
    });
  }
});
