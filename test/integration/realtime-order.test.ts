import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import WebSocket from 'ws';
import { loadConfig } from '../../src/config.js';
import { createServer, type Server } from '../../src/server.js';
import { realtimeStats } from '../../src/realtime/stats.js';
import { freshServer, newIp } from './helpers.js';

// M6.11: changes are delivered in commit order on each server; subscribers with the same claims
// share one RLS check per change; and both work with two servers on one database.
let a: Server;
let b: Server;
let baseA = '';
let baseB = '';
let anon: string;

before(async () => {
  a = await freshServer('bauta_test_rt_order');
  await a.ctx.db.query(`
    CREATE TABLE public.notes (id int PRIMARY KEY, owner uuid, body text NOT NULL, n int NOT NULL DEFAULT 0);
    ALTER TABLE public.notes ENABLE ROW LEVEL SECURITY;
    CREATE POLICY anyone_public ON public.notes FOR SELECT TO anon USING (owner IS NULL);
    CREATE POLICY own ON public.notes FOR SELECT TO authenticated USING (owner IS NULL OR owner = auth.uid());
    GRANT SELECT ON public.notes TO anon, authenticated;
    SELECT realtime.enable('public.notes');`);
  await a.ctx.schema.load();
  // A second server on the same database, as behind a load balancer.
  b = await createServer(loadConfig(), { logger: false });
  await b.ctx.schema.load();
  await a.app.listen({ port: 0, host: '127.0.0.1' });
  await b.app.listen({ port: 0, host: '127.0.0.1' });
  baseA = `127.0.0.1:${(a.app.server.address() as { port: number }).port}`;
  baseB = `127.0.0.1:${(b.app.server.address() as { port: number }).port}`;
  anon = await a.ctx.jwt.anonKey;
});

after(async () => {
  await b?.close();
  await a?.close();
});

async function waitFor(cond: () => boolean, ms = 8000) {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error('timed out waiting for condition');
    await new Promise((r) => setTimeout(r, 25));
  }
}

async function subscriber(base: string, token: string, filter?: Record<string, string>) {
  const ws = new WebSocket(
    `ws://${base}/realtime/v1/websocket?apikey=${anon}${token === anon ? '' : `&access_token=${token}`}`,
  );
  const got: any[] = [];
  ws.on('message', (m) => got.push(JSON.parse(m.toString())));
  await new Promise((r) => ws.once('open', r));
  ws.send(JSON.stringify({ type: 'subscribe', id: 's', table: 'notes', event: '*', ...(filter ? { filter } : {}) }));
  await waitFor(() => got.some((m) => m.type === 'subscribed'));
  return { ws, changes: () => got.filter((m) => m.type === 'change') };
}

async function user(email: string) {
  const r = await a.app.inject({
    method: 'POST',
    url: '/auth/v1/signup',
    headers: { apikey: anon },
    payload: { email, password: 'realtime order passphrase' },
    remoteAddress: newIp(),
  });
  assert.equal(r.statusCode, 200, r.body);
  return { token: r.json().access_token as string, id: r.json().user.id as string };
}

test('changes arrive in commit order, on both servers', async () => {
  const onA = await subscriber(baseA, anon);
  const onB = await subscriber(baseB, anon);
  // Many quick commits: insert then update each row, so an overtaking UPDATE would show.
  for (let i = 1; i <= 40; i++) {
    await a.ctx.db.query(`INSERT INTO public.notes (id, body) VALUES ($1, 'v0')`, [i]);
    await a.ctx.db.query(`UPDATE public.notes SET body = 'v1', n = 1 WHERE id = $1`, [i]);
  }
  for (const s of [onA, onB]) {
    await waitFor(() => s.changes().length >= 80);
    const seq = s.changes().map((c) => `${c.record.id}:${c.event}`);
    const expected = Array.from({ length: 40 }, (_, k) => [`${k + 1}:INSERT`, `${k + 1}:UPDATE`]).flat();
    assert.deepEqual(seq, expected);
  }
  onA.ws.close();
  onB.ws.close();
  await a.ctx.db.query(`DELETE FROM public.notes`);
});

test('subscribers with the same claims share one RLS check; filters and RLS still apply per subscriber', async () => {
  const ada = await user('ada.rt@example.com');
  const bob = await user('bob.rt@example.com');
  const anons = await Promise.all(Array.from({ length: 5 }, () => subscriber(baseA, anon)));
  const filtered = await subscriber(baseA, anon, { body: 'eq.hello' });
  const adaSubs = [await subscriber(baseA, ada.token), await subscriber(baseA, ada.token)];
  const bobSub = await subscriber(baseA, bob.token);

  const before = realtimeStats.rlsChecks;
  await a.ctx.db.query(`INSERT INTO public.notes (id, owner, body) VALUES (100, $1, 'ada only')`, [ada.id]);
  await a.ctx.db.query(`INSERT INTO public.notes (id, body) VALUES (101, 'hello')`);
  await waitFor(() => adaSubs.every((s) => s.changes().length === 2) && filtered.changes().length === 1);
  await new Promise((r) => setTimeout(r, 300));
  await a.realtime.drained();

  // Three groups per change (anon, ada, bob), not nine subscriptions.
  assert.equal(realtimeStats.rlsChecks - before, 6);
  for (const s of anons)
    assert.deepEqual(
      s.changes().map((c) => c.record.body),
      ['hello'],
    );
  assert.deepEqual(
    filtered.changes().map((c) => c.record.body),
    ['hello'],
  );
  for (const s of adaSubs)
    assert.deepEqual(
      s.changes().map((c) => c.record.body),
      ['ada only', 'hello'],
    );
  assert.deepEqual(
    bobSub.changes().map((c) => c.record.body),
    ['hello'],
    'RLS hides ada’s note from bob',
  );
  // The filter flags never reach clients.
  assert.deepEqual(Object.keys(filtered.changes()[0].record).sort(), ['body', 'id', 'n', 'owner']);
  for (const s of [...anons, filtered, ...adaSubs, bobSub]) s.ws.close();
});
