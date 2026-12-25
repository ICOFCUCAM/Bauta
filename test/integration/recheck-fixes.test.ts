import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createServer as createHttp } from 'node:http';
import type { AddressInfo } from 'node:net';
import { createHmac } from 'node:crypto';
import { decodeJwt } from 'jose';
import type { Server } from '../../src/server.js';
import { freshServer, newIp } from './helpers.js';
import { base32Decode, currentStep, totp } from '../../src/auth/mfa.js';
// @ts-expect-error Studio module (plain JS, no declarations)
import { SQL_TEMPLATES } from '../../studio/app/pages/sql-templates.js';

/** Gaps found by the December recheck of the 604 Supabase dashboard items, and their fixes. */
const DB = 'bauta_test_recheck_fixes';
let s: Server;
let anon: string;
let service: string;

before(async () => {
  // The HTTP hook test's endpoint listens on 127.0.0.1: allow private addresses here (the refusal
  // itself is covered in test/unit/auth-hooks.test.ts).
  s = await freshServer(DB, {
    AUTH_EMAIL_CONFIRM: 'false',
    AUTH_EMAIL_RATE_LIMIT: '0',
    WEBHOOK_ALLOW_PRIVATE_NETWORKS: 'true',
  });
  anon = await s.ctx.jwt.anonKey;
  service = await s.ctx.jwt.serviceKey;
});

after(async () => {
  await s.close();
  delete process.env.AUTH_EMAIL_CONFIRM;
  delete process.env.AUTH_EMAIL_RATE_LIMIT;
});

const sql = async (query: string) =>
  (
    await s.app.inject({ method: 'POST', url: '/admin/v1/sql', headers: { apikey: service }, payload: { query } })
  ).json();
const signUp = async (email: string) => {
  const r = await s.app.inject({
    method: 'POST',
    url: '/auth/v1/signup',
    headers: { apikey: anon },
    payload: { email, password: 'recheck passphrase 1' },
    remoteAddress: newIp(),
  });
  assert.equal(r.statusCode, 200, r.body);
  return { token: r.json().access_token as string, id: r.json().user.id as string };
};
const rest = (method: string, url: string, token?: string, payload?: unknown, headers: Record<string, string> = {}) =>
  s.app.inject({
    method: method as 'GET',
    url,
    headers: { apikey: anon, ...(token && { authorization: `Bearer ${token}` }), ...headers },
    ...(payload !== undefined && { payload: payload as object }),
    remoteAddress: newIp(),
  });

test('the SQL editor runs CREATE/DROP INDEX CONCURRENTLY and VACUUM, which cannot run in a transaction', async () => {
  await sql('create table public.big (id int primary key, v text)');
  const made = await sql('create index concurrently big_v_idx on public.big (v)');
  assert.equal(made.error, undefined, JSON.stringify(made.error));
  assert.equal(made.transaction, false);
  const idx = await sql(`select indexname from pg_indexes where tablename = 'big' and indexname = 'big_v_idx'`);
  assert.deepEqual(idx.results[0].rows, [['big_v_idx']]);
  assert.equal((await sql('vacuum (analyze) public.big')).error, undefined);
  assert.equal((await sql('drop index concurrently public.big_v_idx')).error, undefined);

  // Several statements: each runs on its own; a failure says which ones already ran.
  const mixed = await sql(
    'create index concurrently big_a on public.big (v); create index concurrently big_a on public.big (v);',
  );
  assert.match(mixed.error.message, /already exists/);
  assert.match(mixed.error.detail, /Statements 1 to 1 ran/);
  // Ordinary SQL still runs in one transaction: a failure undoes everything.
  const tx = await sql('create table public.t1 (id int); select 1/0;');
  assert.ok(tx.error);
  assert.equal((await sql(`select to_regclass('public.t1')::text`)).results[0].rows[0][0], null);
});

test('every SQL quickstart runs, and the app can use it through the API as its policies intend', async () => {
  const quickstarts = (SQL_TEMPLATES as { id: string; kind: string; sql: string }[]).filter(
    (t) => t.kind === 'quickstart',
  );
  assert.ok(quickstarts.length >= 9);
  // The two vector templates need pgvector, which a plain PostgreSQL does not ship.
  const hasPgvector =
    (await sql(`select 1 from pg_available_extensions where name = 'vector'`)).results[0].rows.length === 1;
  const VECTOR = ['qs-vector-search', 'qs-langchain'];
  for (const q of quickstarts) {
    if (!hasPgvector && VECTOR.includes(q.id)) continue;
    // The two vector templates both create public.documents: run them one after the other.
    if (q.id === 'qs-langchain') await sql('drop function public.match_documents; drop table public.documents');
    const r = await sql(q.sql);
    assert.equal(r.error, undefined, `${q.id}: ${JSON.stringify(r.error)}`);
  }

  // Public tables are readable without signing in.
  for (const t of ['colors', 'instruments', 'products', 'prices', 'profiles']) {
    const r = await rest('GET', `/rest/v1/${t}?select=*`);
    assert.equal(r.statusCode, 200, `${t}: ${r.body}`);
  }
  assert.equal((await rest('GET', '/rest/v1/colors?name=eq.navy&select=hex')).json()[0].hex, '#000080');

  const ann = await signUp('ann.qs@example.com');
  const bob = await signUp('bob.qs@example.com');

  // User management: a profile was created at sign-up, and its owner can update it.
  const prof = await rest('PATCH', `/rest/v1/profiles?id=eq.${ann.id}`, ann.token, { username: 'ann' });
  assert.equal(prof.statusCode, 204, prof.body);
  assert.equal((await rest('GET', `/rest/v1/profiles?id=eq.${ann.id}&select=username`)).json()[0].username, 'ann');

  // Todos: each person sees only their own.
  assert.equal((await rest('POST', '/rest/v1/todos', ann.token, { task: 'write tests' })).statusCode, 201);
  assert.equal((await rest('GET', '/rest/v1/todos?select=task', ann.token)).json().length, 1);
  assert.equal((await rest('GET', '/rest/v1/todos?select=task', bob.token)).json().length, 0);

  // Chat: the creator makes a channel, joins it, adds someone, and both talk; others see nothing.
  const ch = await rest(
    'POST',
    '/rest/v1/channels',
    ann.token,
    { slug: 'general' },
    { prefer: 'return=representation' },
  );
  assert.equal(ch.statusCode, 201, ch.body);
  const channel = ch.json()[0].id;
  const join = await rest('POST', '/rest/v1/channel_members', ann.token, {
    channel_id: channel,
    user_id: ann.id,
    role: 'owner',
  });
  assert.equal(join.statusCode, 201, join.body);
  assert.equal(
    (await rest('POST', '/rest/v1/messages', bob.token, { channel_id: channel, message: 'hi' })).statusCode,
    403,
    'not a member yet',
  );
  assert.equal(
    (await rest('POST', '/rest/v1/channel_members', ann.token, { channel_id: channel, user_id: bob.id })).statusCode,
    201,
  );
  assert.equal(
    (await rest('POST', '/rest/v1/messages', bob.token, { channel_id: channel, message: 'hi' })).statusCode,
    201,
  );
  assert.equal((await rest('GET', '/rest/v1/messages?select=message', ann.token)).json().length, 1);
  const carl = await signUp('carl.qs@example.com');
  assert.equal((await rest('GET', '/rest/v1/messages?select=message', carl.token)).json().length, 0);
  assert.equal((await rest('GET', '/rest/v1/channels?select=slug', carl.token)).json().length, 0);

  // Stripe: people read their own subscription only.
  await sql(`insert into public.products (id, name) values ('prod_1', 'Pro');
             insert into public.prices (id, product_id, currency) values ('price_1', 'prod_1', 'usd');
             insert into public.subscriptions (id, user_id, status, price_id) values ('sub_1', '${ann.id}', 'active', 'price_1');`);
  assert.equal((await rest('GET', '/rest/v1/subscriptions?select=id', ann.token)).json().length, 1);
  assert.equal((await rest('GET', '/rest/v1/subscriptions?select=id', bob.token)).json().length, 0);

  // Auth.js: only the service key reaches next_auth.
  const grants = await sql(
    `select has_table_privilege('service_role', 'next_auth.users', 'insert'),
            has_table_privilege('anon', 'next_auth.users', 'select'),
            has_schema_privilege('authenticated', 'next_auth', 'usage')`,
  );
  assert.deepEqual(grants.results[0].rows[0], [true, false, false]);

  // Vector search (LangChain variant last): signed-in users search through the function.
  if (!hasPgvector) return;
  const doc = await sql(`insert into public.documents (content, embedding)
                         values ('hello', array_fill(0.1, array[1536])::extensions.vector) returning id`);
  assert.equal(doc.error, undefined, JSON.stringify(doc.error));
});

test('the custom access token hook can be an HTTPS endpoint, signed like the other HTTP hooks', async () => {
  const secret = 'recheck-hook-secret-0123456789';
  const seen: { sigOk: boolean; event: { user_id: string; authentication_method: string } }[] = [];
  let reject = false;
  const hook = createHttp((req, res) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      const h = req.headers as Record<string, string>;
      const sig = createHmac('sha256', secret)
        .update(`${h['webhook-id']}.${h['webhook-timestamp']}.${body}`)
        .digest('base64');
      const event = JSON.parse(body);
      seen.push({ sigOk: h['webhook-signature'] === `v1,${sig}`, event });
      res.setHeader('content-type', 'application/json');
      if (reject) return res.end(JSON.stringify({ error: { http_code: 403, message: 'Account suspended' } }));
      // Adds a claim, and tries to change a protected one (ignored).
      res.end(JSON.stringify({ claims: { ...event.claims, plan: 'pro', role: 'service_role' } }));
    });
  });
  await new Promise<void>((ok) => hook.listen(0, '127.0.0.1', ok));
  const auth = s.ctx.cfg.auth;
  auth.accessTokenHook = `http://127.0.0.1:${(hook.address() as AddressInfo).port}/hook`;
  auth.hooks.secret = secret;
  try {
    const u = await signUp('hooked@example.com');
    const claims = decodeJwt(u.token);
    assert.equal(claims.plan, 'pro');
    assert.equal(claims.role, 'authenticated', 'protected claims are kept');
    assert.equal(seen.length, 1);
    assert.ok(seen[0].sigOk, 'the request is signed with AUTH_HOOK_SECRET');
    assert.equal(seen[0].event.user_id, u.id);

    const st = await s.app.inject({ method: 'GET', url: '/admin/v1/auth/security', headers: { apikey: service } });
    assert.equal(st.json().hooks.custom_access_token, true);

    reject = true;
    const r = await s.app.inject({
      method: 'POST',
      url: '/auth/v1/token?grant_type=password',
      headers: { apikey: anon },
      payload: { email: 'hooked@example.com', password: 'recheck passphrase 1' },
      remoteAddress: newIp(),
    });
    assert.equal(r.statusCode, 403, r.body);
    assert.match(r.body, /Account suspended/);
  } finally {
    auth.accessTokenHook = undefined;
    hook.close();
  }
});

test('the logs warehouse: apps send their own events, then query them with SQL', async () => {
  const send = (payload: unknown) =>
    s.app.inject({
      method: 'POST',
      url: '/admin/v1/logs/events',
      headers: { apikey: service },
      payload: payload as object,
    });
  const ok = await send({
    collection: 'checkout',
    events: [
      { event: 'order.paid', message: 'Order 1 paid', data: { order: 1, amount: 25 } },
      { event: 'order.paid', message: 'Order 2 paid', data: { order: 2, amount: 40 } },
      { event: 'order.failed', level: 'warn', message: 'Card declined', data: { order: 3 } },
    ],
  });
  assert.equal(ok.statusCode, 202, ok.body);
  assert.equal(ok.json().accepted, 3);
  assert.equal((await send({ collection: 'Bad Name', events: [{}] })).statusCode, 400);
  assert.equal((await send({ collection: 'x', events: [{ level: 'fatal' }] })).statusCode, 400);
  assert.equal((await send({ collection: 'x', events: [{ at: '2001-01-01' }] })).statusCode, 400);
  assert.equal((await send({ collection: 'x', events: Array(1001).fill({}) })).statusCode, 413);
  // Sending needs the service key (or an admin token with Project write).
  const anonSend = await s.app.inject({
    method: 'POST',
    url: '/admin/v1/logs/events',
    headers: { apikey: anon },
    payload: { collection: 'x', events: [{}] },
  });
  assert.equal(anonSend.statusCode, 403);

  await s.ctx.telemetry!.flush();
  const q = await s.app.inject({
    method: 'POST',
    url: '/admin/v1/logs/sql',
    headers: { apikey: service },
    payload: {
      sql: `select event, count(*)::int as n, sum((data->>'amount')::int)::int as amount
              from custom_logs where collection = 'checkout' group by 1 order by 1`,
      range: '1h',
    },
  });
  assert.equal(q.statusCode, 200, q.body);
  assert.deepEqual(q.json().rows, [
    { event: 'order.failed', n: 1, amount: null },
    { event: 'order.paid', n: 2, amount: 65 },
  ]);
  const t = await s.app.inject({ method: 'GET', url: '/admin/v1/logs/templates', headers: { apikey: service } });
  for (const v of ['pooler_logs', 'custom_logs', 'auth_audit']) assert.ok(t.json().views.includes(v), v);
  // Every log template runs.
  for (const tpl of t.json().templates as { id: string; sql: string }[]) {
    const r = await s.app.inject({
      method: 'POST',
      url: '/admin/v1/logs/sql',
      headers: { apikey: service },
      payload: { sql: tpl.sql, range: '1h' },
    });
    assert.equal(r.statusCode, 200, `${tpl.id}: ${r.body}`);
  }
});

test('lints: plain-text pooler clients, and a public bucket listed through a broad anon policy', async () => {
  const { analyze } = await import('../../src/schema/advisor.js');
  const cfg = s.ctx.cfg;
  const before = { ...cfg.pooler };
  Object.assign(cfg.pooler, { port: 6543, host: '0.0.0.0', requireTls: false, tlsCert: undefined, tlsKey: undefined });
  const setup = await sql(`insert into storage.buckets (id, public) values ('pics', true);
             create policy "anyone reads" on storage.objects for select to anon using (true);`);
  assert.equal(setup.error, undefined, JSON.stringify(setup.error));
  try {
    const found = await analyze(s.ctx.db, { cfg });
    const tls = found.find((f) => f.kind === 'ssl_not_enforced' && f.object === 'pooler');
    assert.match(tls?.title ?? '', /pooler listens on the network without TLS/);
    assert.ok(found.some((f) => f.kind === 'public_bucket_allows_listing' && f.object === 'pics'));
    cfg.pooler.requireTls = true;
    assert.ok(!(await analyze(s.ctx.db, { cfg })).some((f) => f.object === 'pooler'));
  } finally {
    Object.assign(cfg.pooler, before);
    await sql(`drop policy "anyone reads" on storage.objects`);
  }
});

test('health: error rates are re-checked every minute, and the report survives a database outage', async () => {
  // Three 5-minute windows of mostly failing Data API requests.
  await sql(`insert into bauta.request_stats (minute, service, route, method, status_class, count, buckets)
             select date_trunc('minute', now()) - make_interval(mins => m), 'api', '/rest/v1/x', 'GET', 5, 50, '{}'
               from generate_series(0, 14) m`);
  const live = await s.advisor.runLive();
  assert.ok(live);
  const open = await sql(
    `select kind from bauta.advisor_findings where kind = 'api_error_rate_high' and resolved_at is null`,
  );
  assert.equal(open.results[0].rows.length, 1);
  // Recovery resolves it on the next pass, without touching other findings.
  await sql(`delete from bauta.request_stats where route = '/rest/v1/x'`);
  await s.advisor.runLive();
  const after = await sql(
    `select resolved_at is not null from bauta.advisor_findings where kind = 'api_error_rate_high'`,
  );
  assert.deepEqual(after.results[0].rows, [[true]]);

  const { healthReport } = await import('../../src/observability/health.js');
  const dead = {
    query: async () => {
      throw new Error('connect ECONNREFUSED 127.0.0.1:5432');
    },
  };
  const r = await healthReport(dead as never, {
    findings: () => [],
    backups: () => ({ enabled: false }),
    diagnostics: async () => [],
  });
  const db = r.checks.find((c) => c.id === 'database');
  assert.equal(db?.status, 'fail');
  assert.match(db?.title ?? '', /not answering: connect ECONNREFUSED/);
});

test('the email provider can be switched off; other sign-in methods keep working', async () => {
  const u = await signUp('emailoff@example.com');
  const auth = s.ctx.cfg.auth;
  auth.emailEnabled = false;
  auth.anonymousEnabled = true;
  try {
    const tries = [
      ['/auth/v1/signup', { email: 'new.off@example.com', password: 'recheck passphrase 1' }],
      ['/auth/v1/token?grant_type=password', { email: 'emailoff@example.com', password: 'recheck passphrase 1' }],
      ['/auth/v1/otp', { email: 'emailoff@example.com' }],
      ['/auth/v1/recover', { email: 'emailoff@example.com' }],
      ['/auth/v1/resend', { type: 'signup', email: 'emailoff@example.com' }],
    ] as const;
    for (const [url, payload] of tries) {
      const r = await rest('POST', url, undefined, payload);
      assert.equal(r.statusCode, 422, `${url}: ${r.body}`);
      assert.equal(r.json().error_code ?? r.json().code, 'email_provider_disabled', r.body);
    }
    // Anonymous sign-in, and the sessions people already have, still work.
    assert.equal((await rest('POST', '/auth/v1/signup', undefined, {})).statusCode, 200);
    assert.equal((await rest('GET', '/auth/v1/user', u.token)).statusCode, 200);
  } finally {
    auth.emailEnabled = true;
    auth.anonymousEnabled = false;
  }
  assert.equal(
    (
      await rest('POST', '/auth/v1/token?grant_type=password', undefined, {
        email: 'emailoff@example.com',
        password: 'recheck passphrase 1',
      })
    ).statusCode,
    200,
  );
});

test('secure email change: links from both addresses, an expired half, and the setting off', async () => {
  const auth = s.ctx.cfg.auth;
  auth.emailConfirm = true;
  const mails = s.ctx.auth.mailer.outbox;
  const last = (to: string) => [...mails].reverse().find((m) => m.to === to)!;
  const link = (to: string) => new URL(/https?:\/\/\S+\/auth\/v1\/verify\?\S+/.exec(last(to).text)![0]);
  const { hashPassword } = await import('../../src/auth/password.js');
  const make = async (email: string) => {
    await s.ctx.db.query(`INSERT INTO auth.users (email, password_hash, email_confirmed_at) VALUES ($1, $2, now())`, [
      email,
      await hashPassword('recheck passphrase 1'),
    ]);
    const r = await rest('POST', '/auth/v1/token?grant_type=password', undefined, {
      email,
      password: 'recheck passphrase 1',
    });
    return r.json().access_token as string;
  };
  try {
    // Both links clicked (current address first): the change applies after the second.
    const t1 = await make('sec.one@example.com');
    assert.equal((await rest('PUT', '/auth/v1/user', t1, { email: 'sec.one.new@example.com' })).statusCode, 200);
    const fromOld = link('sec.one@example.com');
    const first = await s.app.inject({ method: 'GET', url: fromOld.pathname + fromOld.search });
    assert.equal(first.statusCode, 303);
    assert.match(first.headers.location as string, /#message=Confirmation\+accepted/);
    const fromNew = link('sec.one.new@example.com');
    const second = await s.app.inject({ method: 'GET', url: fromNew.pathname + fromNew.search });
    assert.match(second.headers.location as string, /#access_token=/);
    const now = await s.ctx.db.query(`SELECT email FROM auth.users WHERE email LIKE 'sec.one%'`);
    assert.deepEqual(now.rows, [{ email: 'sec.one.new@example.com' }]);

    // The other half expired: confirming one address is refused, nothing changes.
    const t2 = await make('sec.two@example.com');
    await rest('PUT', '/auth/v1/user', t2, { email: 'sec.two.new@example.com' });
    await s.ctx.db.query(
      `UPDATE auth.one_time_tokens SET expires_at = now() - interval '1 second' WHERE email = 'sec.two@example.com'`,
    );
    const code = /code: (\d{6})/.exec(last('sec.two.new@example.com').text)![1];
    const r = await rest('POST', '/auth/v1/verify', undefined, {
      type: 'email_change',
      email: 'sec.two.new@example.com',
      token: code,
    });
    assert.equal(r.statusCode, 403, r.body);
    assert.equal((await s.ctx.db.query(`SELECT 1 FROM auth.users WHERE email = 'sec.two@example.com'`)).rowCount, 1);

    // Secure email change off: the new address alone confirms it.
    auth.secureEmailChange = false;
    const t3 = await make('sec.three@example.com');
    const before = mails.length;
    await rest('PUT', '/auth/v1/user', t3, { email: 'sec.three.new@example.com' });
    assert.equal(mails.length, before + 1);
    const c3 = /code: (\d{6})/.exec(last('sec.three.new@example.com').text)![1];
    const ok = await rest('POST', '/auth/v1/verify', undefined, {
      type: 'email_change',
      email: 'sec.three.new@example.com',
      token: c3,
    });
    assert.equal(ok.json().user.email, 'sec.three.new@example.com');
  } finally {
    auth.emailConfirm = false;
    auth.secureEmailChange = true;
  }
});

test('test phone numbers: a fixed code signs in, no SMS is sent, and they stop at their end date', async () => {
  const sms = s.ctx.cfg.auth.sms;
  const saved = { provider: sms.provider, testOtp: sms.testOtp, until: sms.testOtpValidUntil };
  sms.provider = 'memory';
  sms.testOtp = { '+15550001111': '424242' };
  const outbox = s.ctx.auth.sms.outbox;
  const sent = outbox.length;
  try {
    for (let i = 0; i < 3; i++) {
      // No per-number interval for a test number: automated tests can sign in again and again.
      const otp = await rest('POST', '/auth/v1/otp', undefined, { phone: '+1 555 000 1111' });
      assert.equal(otp.statusCode, 200, otp.body);
      const v = await rest('POST', '/auth/v1/verify', undefined, {
        type: 'sms',
        phone: '+15550001111',
        token: '424242',
      });
      assert.equal(v.statusCode, 200, v.body);
      assert.equal(v.json().user.phone, '+15550001111');
    }
    assert.equal(outbox.length, sent, 'no SMS for a test number');
    const wrong = await rest('POST', '/auth/v1/otp', undefined, { phone: '+15550001111' });
    assert.equal(wrong.statusCode, 200);
    assert.equal(
      (await rest('POST', '/auth/v1/verify', undefined, { type: 'sms', phone: '+15550001111', token: '111111' }))
        .statusCode,
      403,
    );
    // After the end date the number is an ordinary one: a random code is texted.
    sms.testOtpValidUntil = Date.now() - 1000;
    await s.ctx.db.query(`DELETE FROM auth.one_time_tokens WHERE phone = '+15550001111'`);
    const real = await rest('POST', '/auth/v1/otp', undefined, { phone: '+15550001111' });
    assert.equal(real.statusCode, 200, real.body);
    assert.equal(outbox.length, sent + 1);
  } finally {
    Object.assign(sms, { provider: saved.provider, testOtp: saved.testOtp, testOtpValidUntil: saved.until });
  }
  const { loadConfig, ConfigError } = await import('../../src/config.js');
  assert.throws(
    () => loadConfig({ ...process.env, AUTH_SMS_TEST_OTP: '+15550001111=12' }),
    (e: unknown) => e instanceof ConfigError && /AUTH_SMS_TEST_OTP/.test(String((e as Error).message)),
  );
});

test('connection budget: the advisor warns when the pools can exceed max_connections', async () => {
  const { analyze } = await import('../../src/schema/advisor.js');
  const cfg = s.ctx.cfg;
  const before = cfg.dbPoolMax;
  try {
    assert.ok(!(await analyze(s.ctx.db, { cfg })).some((f) => f.kind === 'db_connection_budget'));
    cfg.dbPoolMax = 1000;
    const f = (await analyze(s.ctx.db, { cfg })).find((x) => x.kind === 'db_connection_budget');
    assert.equal(f?.level, 'warn');
    assert.match(f?.title ?? '', /may open 1003 database connections/);
  } finally {
    cfg.dbPoolMax = before;
  }
  // DB_POOL_MAX is a setting in Project settings → Database (applies after a restart).
  const r = await s.app.inject({ method: 'GET', url: '/admin/v1/settings', headers: { apikey: service } });
  assert.equal(r.statusCode, 200, r.body);
  assert.ok(JSON.stringify(r.json()).includes('"DB_POOL_MAX"'));
});

test('pause the project: apps get 503, Studio and the service key keep working', async () => {
  const cfg = s.ctx.cfg;
  try {
    const set = await s.app.inject({
      method: 'PATCH',
      url: '/admin/v1/settings',
      headers: { apikey: service },
      payload: { values: { MAINTENANCE_MODE: true } },
    });
    assert.equal(set.statusCode, 200, set.body);
    assert.equal(cfg.maintenance, true);
    for (const url of ['/rest/v1/', '/auth/v1/settings', '/storage/v1/bucket', '/functions/v1/hello']) {
      const r = await s.app.inject({ method: 'GET', url, headers: { apikey: anon } });
      assert.equal(r.statusCode, 503, url);
      assert.equal(r.json().error, 'project_paused');
    }
    // The service key, Studio's admin API and health checks still answer.
    assert.notEqual(
      (await s.app.inject({ method: 'GET', url: '/rest/v1/', headers: { apikey: service } })).statusCode,
      503,
    );
    const o = await s.app.inject({ method: 'GET', url: '/admin/v1/overview', headers: { apikey: service } });
    assert.equal(o.json().paused, true);
    assert.equal((await s.app.inject({ method: 'GET', url: '/health/live' })).statusCode, 200);
    assert.equal(
      (await s.app.inject({ method: 'GET', url: '/admin/v1/project', headers: { apikey: service } })).json().paused,
      true,
    );
  } finally {
    await s.app.inject({
      method: 'PATCH',
      url: '/admin/v1/settings',
      headers: { apikey: service },
      payload: { values: { MAINTENANCE_MODE: false } },
    });
  }
  assert.equal(
    (await s.app.inject({ method: 'GET', url: '/auth/v1/settings', headers: { apikey: anon } })).statusCode,
    200,
  );
});

test('Connect hands out a publishable key once there is one, and installs from the repository', async () => {
  // Without a publishable key (a fresh server has one: revoke it), Connect uses the legacy anon key.
  await s.ctx.db.query(`UPDATE bauta.api_keys SET revoked_at = now(), revoked_by = 'test' WHERE kind = 'publishable'`);
  const before = (await s.app.inject({ method: 'GET', url: '/admin/v1/connect', headers: { apikey: service } })).json();
  assert.equal(before.key_kind, 'legacy_anon');
  const k = await s.app.inject({
    method: 'POST',
    url: '/admin/v1/api-keys',
    headers: { apikey: service },
    payload: { kind: 'publishable', name: 'web' },
  });
  assert.equal(k.statusCode, 201, k.body);
  const after = (await s.app.inject({ method: 'GET', url: '/admin/v1/connect', headers: { apikey: service } })).json();
  assert.equal(after.key_kind, 'publishable');
  assert.equal(after.anon_key, k.json().value);
  // The key works against the API.
  assert.equal(
    (await s.app.inject({ method: 'GET', url: '/auth/v1/settings', headers: { apikey: after.anon_key } })).statusCode,
    200,
  );

  // @ts-expect-error Studio module (plain JS, no declarations)
  const { TARGETS } = await import('../../studio/app/pages/connect.js');
  for (const [id, t] of Object.entries(TARGETS) as [string, { install: string }][]) {
    assert.doesNotMatch(t.install, /npm install @bauta\/client|pip install bauta\b(?! @)|flutter pub add bauta/, id);
  }
  assert.match(TARGETS.flutter.code, /class SecureStore implements SessionStorage/);
  assert.doesNotMatch(TARGETS.refine.install, /@bauta\/client/);
});

test('owners signed in with two-factor authentication can reveal the legacy service_role key', async () => {
  const call = (method: string, url: string, key?: string, payload?: object) =>
    s.app.inject({
      method: method as 'GET',
      url,
      payload,
      headers: key ? { apikey: key } : {},
      remoteAddress: newIp(),
    });
  const PASSWORD = 'Recheck-Owner-Passphrase-42';
  const join = async (email: string, role: string) => {
    const inv = await call('POST', '/admin/v1/members', service, { email, role });
    assert.equal(inv.statusCode, 201, inv.body);
    const token = new URL(inv.json().invite_url).hash.split('token=')[1];
    assert.equal(
      (await call('POST', '/admin/v1/invites/accept', undefined, { token, name: 'x', password: PASSWORD })).statusCode,
      200,
    );
    return (await call('POST', '/admin/v1/session', undefined, { email, password: PASSWORD })).json()
      .access_token as string;
  };
  const reveal = (key: string, confirm = 'reveal') =>
    call('POST', '/admin/v1/api-keys/legacy/service-role', key, { confirm });

  assert.equal((await reveal(service, 'no')).statusCode, 400);
  const byService = await reveal(service);
  assert.equal(byService.statusCode, 200, byService.body);
  assert.equal(byService.json().service_role_key, service);

  const admin = await join('admin-reveal@example.com', 'admin');
  assert.equal((await reveal(admin)).statusCode, 403, 'admins cannot');
  const owner = await join('owner-reveal@example.com', 'owner');
  const noMfa = await reveal(owner);
  assert.equal(noMfa.statusCode, 403, 'owners without a second factor cannot');
  assert.equal(noMfa.json().error, 'owner_mfa_required');

  const enroll = (await call('POST', '/admin/v1/me/mfa', owner)).json();
  const secret = base32Decode(enroll.secret);
  assert.equal(
    (await call('POST', '/admin/v1/me/mfa/verify', owner, { code: totp(secret, currentStep()) })).statusCode,
    200,
  );
  const pending = (
    await call('POST', '/admin/v1/session', undefined, { email: 'owner-reveal@example.com', password: PASSWORD })
  ).json();
  const done = await call('POST', '/admin/v1/session/mfa', pending.access_token, {
    code: totp(secret, currentStep() + 1),
  });
  assert.equal(done.statusCode, 200, done.body);
  const ok = await reveal(pending.access_token);
  assert.equal(ok.statusCode, 200, ok.body);
  assert.equal(ok.json().service_role_key, service);
  const { rows } = await s.ctx.db.query(
    `SELECT count(*)::int AS n FROM bauta.audit_log WHERE action = 'api_key.reveal_service_role'`,
  );
  assert.equal(rows[0].n, 2, 'every reveal is audited');
  // Never with an access token.
  const tok = await call('POST', '/admin/v1/tokens', service, { name: 'reveal-test', full_access: true });
  assert.equal(tok.statusCode, 201, tok.body);
  assert.equal((await reveal(tok.json().token)).statusCode, 403);
});

test('support contact: validated, and returned for the Licence page', async () => {
  const bad = await s.app.inject({
    method: 'PATCH',
    url: '/admin/v1/settings',
    headers: { apikey: service },
    payload: { values: { SUPPORT_URL: 'javascript:alert(1)' } },
  });
  assert.equal(bad.statusCode, 422, bad.body);
  const ok = await s.app.inject({
    method: 'PATCH',
    url: '/admin/v1/settings',
    headers: { apikey: service },
    payload: { values: { SUPPORT_URL: 'mailto:ops@example.com' } },
  });
  assert.equal(ok.statusCode, 200, ok.body);
  const o = await s.app.inject({ method: 'GET', url: '/admin/v1/overview', headers: { apikey: service } });
  assert.equal(o.json().support_url, 'mailto:ops@example.com');
});

test('removing an enum value converts array columns and defaults too', async () => {
  // @ts-expect-error Studio module (plain JS, no declarations)
  const { removeEnumValueSql } = await import('../../studio/app/pages/enum-sql.js');
  const setup = await sql(`
    CREATE TYPE public.mood AS ENUM ('happy', 'meh', 'sad');
    CREATE TABLE public.diary (
      id serial PRIMARY KEY,
      today public.mood NOT NULL DEFAULT 'happy',
      week public.mood[] DEFAULT '{happy,sad}'
    );
    INSERT INTO public.diary (today, week) VALUES ('sad', '{sad,happy}'), (DEFAULT, DEFAULT);`);
  assert.ok(!setup.error, JSON.stringify(setup));
  const r = await sql(removeEnumValueSql({ schema: 'public', name: 'mood', values: ['happy', 'meh', 'sad'] }, 'meh'));
  assert.ok(!r.error, JSON.stringify(r));
  const after = await sql(`
    SELECT (SELECT array_agg(enumlabel::text ORDER BY enumsortorder) FROM pg_enum WHERE enumtypid = 'public.mood'::regtype) AS labels,
           (SELECT count(*) FROM pg_type WHERE typname = 'mood__old')::int AS old_types,
           pg_get_expr(d.adbin, d.adrelid) AS week_default,
           format_type(a.atttypid, a.atttypmod) AS week_type
      FROM pg_attribute a JOIN pg_attrdef d ON d.adrelid = a.attrelid AND d.adnum = a.attnum
     WHERE a.attrelid = 'public.diary'::regclass AND a.attname = 'week'`);
  const [labels, oldTypes, weekDefault, weekType] = after.results[0].rows[0];
  assert.deepEqual(labels, ['happy', 'sad']);
  assert.equal(oldTypes, 0);
  assert.equal(weekType, 'mood[]');
  assert.match(weekDefault, /mood\[\]/);
  assert.doesNotMatch(weekDefault, /__old/);
  const ins = await sql(`INSERT INTO public.diary DEFAULT VALUES RETURNING today::text, week::text`);
  assert.deepEqual(ins.results[0].rows[0], ['happy', '{happy,sad}']);
  // A value still in use refuses the change and leaves everything as it was.
  const refused = await sql(removeEnumValueSql({ schema: 'public', name: 'mood', values: ['happy', 'sad'] }, 'sad'));
  assert.ok(refused.error, 'rows still hold sad');
  const still = await sql(`SELECT count(*)::int AS n FROM pg_enum WHERE enumtypid = 'public.mood'::regtype`);
  assert.equal(still.results[0].rows[0][0], 2);
});
