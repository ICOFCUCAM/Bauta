import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import WebSocket from 'ws';
import type { Server } from '../../src/server.js';
import { freshServer } from './helpers.js';

let s: Server;
let base: string;
let anon: string;
let service: string;

before(async () => {
  s = await freshServer('bauta_test_channels');
  await s.ctx.db.query(`
    -- Members of a room may read and send; everyone else is refused.
    CREATE TABLE public.room_members (room text, user_id uuid, PRIMARY KEY (room, user_id));
    CREATE POLICY members_read ON realtime.messages FOR SELECT TO authenticated
      USING (EXISTS (SELECT 1 FROM public.room_members m WHERE 'room:' || m.room = realtime.topic() AND m.user_id = auth.uid()));
    CREATE POLICY members_send ON realtime.messages FOR INSERT TO authenticated
      WITH CHECK (EXISTS (SELECT 1 FROM public.room_members m WHERE 'room:' || m.room = realtime.topic() AND m.user_id = auth.uid()));
    GRANT SELECT ON public.room_members TO authenticated;
  `);
  await s.app.listen({ port: 0, host: '127.0.0.1' });
  base = `127.0.0.1:${(s.app.server.address() as { port: number }).port}`;
  anon = await s.ctx.jwt.anonKey;
  service = await s.ctx.jwt.serviceKey;
});

after(async () => {
  await s.close();
});

class Client {
  ws: WebSocket;
  inbox: any[] = [];
  private seq = 0;
  constructor(token: string) {
    this.ws = new WebSocket(`ws://${base}/realtime/v1/websocket?apikey=${anon}&access_token=${token}`);
    this.ws.on('message', (m) => this.inbox.push(JSON.parse(m.toString())));
  }
  async ready() {
    await waitFor(() => this.inbox.some((m) => m.type === 'connected'));
    return this;
  }
  send(msg: object) {
    const id = `m${++this.seq}`;
    this.ws.send(JSON.stringify({ id, ...msg }));
    return id;
  }
  async reply(id: string) {
    await waitFor(() => this.inbox.some((m) => m.id === id));
    return this.inbox.find((m) => m.id === id);
  }
  of(type: string, topic?: string) {
    return this.inbox.filter((m) => m.type === type && (!topic || m.topic === topic));
  }
  close() {
    this.ws.close();
  }
}

async function userToken(email: string) {
  const r = await s.app.inject({
    method: 'POST',
    url: '/auth/v1/signup',
    headers: { apikey: anon },
    payload: { email, password: 'channels passphrase' },
  });
  return { token: r.json().access_token as string, id: r.json().user.id as string };
}

test('broadcast reaches other members, and the sender only with self: true', async () => {
  const a = await new Client(anon).ready();
  const b = await new Client(anon).ready();
  const c = await new Client(anon).ready();
  assert.equal((await a.reply(a.send({ type: 'join', topic: 'lobby' }))).type, 'joined');
  await b.reply(b.send({ type: 'join', topic: 'lobby' }));
  await c.reply(c.send({ type: 'join', topic: 'lobby', config: { broadcast: { self: true, ack: true } } }));

  a.send({ type: 'broadcast', topic: 'lobby', event: 'cursor', payload: { x: 1 } });
  await waitFor(() => b.of('broadcast').length === 1 && c.of('broadcast').length === 1);
  assert.deepEqual(b.of('broadcast')[0], { type: 'broadcast', topic: 'lobby', event: 'cursor', payload: { x: 1 } });

  const ackId = c.send({ type: 'broadcast', topic: 'lobby', event: 'hi', payload: {} });
  assert.equal((await c.reply(ackId)).type, 'ack');
  await waitFor(() => c.of('broadcast').some((m) => m.event === 'hi')); // self
  await sleep(100);
  assert.equal(a.of('broadcast').length, 1); // a: only c's message, never its own

  const tooBig = a.send({ type: 'broadcast', topic: 'lobby', event: 'x', payload: { big: 'x'.repeat(5000) } });
  assert.match((await a.reply(tooBig)).message, /exceeds/);
  const notJoined = a.send({ type: 'broadcast', topic: 'elsewhere', event: 'x' });
  assert.match((await a.reply(notJoined)).message, /Join the channel first/);
  [a, b, c].forEach((x) => x.close());
});

test('presence: state on join, diffs on track, leave on disconnect', async () => {
  const a = await new Client(anon).ready();
  await a.reply(a.send({ type: 'join', topic: 'doc:1', config: { presence: { key: 'alice' } } }));
  await a.reply(a.send({ type: 'presence', topic: 'doc:1', event: 'track', payload: { status: 'editing' } }));
  await waitFor(() => a.of('presence_diff', 'doc:1').length === 1);

  const b = await new Client(anon).ready();
  await b.reply(b.send({ type: 'join', topic: 'doc:1', config: { presence: { key: 'bob' } } }));
  const state = b.of('presence_state', 'doc:1')[0].state;
  assert.deepEqual(Object.keys(state), ['alice']);
  assert.equal(state.alice[0].status, 'editing');

  await b.reply(b.send({ type: 'presence', topic: 'doc:1', event: 'track', payload: { status: 'viewing' } }));
  await waitFor(() => a.of('presence_diff', 'doc:1').some((d) => d.joins.bob));

  b.close();
  await waitFor(() => a.of('presence_diff', 'doc:1').some((d) => d.leaves.bob));
  a.close();
});

test('private channels are authorized by RLS policies on realtime.messages', async () => {
  const member = await userToken('member@example.com');
  const outsider = await userToken('outsider@example.com');
  await s.ctx.db.query(`INSERT INTO public.room_members VALUES ('42', $1)`, [member.id]);

  const m = await new Client(member.token).ready();
  const o = await new Client(outsider.token).ready();
  const ok = await m.reply(m.send({ type: 'join', topic: 'room:42', config: { private: true } }));
  assert.equal(ok.type, 'joined');
  assert.equal(ok.can_send, true);
  const denied = await o.reply(o.send({ type: 'join', topic: 'room:42', config: { private: true } }));
  assert.equal(denied.type, 'error');
  assert.match(denied.message, /Not authorized/);

  // A public channel with the same name is a different channel: no leakage between them.
  await o.reply(o.send({ type: 'join', topic: 'room:42' }));
  await s.ctx.db.query(`SELECT realtime.send('{"msg":"secret"}', 'note', 'room:42', true)`);
  await waitFor(() => m.of('broadcast').length === 1);
  await sleep(100);
  assert.equal(o.of('broadcast').length, 0);
  assert.deepEqual(m.of('broadcast')[0].payload, { msg: 'secret' });
  m.close();
  o.close();
});

test('a connection ends when its token expires or its session is revoked, channels included', async () => {
  const member = await userToken('expiring@example.com');
  await s.ctx.db.query(`INSERT INTO public.room_members VALUES ('77', $1)`, [member.id]);
  const short = await s.ctx.jwt.signClaims({ sub: member.id, role: 'authenticated' }, 2); // 2 seconds
  const c = new Client(short);
  const closed = new Promise<number>((r) => c.ws.on('close', (code) => r(code)));
  await c.ready();
  assert.equal((await c.reply(c.send({ type: 'join', topic: 'room:77', config: { private: true } }))).type, 'joined');
  assert.equal(await closed, 4001);
  assert.ok(c.inbox.some((m) => m.code === 'token_expired'));

  // Signing out everywhere ends the session: the open socket is closed on the next sweep.
  const live = await new Client(member.token).ready();
  const closedLive = new Promise<number>((r) => live.ws.on('close', (code) => r(code)));
  const sid = JSON.parse(Buffer.from(member.token.split('.')[1], 'base64url').toString()).session_id;
  s.ctx.jwt.revoked!.add(sid);
  (s.realtime as unknown as { sweepRevoked(): void }).sweepRevoked();
  assert.equal(await closedLive, 4001);
});

test('HTTP broadcast API: service key for public topics, RLS for private ones', async () => {
  const listener = await new Client(anon).ready();
  await listener.reply(listener.send({ type: 'join', topic: 'news' }));
  const post = (key: string, messages: object[], token?: string) =>
    s.app.inject({
      method: 'POST',
      url: '/realtime/v1/api/broadcast',
      headers: { apikey: key, ...(token && { authorization: `Bearer ${token}` }) },
      payload: { messages },
    });
  assert.equal((await post(service, [{ topic: 'news', event: 'headline', payload: { t: 'hello' } }])).statusCode, 202);
  await waitFor(() => listener.of('broadcast').length === 1);
  assert.equal((await post(anon, [{ topic: 'news', event: 'spam' }])).statusCode, 403);
  const outsider = await userToken('outsider2@example.com');
  const denied = await post(anon, [{ topic: 'room:42', event: 'x', private: true }], outsider.token);
  assert.equal(denied.statusCode, 403);
  listener.close();
});

test('per-connection rate limit stops floods', async () => {
  const a = await new Client(anon).ready();
  await a.reply(a.send({ type: 'join', topic: 'flood' }));
  for (let i = 0; i < 80; i++) a.send({ type: 'broadcast', topic: 'flood', event: 'x' });
  await waitFor(() => a.inbox.some((m) => m.type === 'error' && /Too many/.test(m.message)));
  a.close();
});

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function waitFor(cond: () => boolean, ms = 5000) {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error('timed out waiting');
    await sleep(15);
  }
}

test('broadcasts larger than NOTIFY allows reach other connections, from a client (32 KiB) and from SQL (64 KiB)', async () => {
  const before = s.ctx.cfg.realtime.maxPayloadBytes;
  s.ctx.cfg.realtime.maxPayloadBytes = 200_000;
  try {
    const sender = await new Client(anon).ready();
    const listener = await new Client(anon).ready();
    for (const c of [sender, listener]) await c.reply(c.send({ type: 'join', topic: 'big' }));
    const blob = 'x'.repeat(32 * 1024);
    sender.send({ type: 'broadcast', topic: 'big', event: 'blob', payload: { blob } });
    await waitFor(() => listener.of('broadcast', 'big').length === 1);
    assert.deepEqual(sender.of('error'), []);
    assert.equal(listener.of('broadcast', 'big')[0].payload.blob.length, blob.length);

    await s.ctx.db.query(`SELECT realtime.send(jsonb_build_object('blob', repeat('y', 65536)), 'blob', 'big', false)`);
    await waitFor(() => listener.of('broadcast', 'big').length === 2);
    assert.equal(listener.of('broadcast', 'big')[1].payload.blob, 'y'.repeat(65536));
    // Small messages still go straight through NOTIFY, without a stored row.
    const stored = (await s.ctx.db.query(`SELECT count(*)::int AS n FROM bauta.realtime_messages`)).rows[0].n;
    await s.ctx.db.query(`SELECT realtime.send('{"small":true}', 'x', 'big', false)`);
    await waitFor(() => listener.of('broadcast', 'big').length === 3);
    assert.equal((await s.ctx.db.query(`SELECT count(*)::int AS n FROM bauta.realtime_messages`)).rows[0].n, stored);
    sender.close();
    listener.close();
  } finally {
    s.ctx.cfg.realtime.maxPayloadBytes = before;
  }
});
