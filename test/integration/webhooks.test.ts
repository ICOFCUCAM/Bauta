import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createServer as createHttp, type Server as HttpServer } from 'node:http';
import { signPayload } from '../../src/webhooks/index.js';
import type { Server } from '../../src/server.js';
import { freshServer, newIp } from './helpers.js';

let s: Server;
let service: string;
let receiver: HttpServer;
let receiverUrl: string;
const received: { headers: Record<string, string | string[] | undefined>; body: string }[] = [];
let failNext = 0;

before(async () => {
  receiver = createHttp((req, res) => {
    let body = '';
    req.on('data', (d) => (body += d));
    req.on('end', () => {
      if (failNext > 0) {
        failNext--;
        res.statusCode = 503;
        return res.end('try later');
      }
      received.push({ headers: req.headers, body });
      res.end('ok');
    });
  });
  await new Promise<void>((r) => receiver.listen(0, '127.0.0.1', () => r()));
  receiverUrl = `http://127.0.0.1:${(receiver.address() as { port: number }).port}/hook`;
  s = await freshServer('stopalava_test_webhooks', { WEBHOOK_ALLOW_PRIVATE_NETWORKS: 'true' });
  service = await s.ctx.jwt.serviceKey;
  await s.ctx.db.query(`
    CREATE TABLE public.orders (id serial PRIMARY KEY, user_id uuid DEFAULT auth.uid(), total int);
    ALTER TABLE public.orders ENABLE ROW LEVEL SECURITY;
    CREATE POLICY own ON public.orders FOR ALL TO authenticated USING (user_id = auth.uid()) WITH CHECK (user_id = auth.uid());
    GRANT ALL ON public.orders TO authenticated;
    GRANT USAGE ON SEQUENCE public.orders_id_seq TO authenticated;
  `);
  await s.ctx.schema.load();
});

after(async () => {
  await s.close();
  receiver.close();
  delete process.env.WEBHOOK_ALLOW_PRIVATE_NETWORKS;
});

const admin = (method: 'GET' | 'POST' | 'PATCH' | 'DELETE', url: string, payload?: object) =>
  s.app.inject({ method, url, payload, remoteAddress: newIp(), headers: { apikey: service } });

async function drain() {
  // Make all pending deliveries due, then run the worker.
  await s.ctx.db.query(`UPDATE stopalava.webhook_deliveries SET next_attempt_at = now() WHERE status = 'pending'`);
  await s.webhooks.tick();
}

let hookId: string;
let secret: string;

test('a row change by a user (under RLS) is delivered, signed, with record and old_record', async () => {
  const created = await admin('POST', '/webhooks/v1/hooks', {
    name: 'orders-sync',
    table: 'orders',
    events: ['INSERT', 'UPDATE'],
    url: receiverUrl,
    headers: { Authorization: 'Bearer downstream-token' },
  });
  assert.equal(created.statusCode, 200, created.body);
  hookId = created.json().id;
  secret = created.json().secret;
  assert.equal((await admin('GET', '/webhooks/v1/hooks')).json()[0].secret, undefined); // never listed

  const signup = await s.app.inject({
    method: 'POST',
    url: '/auth/v1/signup',
    headers: { apikey: await s.ctx.jwt.anonKey },
    payload: { email: 'buyer@example.com', password: 'webhook passphrase' },
  });
  const user = { apikey: await s.ctx.jwt.anonKey, authorization: `Bearer ${signup.json().access_token}` };
  const ins = await s.app.inject({ method: 'POST', url: '/rest/v1/orders', headers: user, payload: { total: 42 } });
  assert.equal(ins.statusCode, 201, ins.body);
  await s.app.inject({ method: 'PATCH', url: '/rest/v1/orders?total=eq.42', headers: user, payload: { total: 50 } });

  await drain();
  assert.equal(received.length, 2);
  const [first, second] = received.map((r) => ({ ...r, json: JSON.parse(r.body) }));
  assert.equal(first.json.type, 'INSERT');
  assert.equal(first.json.record.total, 42);
  assert.equal(first.json.old_record, null);
  assert.equal(second.json.type, 'UPDATE');
  assert.equal(second.json.old_record.total, 42);
  assert.equal(second.json.record.total, 50);
  assert.equal(first.headers.authorization, 'Bearer downstream-token');

  // The receiver can verify the signature.
  const [, t, v1] = /^t=(\d+),v1=([0-9a-f]+)$/.exec(String(first.headers['x-stopalava-signature']))!;
  assert.equal(v1, signPayload(secret, Number(t), first.body));
});

test('changes in a rolled-back transaction are never sent; unsubscribed events are ignored', async () => {
  const before = received.length;
  await s.ctx.db.query(`BEGIN; INSERT INTO public.orders (total) VALUES (1); ROLLBACK;`).catch(() => {});
  await s.ctx.db.query(`DELETE FROM public.orders`); // DELETE isn't subscribed
  await drain();
  assert.equal(received.length, before);
});

test('failures retry with backoff, then succeed', async () => {
  failNext = 2;
  await s.ctx.db.query(`INSERT INTO public.orders (total) VALUES (7)`);
  await drain();
  await drain();
  let row = (await admin('GET', `/webhooks/v1/hooks/${hookId}/deliveries?limit=1`)).json()[0];
  assert.equal(row.status, 'pending');
  assert.equal(row.attempts, 2);
  assert.equal(row.last_error, 'HTTP 503');
  await drain();
  row = (await admin('GET', `/webhooks/v1/hooks/${hookId}/deliveries?limit=1`)).json()[0];
  assert.equal(row.status, 'delivered');
});

test('after too many failures a delivery is dead-lettered and can be retried manually', async () => {
  failNext = 100;
  await s.ctx.db.query(`INSERT INTO public.orders (total) VALUES (8)`);
  for (let i = 0; i < 8; i++) await drain();
  let row = (await admin('GET', `/webhooks/v1/hooks/${hookId}/deliveries?limit=1`)).json()[0];
  assert.equal(row.status, 'dead');
  failNext = 0;
  assert.equal((await admin('POST', `/webhooks/v1/deliveries/${row.id}/retry`)).statusCode, 200);
  await drain();
  row = (await admin('GET', `/webhooks/v1/hooks/${hookId}/deliveries?limit=1`)).json()[0];
  assert.equal(row.status, 'delivered');
});

test('disable, rotate secret, delete', async () => {
  await admin('PATCH', `/webhooks/v1/hooks/${hookId}`, { enabled: false });
  const before = received.length;
  await s.ctx.db.query(`INSERT INTO public.orders (total) VALUES (9)`);
  await drain();
  assert.equal(received.length, before);

  const rotated = await admin('POST', `/webhooks/v1/hooks/${hookId}/rotate-secret`);
  assert.notEqual(rotated.json().secret, secret);
  assert.equal((await admin('DELETE', `/webhooks/v1/hooks/${hookId}`)).statusCode, 204);
  const triggers = await s.ctx.db.query(`SELECT 1 FROM pg_trigger WHERE tgname LIKE 'stopalava_webhook_%'`);
  assert.equal(triggers.rowCount, 0);
});

test('validation: unknown tables, bad events, reserved headers, admin only', async () => {
  assert.equal(
    (await admin('POST', '/webhooks/v1/hooks', { name: 'x', table: 'nope', events: ['INSERT'], url: receiverUrl }))
      .statusCode,
    400,
  );
  assert.equal(
    (await admin('POST', '/webhooks/v1/hooks', { name: 'x', table: 'orders', events: ['TRUNCATE'], url: receiverUrl }))
      .statusCode,
    400,
  );
  const hdr = await admin('POST', '/webhooks/v1/hooks', {
    name: 'x',
    table: 'orders',
    events: ['INSERT'],
    url: receiverUrl,
    headers: { 'X-Stopalava-Signature': 'forged' },
  });
  assert.equal(hdr.statusCode, 400);
  const anonTry = await s.app.inject({
    method: 'POST',
    url: '/webhooks/v1/hooks',
    remoteAddress: newIp(),
    headers: { apikey: await s.ctx.jwt.anonKey },
    payload: { name: 'x', table: 'orders', events: ['INSERT'], url: receiverUrl },
  });
  assert.equal(anonTry.statusCode, 403);
});
