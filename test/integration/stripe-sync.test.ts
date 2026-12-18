import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { createServer, type Server as HttpServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { Server } from '../../src/server.js';
import { stripeSignatureOk } from '../../src/integrations/stripe-sync.js';
import { freshServer, newIp } from './helpers.js';

/** The Stripe Sync Engine (batch 9 theme 8), against a stand-in for the Stripe API. */
const KEY = 'sk_test_' + 'a'.repeat(24);
const WHSEC = 'whsec_' + 'b'.repeat(32);
let s: Server;
let service: string;
let stripe: HttpServer;
const seen: string[] = [];
let failCustomersPage2 = false;

const now = () => Math.floor(Date.now() / 1000);
const customers = [
  {
    id: 'cus_1',
    object: 'customer',
    email: 'ada@example.com',
    name: 'Ada',
    created: now() - 100,
    livemode: false,
    metadata: { plan: 'pro' },
  },
  {
    id: 'cus_2',
    object: 'customer',
    email: 'bo@example.com',
    name: 'Bo',
    created: now() - 90,
    livemode: false,
    metadata: {},
  },
  {
    id: 'cus_3',
    object: 'customer',
    email: 'cy@example.com',
    name: 'Cy',
    created: now() - 80,
    livemode: false,
    metadata: {},
  },
];
const subscription = (items: string[]) => ({
  id: 'sub_1',
  object: 'subscription',
  customer: 'cus_1',
  status: 'active',
  current_period_end: now() + 86400,
  created: now() - 50,
  livemode: false,
  metadata: {},
  items: {
    object: 'list',
    data: items.map((id) => ({
      id,
      object: 'subscription_item',
      price: { id: 'price_1', product: 'prod_1' },
      quantity: 2,
    })),
  },
});

before(async () => {
  stripe = createServer((req, res) => {
    const url = new URL(req.url!, 'http://x');
    seen.push(`${url.pathname}${url.search}`);
    const json = (code: number, body: unknown) => {
      res.writeHead(code, { 'content-type': 'application/json' });
      res.end(JSON.stringify(body));
    };
    if (req.headers.authorization !== `Bearer ${KEY}`)
      return json(401, { error: { message: 'Invalid API Key provided' } });
    if (url.pathname === '/v1/account') return json(200, { id: 'acct_123', object: 'account' });
    if (url.pathname === '/v1/customers') {
      const after = url.searchParams.get('starting_after');
      if (after === 'cus_2' && failCustomersPage2) {
        failCustomersPage2 = false;
        return json(400, { error: { message: 'Something went wrong for this page' } });
      }
      const start = after ? customers.findIndex((c) => c.id === after) + 1 : 0;
      const page = customers.slice(start, start + 2);
      return json(200, { object: 'list', data: page, has_more: start + 2 < customers.length });
    }
    if (url.pathname === '/v1/customers/cus_2') return json(200, { ...customers[1], email: 'bo-fresh@example.com' });
    if (url.pathname === '/v1/subscriptions')
      return json(200, { object: 'list', data: [subscription(['si_1', 'si_2'])], has_more: false });
    return json(200, { object: 'list', data: [], has_more: false });
  });
  await new Promise<void>((r) => stripe.listen(0, '127.0.0.1', r));
  s = await freshServer('bauta_test_stripe_sync', {
    STRIPE_API_URL: `http://127.0.0.1:${(stripe.address() as AddressInfo).port}`,
  });
  service = await s.ctx.jwt.serviceKey;
});

after(async () => {
  await s?.close();
  stripe?.close();
});

const req = (method: 'GET' | 'POST' | 'PATCH' | 'DELETE', url: string, payload?: object) =>
  s.app.inject({ method, url, headers: { apikey: service }, remoteAddress: newIp(), ...(payload ? { payload } : {}) });
const signed = (event: object, at = now(), secret = WHSEC) => {
  const body = JSON.stringify(event);
  const sig = createHmac('sha256', secret).update(`${at}.${body}`).digest('hex');
  return s.app.inject({
    method: 'POST',
    url: '/stripe/v1/webhook',
    headers: { 'content-type': 'application/json', 'stripe-signature': `t=${at},v1=${sig}` },
    payload: body,
    remoteAddress: newIp(),
  });
};
const rows = async (sql: string) => (await s.ctx.db.query(sql)).rows;

test('signatures: Stripe’s scheme, several v1 values, and a tolerance', () => {
  const body = '{"a":1}';
  const t = now();
  const sig = createHmac('sha256', 'whsec_x').update(`${t}.${body}`).digest('hex');
  assert.ok(stripeSignatureOk('whsec_x', body, `t=${t},v1=${sig}`));
  assert.ok(stripeSignatureOk('whsec_x', body, `t=${t},v1=${'0'.repeat(64)},v1=${sig}`));
  assert.ok(!stripeSignatureOk('whsec_x', body + ' ', `t=${t},v1=${sig}`));
  assert.ok(
    !stripeSignatureOk(
      'whsec_x',
      body,
      `t=${t - 600},v1=${createHmac('sha256', 'whsec_x')
        .update(`${t - 600}.${body}`)
        .digest('hex')}`,
    ),
  );
  assert.ok(!stripeSignatureOk('whsec_x', body, undefined));
});

test('install checks the key and the schema, then creates the tables', async () => {
  let st = (await req('GET', '/admin/v1/integrations/stripe-sync')).json();
  assert.equal(st.installed, false);
  assert.ok(st.objects.some((o: { table: string }) => o.table === 'subscriptions'));

  let r = await req('POST', '/admin/v1/integrations/stripe-sync', { secret_key: 'pk_test_nope' });
  assert.equal(r.json().code, 'invalid_key');
  r = await req('POST', '/admin/v1/integrations/stripe-sync', { secret_key: 'sk_test_' + 'z'.repeat(24) });
  assert.equal(r.json().code, 'stripe_key_invalid');
  r = await req('POST', '/admin/v1/integrations/stripe-sync', { secret_key: KEY, schema: 'auth' });
  assert.equal(r.statusCode, 400);
  await s.ctx.db.query(`CREATE SCHEMA taken`);
  r = await req('POST', '/admin/v1/integrations/stripe-sync', { secret_key: KEY, schema: 'taken' });
  assert.equal(r.json().code, 'schema_exists');
  r = await req('POST', '/admin/v1/integrations/stripe-sync', { secret_key: KEY, webhook_secret: 'nope' });
  assert.equal(r.json().code, 'invalid_webhook_secret');

  r = await req('POST', '/admin/v1/integrations/stripe-sync', { secret_key: KEY, webhook_secret: WHSEC });
  assert.equal(r.statusCode, 201, r.body);
  st = r.json();
  assert.equal(st.installed, true);
  assert.equal(st.schema, 'stripe');
  assert.equal(st.account_id, 'acct_123');
  assert.equal(st.livemode, false);
  assert.equal(st.webhook_secret_set, true);
  assert.match(st.key_hint, /^sk_test_…aaaa$/);
  assert.ok(!JSON.stringify(st).includes(KEY), 'the key is never returned');
  assert.match(st.webhook_url, /\/stripe\/v1\/webhook$/);
  const stored = (await rows(`SELECT secret_key_enc, webhook_secret_enc FROM bauta.stripe_sync`))[0];
  assert.ok(!stored.secret_key_enc.includes('sk_test') && !stored.webhook_secret_enc.includes('whsec'));
  // The public API roles see nothing until the project grants it.
  const priv = (
    await rows(`SELECT has_schema_privilege('anon', 'stripe', 'USAGE') AS anon,
                       has_table_privilege('service_role', 'stripe.customers', 'SELECT') AS service`)
  )[0];
  assert.deepEqual(priv, { anon: false, service: true });
  r = await req('POST', '/admin/v1/integrations/stripe-sync', { secret_key: KEY });
  assert.equal(r.json().code, 'exists');
});

test('backfill pages through the API, resumes after a failure, and fills the generated columns', async () => {
  failCustomersPage2 = true;
  let r = await req('POST', '/admin/v1/integrations/stripe-sync/backfill', { wait: true });
  assert.equal(r.statusCode, 202, r.body);
  assert.equal(r.json().state, 'failed');
  assert.equal(r.json().current, 'customers');
  assert.equal(r.json().cursor, 'cus_2');
  assert.match(r.json().error, /Something went wrong/);
  seen.length = 0;
  r = await req('POST', '/admin/v1/integrations/stripe-sync/backfill', { wait: true, resume: true });
  const b = r.json();
  assert.equal(b.state, 'done', JSON.stringify(b));
  assert.equal(b.counts.customers, 3);
  assert.equal(b.counts.subscriptions, 1);
  assert.ok(seen.includes('/v1/customers?limit=100&starting_after=cus_2'), 'resumed from the last customer copied');
  assert.ok(seen.some((u) => u.startsWith('/v1/subscriptions?limit=100&status=all')));
  assert.deepEqual(
    await rows(`SELECT id, email, name, metadata->>'plan' AS plan, livemode FROM stripe.customers ORDER BY id`),
    [
      { id: 'cus_1', email: 'ada@example.com', name: 'Ada', plan: 'pro', livemode: false },
      { id: 'cus_2', email: 'bo@example.com', name: 'Bo', plan: null, livemode: false },
      { id: 'cus_3', email: 'cy@example.com', name: 'Cy', plan: null, livemode: false },
    ],
  );
  const sub = (
    await rows(`SELECT customer, status, current_period_end > now() AS future FROM stripe.subscriptions`)
  )[0];
  assert.deepEqual(sub, { customer: 'cus_1', status: 'active', future: true });
  assert.deepEqual(
    await rows(`SELECT id, subscription, price, product, quantity::int FROM stripe.subscription_items ORDER BY id`),
    [
      { id: 'si_1', subscription: 'sub_1', price: 'price_1', product: 'prod_1', quantity: 2 },
      { id: 'si_2', subscription: 'sub_1', price: 'price_1', product: 'prod_1', quantity: 2 },
    ],
  );
  const st = (await req('GET', '/admin/v1/integrations/stripe-sync')).json();
  assert.equal(st.objects.find((o: { table: string }) => o.table === 'customers').rows, 3);
  // One object fetched again on demand.
  r = await req('POST', '/admin/v1/integrations/stripe-sync/refresh', { table: 'customers', id: 'cus_2' });
  assert.equal(r.statusCode, 200, r.body);
  assert.equal((await rows(`SELECT email FROM stripe.customers WHERE id = 'cus_2'`))[0].email, 'bo-fresh@example.com');
});

test('webhooks: signed, applied once, never older over newer, deletions and item removal', async () => {
  const t = now() + 5;
  const update = {
    id: 'evt_1',
    object: 'event',
    type: 'customer.updated',
    created: t,
    data: { object: { ...customers[0], email: 'ada@new.example.com' } },
  };
  let r = await signed(update);
  assert.equal(r.statusCode, 200, r.body);
  assert.deepEqual(r.json(), { received: true, applied: true });
  assert.equal((await rows(`SELECT email FROM stripe.customers WHERE id = 'cus_1'`))[0].email, 'ada@new.example.com');
  // A retry of the same event changes nothing.
  r = await signed(update);
  assert.deepEqual(r.json(), { received: true, duplicate: true });
  // An older event arriving late doesn't replace the newer version.
  r = await signed({
    ...update,
    id: 'evt_0',
    created: t - 3600,
    data: { object: { ...customers[0], email: 'old@example.com' } },
  });
  assert.deepEqual(r.json(), { received: true, applied: false });
  assert.equal((await rows(`SELECT email FROM stripe.customers WHERE id = 'cus_1'`))[0].email, 'ada@new.example.com');
  assert.equal((await rows(`SELECT status FROM stripe._events WHERE id = 'evt_0'`))[0].status, 'stale');

  // Wrong signature, wrong secret, stale timestamp: refused.
  r = await signed({ ...update, id: 'evt_x' }, now(), 'whsec_' + 'c'.repeat(32));
  assert.equal(r.json().code, 'invalid_signature');
  r = await signed({ ...update, id: 'evt_y' }, now() - 3600);
  assert.equal(r.json().code, 'invalid_signature');
  r = await s.app.inject({ method: 'POST', url: '/stripe/v1/webhook', payload: update, remoteAddress: newIp() });
  assert.equal(r.statusCode, 400);

  // A deletion keeps the last full version, marked deleted.
  r = await signed({
    id: 'evt_2',
    type: 'customer.deleted',
    created: t + 1,
    data: { object: { id: 'cus_3', object: 'customer', deleted: true } },
  });
  assert.deepEqual(r.json(), { received: true, applied: true });
  assert.deepEqual((await rows(`SELECT email, deleted FROM stripe.customers WHERE id = 'cus_3'`))[0], {
    email: 'cy@example.com',
    deleted: true,
  });
  // A subscription that lost an item: the item is marked deleted.
  r = await signed({
    id: 'evt_3',
    type: 'customer.subscription.updated',
    created: t + 2,
    data: { object: subscription(['si_1']) },
  });
  assert.equal(r.json().applied, true);
  assert.deepEqual(await rows(`SELECT id, deleted FROM stripe.subscription_items ORDER BY id`), [
    { id: 'si_1', deleted: false },
    { id: 'si_2', deleted: true },
  ]);
  // A new object type arrives from webhooks only.
  r = await signed({
    id: 'evt_4',
    type: 'payment_method.attached',
    created: t + 3,
    data: {
      object: {
        id: 'pm_1',
        object: 'payment_method',
        customer: 'cus_1',
        type: 'card',
        card: { brand: 'visa', last4: '4242' },
      },
    },
  });
  assert.equal(r.json().applied, true);
  assert.deepEqual((await rows(`SELECT customer, card_brand, card_last4 FROM stripe.payment_methods`))[0], {
    customer: 'cus_1',
    card_brand: 'visa',
    card_last4: '4242',
  });
  // An object the engine doesn't keep is recorded and ignored.
  r = await signed({
    id: 'evt_5',
    type: 'account.updated',
    created: t,
    data: { object: { id: 'acct_123', object: 'account' } },
  });
  assert.deepEqual(r.json(), { received: true, ignored: true });

  const st = (await req('GET', '/admin/v1/integrations/stripe-sync')).json();
  assert.equal(st.events_received, 6);
  assert.equal(st.events[0].id, 'evt_5');
  assert.ok(st.last_event_at);
  const audit = await rows(`SELECT action FROM bauta.audit_log WHERE action LIKE 'stripe_sync.%' ORDER BY id`);
  assert.deepEqual(
    audit.map((a) => a.action),
    ['stripe_sync.install', 'stripe_sync.backfill', 'stripe_sync.backfill'],
  );
});

test('keys can be changed; uninstall keeps the tables unless asked to drop them', async () => {
  let r = await req('PATCH', '/admin/v1/integrations/stripe-sync', { webhook_secret: null });
  assert.equal(r.json().webhook_secret_set, false);
  r = await signed({ id: 'evt_9', type: 'customer.updated', created: now(), data: { object: customers[1] } });
  assert.equal(r.json().code, 'no_webhook_secret');
  r = await req('DELETE', '/admin/v1/integrations/stripe-sync');
  assert.equal(r.statusCode, 200, r.body);
  assert.equal((await rows(`SELECT count(*)::int AS n FROM stripe.customers`))[0].n, 3);
  r = await signed({ id: 'evt_10', type: 'customer.updated', created: now(), data: { object: customers[1] } });
  assert.equal(r.statusCode, 404);
  // Reinstalling into the kept schema is refused; dropping it on uninstall removes it.
  r = await req('POST', '/admin/v1/integrations/stripe-sync', { secret_key: KEY });
  assert.equal(r.json().code, 'schema_exists');
  await s.ctx.db.query(`DROP SCHEMA stripe CASCADE`);
  r = await req('POST', '/admin/v1/integrations/stripe-sync', { secret_key: KEY, schema: 'billing' });
  assert.equal(r.statusCode, 201, r.body);
  r = await req('DELETE', '/admin/v1/integrations/stripe-sync?drop_schema=true');
  assert.equal(r.json().dropped, true);
  assert.equal((await rows(`SELECT count(*)::int AS n FROM pg_namespace WHERE nspname = 'billing'`))[0].n, 0);
});
