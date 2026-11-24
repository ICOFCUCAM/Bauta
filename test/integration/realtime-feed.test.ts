import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createServer as createHttp, type Server as HttpServer } from 'node:http';
import { generateKeyPairSync, sign } from 'node:crypto';
import WebSocket from 'ws';
import type { Server } from '../../src/server.js';
import { freshServer } from './helpers.js';

let s: Server;
let feedServer: HttpServer;
let feedBody = '';
let base = '';
const { publicKey, privateKey } = generateKeyPairSync('ed25519');

function signedFeed(version: string, rules: unknown[]) {
  const payload = JSON.stringify({ version, rules });
  return JSON.stringify({ payload, signature: sign(null, Buffer.from(payload), privateKey).toString('base64') });
}

before(async () => {
  feedServer = createHttp((_req, res) => res.end(feedBody));
  await new Promise<void>((r) => feedServer.listen(0, '127.0.0.1', () => r()));
  const port = (feedServer.address() as { port: number }).port;
  feedBody = signedFeed('2026.11.01', [
    {
      id: 'feed-new-trick',
      category: 'rce',
      severity: 5,
      targets: ['query'],
      pattern: 'brand-new-exploit-string',
      description: 'x',
      mitigation: 'y',
    },
  ]);
  s = await freshServer('stopalava_test_rt', {
    SENTINEL_RULE_FEED_URL: `http://127.0.0.1:${port}/feed.json`,
    SENTINEL_RULE_FEED_PUBLIC_KEY: publicKey.export({ type: 'spki', format: 'pem' }).toString(),
  });
  await s.ctx.db.query(`
    CREATE TABLE public.messages (id serial PRIMARY KEY, room text NOT NULL, body text NOT NULL, private boolean NOT NULL DEFAULT false);
    ALTER TABLE public.messages ENABLE ROW LEVEL SECURITY;
    CREATE POLICY public_msgs ON public.messages FOR SELECT TO anon USING (NOT private);
    GRANT SELECT ON public.messages TO anon;
    SELECT realtime.enable('public.messages');
  `);
  await s.ctx.schema.load();
  await s.app.listen({ port: 0, host: '127.0.0.1' });
  base = `127.0.0.1:${(s.app.server.address() as { port: number }).port}`;
});

after(async () => {
  await s.close();
  feedServer.close();
});

test('realtime delivers inserts filtered by subscription and by RLS', async () => {
  const anon = await s.ctx.jwt.anonKey;
  const ws = new WebSocket(`ws://${base}/realtime/v1/websocket?apikey=${anon}`);
  const received: any[] = [];
  ws.on('message', (m) => received.push(JSON.parse(m.toString())));
  await new Promise((r) => ws.once('open', r));
  ws.send(
    JSON.stringify({ type: 'subscribe', id: 's1', table: 'messages', event: 'INSERT', filter: { room: 'eq.general' } }),
  );
  await waitFor(() => received.some((m) => m.type === 'subscribed'));

  await s.ctx.db.query(
    `INSERT INTO public.messages (room, body) VALUES ('general', 'hello'), ('other', 'not for you')`,
  );
  await s.ctx.db.query(`INSERT INTO public.messages (room, body, private) VALUES ('general', 'secret', true)`);
  await waitFor(() => received.some((m) => m.type === 'change'));
  await new Promise((r) => setTimeout(r, 300));

  const changes = received.filter((m) => m.type === 'change');
  assert.deepEqual(
    changes.map((c) => c.record.body),
    ['hello'],
  ); // filter + RLS both applied
  ws.close();
});

test('DELETE events reach only roles allowed to read the table', async () => {
  await s.ctx.db.query(`
    CREATE TABLE public.payroll (employee text PRIMARY KEY, salary int);
    REVOKE ALL ON public.payroll FROM anon, authenticated;
    SELECT realtime.enable('public.payroll');
    INSERT INTO public.payroll VALUES ('alice@corp.example', 100), ('bob@corp.example', 90);
  `);
  await s.ctx.schema.load();
  const anon = await s.ctx.jwt.anonKey;
  const ws = new WebSocket(`ws://${base}/realtime/v1/websocket?apikey=${anon}`);
  const received: any[] = [];
  ws.on('message', (m) => received.push(JSON.parse(m.toString())));
  await new Promise((r) => ws.once('open', r));
  ws.send(JSON.stringify({ type: 'subscribe', id: 'p', table: 'payroll', event: '*' }));
  ws.send(JSON.stringify({ type: 'subscribe', id: 'm', table: 'messages', event: 'DELETE' }));
  await waitFor(() => received.filter((m) => m.type === 'subscribed').length === 2);
  await s.ctx.db.query(`DELETE FROM public.payroll WHERE employee = 'alice@corp.example'`);
  const [msg] = (await s.ctx.db.query(`INSERT INTO public.messages (room, body) VALUES ('x', 'y') RETURNING id`)).rows;
  await s.ctx.db.query(`DELETE FROM public.messages WHERE id = $1`, [msg.id]);
  // The messages DELETE (anon may read that table) arrives; nothing about payroll does.
  await waitFor(() => received.some((m) => m.type === 'change' && m.table === 'messages'));
  await new Promise((r) => setTimeout(r, 300));
  assert.deepEqual(
    received.filter((m) => m.type === 'change' && m.table === 'payroll'),
    [],
  );
  ws.close();
});

test('realtime rejects connections without a valid key', async () => {
  const ws = new WebSocket(`ws://${base}/realtime/v1/websocket?apikey=garbage`);
  const code = await new Promise<number>((r) => ws.on('close', (c) => r(c)));
  assert.equal(code, 4001);
});

test('signed rule feed adds new attack signatures; tampered feeds are refused', async () => {
  await waitFor(() => s.ctx.sentinel.feedVersion === '2026.11.01');
  const r = await s.app.inject({ url: '/health?q=brand-new-exploit-string', remoteAddress: '10.9.9.1' });
  assert.equal(r.statusCode, 403);

  // An attacker who controls the network swaps the payload: signature check fails, old rules stay.
  const good = JSON.parse(signedFeed('2026.11.02', []));
  feedBody = JSON.stringify({
    payload: JSON.stringify({ version: '2026.11.02', rules: [] }),
    signature: JSON.parse(signedFeed('x', [{}])).signature,
  });
  const res = await s.ctx.sentinel.updateFeed();
  assert.match(res.error ?? '', /signature/);
  assert.equal(s.ctx.sentinel.feedVersion, '2026.11.01');

  feedBody = JSON.stringify(good);
  const ok = await s.ctx.sentinel.updateFeed();
  assert.equal(ok.updated, true);
  assert.equal(s.ctx.sentinel.feedVersion, '2026.11.02');

  // A validly signed but older feed is a rollback, and an expired one is stale: both refused.
  feedBody = signedFeed('2025.01.01', []);
  const old = await s.ctx.sentinel.updateFeed();
  assert.match(old.error ?? '', /older than the installed/);
  assert.equal(s.ctx.sentinel.feedVersion, '2026.11.02');
  const expired = JSON.stringify({ version: '2026.12.01', rules: [], expires_at: '2026-01-01T00:00:00Z' });
  feedBody = JSON.stringify({
    payload: expired,
    signature: sign(null, Buffer.from(expired), privateKey).toString('base64'),
  });
  assert.match((await s.ctx.sentinel.updateFeed()).error ?? '', /expired/);
  assert.equal(s.ctx.sentinel.feedVersion, '2026.11.02');
});

async function waitFor(cond: () => boolean, ms = 5000) {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error('timed out waiting for condition');
    await new Promise((r) => setTimeout(r, 25));
  }
}
