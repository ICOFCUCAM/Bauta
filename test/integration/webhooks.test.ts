import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createServer as createHttp, type Server as HttpServer } from 'node:http';
import { sealPlainWebhookSecrets, signPayload } from '../../src/webhooks/index.js';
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
  s = await freshServer('bauta_test_webhooks', { WEBHOOK_ALLOW_PRIVATE_NETWORKS: 'true' });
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
  await s.ctx.db.query(`UPDATE bauta.webhook_deliveries SET next_attempt_at = now() WHERE status = 'pending'`);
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
  // Stored sealed, never in plain text.
  const stored = (await s.ctx.db.query(`SELECT secret, secret_enc FROM bauta.webhooks WHERE id = $1`, [hookId]))
    .rows[0];
  assert.equal(stored.secret, null);
  assert.ok(stored.secret_enc && !stored.secret_enc.includes(secret));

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
  const [, t, v1] = /^t=(\d+),v1=([0-9a-f]+)$/.exec(String(first.headers['x-bauta-signature']))!;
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
  const triggers = await s.ctx.db.query(`SELECT 1 FROM pg_trigger WHERE tgname LIKE 'bauta_webhook_%'`);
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
    headers: { 'X-Bauta-Signature': 'forged' },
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

test('retry policy per webhook: max attempts and backoff are the webhook’s own', async () => {
  const bad = await admin('POST', '/webhooks/v1/hooks', {
    name: 'bad-policy',
    table: 'orders',
    events: ['INSERT'],
    url: receiverUrl,
    max_attempts: 50,
  });
  assert.equal(bad.statusCode, 400);
  assert.match(bad.json().message, /max_attempts must be a whole number from 1 to 20/);

  const h = (
    await admin('POST', '/webhooks/v1/hooks', {
      name: 'quick-giveup',
      table: 'orders',
      events: ['INSERT'],
      url: receiverUrl,
      max_attempts: 2,
      backoff_seconds: 30,
      timeout_ms: 2000,
    })
  ).json();
  assert.equal(h.max_attempts, 2);
  failNext = 100;
  await s.ctx.db.query(`INSERT INTO public.orders (total) VALUES (11)`);
  await s.webhooks.tick();
  let row = (await admin('GET', `/webhooks/v1/hooks/${h.id}/deliveries?limit=1`)).json()[0];
  assert.equal(row.status, 'pending');
  const wait = (new Date(row.next_attempt_at).getTime() - Date.now()) / 1000;
  assert.ok(wait > 20 && wait <= 31, `first retry after the webhook's 30s base, got ${wait}`);
  await drain();
  row = (await admin('GET', `/webhooks/v1/hooks/${h.id}/deliveries?limit=1`)).json()[0];
  assert.equal(row.status, 'dead', 'dead after the webhook’s 2 attempts, not the default 8');
  failNext = 0;

  const patched = await admin('PATCH', `/webhooks/v1/hooks/${h.id}`, { max_attempts: 5, backoff_seconds: 1 });
  assert.equal(patched.json().max_attempts, 5);
  await admin('DELETE', `/webhooks/v1/hooks/${h.id}`);
});

test('replay: dead deliveries by default; replaying delivered ones needs confirmation; receivers can dedupe', async () => {
  const h = (
    await admin('POST', '/webhooks/v1/hooks', {
      name: 'replayable',
      table: 'orders',
      events: ['INSERT'],
      url: receiverUrl,
      max_attempts: 1,
    })
  ).json();
  await s.ctx.db.query(`INSERT INTO public.orders (total) VALUES (21)`);
  await drain(); // delivered
  failNext = 100;
  await s.ctx.db.query(`INSERT INTO public.orders (total) VALUES (22), (23)`);
  await drain(); // both dead after one attempt
  failNext = 0;
  const statuses = (await admin('GET', `/webhooks/v1/hooks/${h.id}/deliveries`))
    .json()
    .map((d: { status: string }) => d.status);
  assert.deepEqual(statuses.sort(), ['dead', 'dead', 'delivered']);

  const dry = await admin('POST', `/webhooks/v1/hooks/${h.id}/replay`, { dry_run: true });
  assert.deepEqual(dry.json(), { matched: 2, already_delivered: 0, replayed: 0 });

  const before = received.length;
  const rep = await admin('POST', `/webhooks/v1/hooks/${h.id}/replay`, {});
  assert.equal(rep.json().replayed, 2);
  await drain();
  const replayed = received.slice(before);
  assert.equal(replayed.length, 2);
  for (const r of replayed) {
    assert.equal(r.headers['x-bauta-replay'], '1');
    assert.equal(r.headers['x-bauta-idempotency-key'], `${h.id}:${r.headers['x-bauta-delivery']}`);
  }

  // Everything is delivered now: replaying again would repeat side effects.
  const unconfirmed = await admin('POST', `/webhooks/v1/hooks/${h.id}/replay`, { statuses: ['delivered'] });
  assert.equal(unconfirmed.statusCode, 409);
  assert.equal(unconfirmed.json().code, 'replay_needs_confirmation');
  assert.equal(unconfirmed.json().already_delivered, 3);
  const confirmed = await admin('POST', `/webhooks/v1/hooks/${h.id}/replay`, {
    statuses: ['delivered'],
    ids: [Number(replayed[0].headers['x-bauta-delivery'])],
    confirm: true,
  });
  assert.deepEqual(confirmed.json(), { matched: 1, already_delivered: 1, replayed: 1 });
  await drain();
  assert.equal(received.at(-1)!.headers['x-bauta-replay'], '2');
  const audit = await s.ctx.db.query(`SELECT count(*)::int AS n FROM bauta.audit_log WHERE action = 'webhook.replay'`);
  assert.equal(audit.rows[0].n, 2);
  await admin('DELETE', `/webhooks/v1/hooks/${h.id}`);
});

test('payload preview shows exactly what is sent; test events reach the endpoint and report the result', async () => {
  await s.ctx.db.query(`INSERT INTO public.orders (total) VALUES (99)`);
  const draft = await admin('POST', '/webhooks/v1/preview', { table: 'orders', event: 'UPDATE', url: receiverUrl });
  assert.equal(draft.statusCode, 200, draft.body);
  assert.equal(draft.json().body.type, 'UPDATE');
  assert.equal(typeof draft.json().body.record.total, 'number');
  assert.ok(draft.json().headers['x-bauta-signature'].startsWith('t='));

  const h = (
    await admin('POST', '/webhooks/v1/hooks', { name: 'tested', table: 'orders', events: ['INSERT'], url: receiverUrl })
  ).json();
  const pv = await admin('GET', `/webhooks/v1/hooks/${h.id}/preview`);
  assert.equal(pv.json().body.webhook, 'tested');
  assert.equal(pv.json().body.type, 'INSERT');
  assert.equal(
    pv.json().headers['x-bauta-signature'].split('v1=')[1],
    signPayload(h.secret, pv.json().body.timestamp, JSON.stringify(pv.json().body)),
    'the preview is signed exactly as a delivery would be',
  );
  assert.equal(
    (await admin('GET', `/webhooks/v1/hooks/${h.id}/preview?event=DELETE`)).statusCode,
    400,
    'not subscribed',
  );

  const before = received.length;
  const t = await admin('POST', `/webhooks/v1/hooks/${h.id}/test`, {});
  assert.equal(t.statusCode, 200, t.body);
  assert.equal(t.json().ok, true);
  assert.equal(t.json().status, 200);
  assert.equal(received.length, before + 1);
  assert.equal(received.at(-1)!.headers['x-bauta-test'], '1');
  assert.equal(JSON.parse(received.at(-1)!.body).test, true);
  failNext = 1;
  const failed = (await admin('POST', `/webhooks/v1/hooks/${h.id}/test`, {})).json();
  assert.deepEqual([failed.ok, failed.error], [false, 'HTTP 503']);
  const queued = await s.ctx.db.query(`SELECT count(*)::int AS n FROM bauta.webhook_deliveries WHERE webhook_id = $1`, [
    h.id,
  ]);
  assert.equal(queued.rows[0].n, 0, 'test events are not queued or retried');
});

test('a receiver that answers with a huge body or trickles bytes never wedges the worker', async () => {
  const big = createHttp((req, res) => {
    req.resume();
    req.on('end', () => res.end(Buffer.alloc(200 * 1024, 'x')));
  });
  // Headers at once, then a byte every 200 ms forever: only an overall deadline stops it.
  const trickle = createHttp((req, res) => {
    req.resume();
    req.on('end', () => {
      res.writeHead(200);
      const t = setInterval(() => res.write('.'), 200);
      res.on('close', () => clearInterval(t));
    });
  });
  for (const srv of [big, trickle]) await new Promise<void>((r) => srv.listen(0, '127.0.0.1', () => r()));
  const urlOf = (srv: HttpServer) => `http://127.0.0.1:${(srv.address() as { port: number }).port}/hook`;
  try {
    await s.ctx.db.query(`CREATE TABLE public.big_events (id serial PRIMARY KEY, v int)`);
    await s.ctx.schema.load();
    for (const [name, srv] of [
      ['huge-body', big],
      ['trickle', trickle],
    ] as const) {
      const c = await admin('POST', '/webhooks/v1/hooks', {
        name,
        table: 'big_events',
        events: ['INSERT'],
        url: urlOf(srv),
        timeout_ms: 1000,
      });
      assert.equal(c.statusCode, 200, c.body);
    }
    await s.ctx.db.query(`INSERT INTO public.big_events (v) VALUES (1)`);
    const outcome = await Promise.race([
      drain().then(() => 'done'),
      new Promise((r) => setTimeout(() => r('hung'), 8000)),
    ]);
    assert.equal(outcome, 'done');
    const rows = (
      await s.ctx.db.query(
        `SELECT w.name, d.status, d.last_error FROM bauta.webhook_deliveries d
           JOIN bauta.webhooks w ON w.id = d.webhook_id WHERE w.name IN ('huge-body', 'trickle') ORDER BY w.name`,
      )
    ).rows;
    assert.deepEqual(rows, [
      { name: 'huge-body', status: 'delivered', last_error: null },
      { name: 'trickle', status: 'pending', last_error: 'timeout' },
    ]);
    // The worker is free for the next tick.
    assert.equal(typeof (await s.webhooks.tick()), 'number');
  } finally {
    big.close();
    trickle.close();
  }
});

test('a webhook made before secrets were sealed keeps its secret, sealed at startup', async () => {
  await s.ctx.db.query(
    `INSERT INTO bauta.webhooks (name, table_name, events, url, secret) VALUES ('legacy-plain', 'orders', '{INSERT}', $1, 'legacy-plain-secret')`,
    [receiverUrl],
  );
  assert.equal(await sealPlainWebhookSecrets(s.ctx), 1);
  const row = (await s.ctx.db.query(`SELECT id, secret, secret_enc FROM bauta.webhooks WHERE name = 'legacy-plain'`))
    .rows[0];
  assert.equal(row.secret, null);
  assert.ok(row.secret_enc);
  assert.equal(await sealPlainWebhookSecrets(s.ctx), 0);
  // Deliveries are still signed with the same secret.
  const pv = await admin('GET', `/webhooks/v1/hooks/${row.id}/preview`);
  assert.equal(pv.statusCode, 200, pv.body);
  const sig = String(pv.json().headers['x-bauta-signature']).split('v1=')[1];
  assert.equal(sig, signPayload('legacy-plain-secret', pv.json().body.timestamp, JSON.stringify(pv.json().body)));
  await admin('DELETE', `/webhooks/v1/hooks/${row.id}`);
});
