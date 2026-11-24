import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import type { Server } from '../../src/server.js';
import { freshServer, newIp } from './helpers.js';

let s: Server;
let anon: string;
let service: string;

before(async () => {
  s = await freshServer('stopalava_test_api');
  anon = await s.ctx.jwt.anonKey;
  service = await s.ctx.jwt.serviceKey;
  await s.ctx.db.query(`
    CREATE TABLE public.todos (
      id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
      user_id uuid NOT NULL DEFAULT auth.uid(),
      title text NOT NULL,
      done boolean NOT NULL DEFAULT false,
      tags text[] NOT NULL DEFAULT '{}',
      meta jsonb NOT NULL DEFAULT '{}'
    );
    ALTER TABLE public.todos ENABLE ROW LEVEL SECURITY;
    CREATE POLICY own_todos ON public.todos FOR ALL TO authenticated
      USING (user_id = auth.uid()) WITH CHECK (user_id = auth.uid());
    GRANT SELECT, INSERT, UPDATE, DELETE ON public.todos TO authenticated;

    CREATE TABLE public.leaky (id int PRIMARY KEY, secret text);
    GRANT SELECT, INSERT ON public.leaky TO anon;

    CREATE FUNCTION public.add(a int, b int) RETURNS int LANGUAGE sql AS 'SELECT a + b';
    CREATE FUNCTION public.my_todo_count() RETURNS bigint LANGUAGE sql STABLE AS 'SELECT count(*) FROM public.todos';
  `);
  await s.ctx.schema.load();
});

after(async () => {
  await s.close();
});

async function signup(email: string, password = 'correct horse battery staple', ip = newIp()) {
  const r = await s.app.inject({
    method: 'POST',
    url: '/auth/v1/signup',
    remoteAddress: ip,
    headers: { apikey: anon },
    payload: { email, password },
  });
  assert.equal(r.statusCode, 200, r.body);
  return r.json() as { access_token: string; refresh_token: string; user: { id: string } };
}

test('health', async () => {
  const r = await s.app.inject({ url: '/health' });
  assert.equal(r.statusCode, 200);
  const h = JSON.parse(r.body);
  assert.equal(h.release, h.version, 'the release tag defaults to the version');
});

test('requests without an API key are rejected', async () => {
  const r = await s.app.inject({ url: '/rest/v1/todos', remoteAddress: newIp() });
  assert.equal(r.statusCode, 401);
});

test('forged token is rejected', async () => {
  const r = await s.app.inject({
    url: '/rest/v1/todos',
    remoteAddress: newIp(),
    headers: { apikey: anon.slice(0, -4) + 'AAAA' },
  });
  assert.equal(r.statusCode, 401);
});

test('auth: signup, weak password, duplicate, login, refresh rotation and reuse detection', async () => {
  const ip = newIp();
  const weak = await s.app.inject({
    method: 'POST',
    url: '/auth/v1/signup',
    remoteAddress: ip,
    headers: { apikey: anon },
    payload: { email: 'w@example.com', password: 'password' },
  });
  assert.equal(weak.statusCode, 422);

  const a = await signup('alice@example.com', undefined, ip);
  const dup = await s.app.inject({
    method: 'POST',
    url: '/auth/v1/signup',
    remoteAddress: ip,
    headers: { apikey: anon },
    payload: { email: 'ALICE@example.com', password: 'another long password' },
  });
  assert.equal(dup.statusCode, 422);

  const bad = await s.app.inject({
    method: 'POST',
    url: '/auth/v1/token?grant_type=password',
    remoteAddress: ip,
    headers: { apikey: anon },
    payload: { email: 'alice@example.com', password: 'nope nope nope' },
  });
  assert.equal(bad.statusCode, 400);

  const ok = await s.app.inject({
    method: 'POST',
    url: '/auth/v1/token?grant_type=password',
    remoteAddress: ip,
    headers: { apikey: anon },
    payload: { email: 'alice@example.com', password: 'correct horse battery staple' },
  });
  assert.equal(ok.statusCode, 200);

  const me = await s.app.inject({
    url: '/auth/v1/user',
    remoteAddress: ip,
    headers: { apikey: anon, authorization: `Bearer ${a.access_token}` },
  });
  assert.equal(me.json().email, 'alice@example.com');
  assert.equal(me.json().password_hash, undefined);

  const r1 = await s.app.inject({
    method: 'POST',
    url: '/auth/v1/token?grant_type=refresh_token',
    remoteAddress: ip,
    headers: { apikey: anon },
    payload: { refresh_token: a.refresh_token },
  });
  assert.equal(r1.statusCode, 200);
  const next = r1.json().refresh_token;

  // Replaying the old token revokes the whole family — including the new token.
  const replay = await s.app.inject({
    method: 'POST',
    url: '/auth/v1/token?grant_type=refresh_token',
    remoteAddress: newIp(),
    headers: { apikey: anon },
    payload: { refresh_token: a.refresh_token },
  });
  assert.equal(replay.statusCode, 401);
  assert.equal(replay.json().error, 'refresh_token_reused');
  const afterRevoke = await s.app.inject({
    method: 'POST',
    url: '/auth/v1/token?grant_type=refresh_token',
    remoteAddress: ip,
    headers: { apikey: anon },
    payload: { refresh_token: next },
  });
  assert.equal(afterRevoke.statusCode, 401);
});

test('rest: CRUD with filters, ordering and RLS isolation between users', async () => {
  const ip = newIp();
  const bob = await signup('bob@example.com', undefined, ip);
  const carol = await signup('carol@example.com', undefined, ip);
  const asBob = { apikey: anon, authorization: `Bearer ${bob.access_token}` };
  const asCarol = { apikey: anon, authorization: `Bearer ${carol.access_token}` };

  const ins = await s.app.inject({
    method: 'POST',
    url: '/rest/v1/todos?select=id,title,tags',
    remoteAddress: ip,
    headers: { ...asBob, prefer: 'return=representation' },
    payload: [
      { title: 'buy milk', tags: ['home'] },
      { title: 'write code', meta: { prio: 1 } },
      { title: 'ship it', done: true },
    ],
  });
  assert.equal(ins.statusCode, 201, ins.body);
  assert.equal(ins.json().length, 3);
  assert.deepEqual(ins.json()[0].tags, ['home']);

  // Bob cannot plant a row owned by Carol (WITH CHECK).
  const plant = await s.app.inject({
    method: 'POST',
    url: '/rest/v1/todos',
    remoteAddress: ip,
    headers: asBob,
    payload: { title: 'x', user_id: carol.user.id },
  });
  assert.equal(plant.statusCode, 403);

  const list = await s.app.inject({
    url: '/rest/v1/todos?done=eq.false&order=title.desc&select=title',
    remoteAddress: ip,
    headers: { ...asBob, prefer: 'count=exact' },
  });
  assert.deepEqual(list.json(), [{ title: 'write code' }, { title: 'buy milk' }]);
  assert.equal(list.headers['content-range'], '0-1/2');

  const orq = await s.app.inject({
    url: '/rest/v1/todos?or=(title.ilike.*milk*,done.is.true)&select=title&order=id',
    remoteAddress: ip,
    headers: asBob,
  });
  assert.deepEqual(
    orq.json().map((r: { title: string }) => r.title),
    ['buy milk', 'ship it'],
  );

  const inq = await s.app.inject({
    url: '/rest/v1/todos?title=in.(buy milk,"ship it")&select=title&order=id',
    remoteAddress: ip,
    headers: asBob,
  });
  assert.equal(inq.json().length, 2);

  // Carol sees nothing of Bob's.
  const carolList = await s.app.inject({ url: '/rest/v1/todos', remoteAddress: ip, headers: asCarol });
  assert.deepEqual(carolList.json(), []);
  const carolDel = await s.app.inject({
    method: 'DELETE',
    url: '/rest/v1/todos?title=eq.buy milk',
    remoteAddress: ip,
    headers: { ...asCarol, prefer: 'return=representation' },
  });
  assert.deepEqual(carolDel.json(), []);

  // Anonymous users have no grant at all.
  const anonList = await s.app.inject({ url: '/rest/v1/todos', remoteAddress: ip, headers: { apikey: anon } });
  assert.equal(anonList.statusCode, 403);

  const upd = await s.app.inject({
    method: 'PATCH',
    url: '/rest/v1/todos?title=eq.buy milk',
    remoteAddress: ip,
    headers: { ...asBob, prefer: 'return=representation' },
    payload: { done: true },
  });
  assert.equal(upd.json()[0].done, true);

  const noFilter = await s.app.inject({ method: 'DELETE', url: '/rest/v1/todos', remoteAddress: ip, headers: asBob });
  assert.equal(noFilter.statusCode, 400);

  const single = await s.app.inject({
    url: '/rest/v1/todos?title=eq.ship it',
    remoteAddress: ip,
    headers: { ...asBob, accept: 'application/vnd.pgrst.object+json' },
  });
  assert.equal(single.json().title, 'ship it');

  // Service role bypasses RLS.
  const all = await s.app.inject({ url: '/rest/v1/todos', remoteAddress: ip, headers: { apikey: service } });
  assert.equal(all.json().length, 3);

  const rpc = await s.app.inject({
    method: 'POST',
    url: '/rest/v1/rpc/add',
    remoteAddress: ip,
    headers: { apikey: anon },
    payload: { a: 2, b: 40 },
  });
  assert.equal(rpc.json(), 42);
  const cnt = await s.app.inject({
    method: 'POST',
    url: '/rest/v1/rpc/my_todo_count',
    remoteAddress: ip,
    headers: asCarol,
    payload: {},
  });
  assert.equal(cnt.json(), 0, 'bigint as a JSON number, as PostgREST');
});

test('rest: upsert on the primary key (regression: primary keys were loaded as a string)', async () => {
  assert.deepEqual(s.ctx.schema.tables.get('todos')?.primaryKey, ['id']);
  const ip = newIp();
  const h = { apikey: service, prefer: 'resolution=merge-duplicates,return=representation' };
  const first = await s.app.inject({
    method: 'POST',
    url: '/rest/v1/leaky?select=secret',
    remoteAddress: ip,
    headers: h,
    payload: { id: 7, secret: 'v1' },
  });
  assert.equal(first.statusCode, 201, first.body);
  const again = await s.app.inject({
    method: 'POST',
    url: '/rest/v1/leaky?select=secret',
    remoteAddress: ip,
    headers: h,
    payload: { id: 7, secret: 'v2' },
  });
  assert.deepEqual(again.json(), [{ secret: 'v2' }]);
});

test('rest: date columns come back as the calendar date stored, not a timestamp', async () => {
  await s.ctx.db.query(`CREATE TABLE public.due_dates (id int PRIMARY KEY, due date, dues date[])`);
  await s.ctx.db.query(`INSERT INTO public.due_dates VALUES (1, '2026-11-27', ARRAY['2026-01-31'::date, NULL])`);
  await s.ctx.schema.load();
  const r = await s.app.inject({
    method: 'GET',
    url: '/rest/v1/due_dates',
    remoteAddress: newIp(),
    headers: { apikey: service },
  });
  assert.deepEqual(r.json(), [{ id: 1, due: '2026-11-27', dues: ['2026-01-31', null] }]);
});

test('rest: unknown identifiers are rejected rather than interpolated', async () => {
  const ip = newIp();
  const r1 = await s.app.inject({
    url: '/rest/v1/todos?select=id,(select 1)',
    remoteAddress: ip,
    headers: { apikey: service },
  });
  assert.equal(r1.statusCode, 400);
  const r2 = await s.app.inject({
    url: '/rest/v1/todos?nosuchcol=eq.1',
    remoteAddress: ip,
    headers: { apikey: service },
  });
  assert.equal(r2.statusCode, 400);
  const r3 = await s.app.inject({ url: '/rest/v1/pg_authid', remoteAddress: ip, headers: { apikey: service } });
  assert.equal(r3.statusCode, 404);
});

test('storage: private upload, owner isolation, public bucket, signed URL, traversal rejected', async () => {
  const ip = newIp();
  const dave = await signup('dave@example.com', undefined, ip);
  const erin = await signup('erin@example.com', undefined, ip);
  const asDave = { apikey: anon, authorization: `Bearer ${dave.access_token}` };
  const asErin = { apikey: anon, authorization: `Bearer ${erin.access_token}` };

  const mk = await s.app.inject({
    method: 'POST',
    url: '/storage/v1/bucket',
    remoteAddress: ip,
    headers: { apikey: service },
    payload: { id: 'docs' },
  });
  assert.equal(mk.statusCode, 200, mk.body);
  await s.app.inject({
    method: 'POST',
    url: '/storage/v1/bucket',
    remoteAddress: ip,
    headers: { apikey: service },
    payload: { id: 'pub', public: true },
  });

  const up = await s.app.inject({
    method: 'POST',
    url: '/storage/v1/object/docs/dave/notes.txt',
    remoteAddress: ip,
    headers: { ...asDave, 'content-type': 'text/plain' },
    payload: 'hello dave',
  });
  assert.equal(up.statusCode, 200, up.body);

  const get = await s.app.inject({ url: '/storage/v1/object/docs/dave/notes.txt', remoteAddress: ip, headers: asDave });
  assert.equal(get.body, 'hello dave');
  assert.equal(get.headers['x-content-type-options'], 'nosniff');

  const erinGet = await s.app.inject({
    url: '/storage/v1/object/docs/dave/notes.txt',
    remoteAddress: ip,
    headers: asErin,
  });
  assert.equal(erinGet.statusCode, 404);
  const erinOverwrite = await s.app.inject({
    method: 'PUT',
    url: '/storage/v1/object/docs/dave/notes.txt',
    remoteAddress: ip,
    headers: { ...asErin, 'content-type': 'text/plain' },
    payload: 'pwned',
  });
  assert.equal(erinOverwrite.statusCode, 403);

  const html = await s.app.inject({
    method: 'POST',
    url: '/storage/v1/object/pub/x.html',
    remoteAddress: ip,
    headers: { ...asDave, 'content-type': 'text/html' },
    payload: '<b>hi</b>',
  });
  assert.equal(html.statusCode, 200);
  const pub = await s.app.inject({ url: '/storage/v1/object/public/pub/x.html', remoteAddress: ip });
  assert.equal(pub.statusCode, 200);
  assert.match(String(pub.headers['content-disposition']), /^attachment/); // HTML is never rendered inline

  const sign = await s.app.inject({
    method: 'POST',
    url: '/storage/v1/object/sign/docs/dave/notes.txt',
    remoteAddress: ip,
    headers: asDave,
    payload: { expiresIn: 60 },
  });
  const signed = await s.app.inject({ url: sign.json().signedURL, remoteAddress: ip });
  assert.equal(signed.body, 'hello dave');
  const tampered = await s.app.inject({
    url: sign.json().signedURL.replace('notes.txt', 'other.txt'),
    remoteAddress: ip,
  });
  assert.equal(tampered.statusCode, 403);

  const trav = await s.app.inject({
    method: 'POST',
    url: '/storage/v1/object/docs/a/..%2f..%2fetc',
    remoteAddress: newIp(),
    headers: { ...asDave, 'content-type': 'text/plain' },
    payload: 'x',
  });
  assert.ok([400, 403].includes(trav.statusCode), `traversal got ${trav.statusCode}`);

  const list = await s.app.inject({
    method: 'POST',
    url: '/storage/v1/object/list/docs',
    remoteAddress: ip,
    headers: asDave,
    payload: { prefix: 'dave/' },
  });
  assert.equal(list.json().length, 1);

  const del = await s.app.inject({
    method: 'DELETE',
    url: '/storage/v1/object/docs/dave/notes.txt',
    remoteAddress: ip,
    headers: asDave,
  });
  assert.equal(del.statusCode, 204);
});

test('sentinel: WAF blocks attacks, logs them, and auto-blocks repeat offenders', async () => {
  const ip = newIp();
  const sqli = await s.app.inject({
    url: `/rest/v1/todos?title=eq.${encodeURIComponent("x' UNION SELECT password_hash FROM auth.users--")}`,
    remoteAddress: ip,
    headers: { apikey: anon },
  });
  assert.equal(sqli.statusCode, 403);

  // Encoding / comment evasion tricks are normalized before matching.
  const evasive = await s.app.inject({
    url: '/rest/v1/todos?title=eq.%2527%2520UN/**/ION%2520SE/**/LECT%25201',
    remoteAddress: newIp(),
    headers: { apikey: anon },
  });
  assert.equal(evasive.statusCode, 403);

  const xss = await s.app.inject({
    method: 'POST',
    url: '/rest/v1/todos',
    remoteAddress: newIp(),
    headers: { apikey: anon },
    payload: { title: '<img src=x onerror=alert(1)>' },
  });
  assert.equal(xss.statusCode, 403);

  const scanner = await s.app.inject({
    url: '/health',
    remoteAddress: newIp(),
    headers: { 'user-agent': 'sqlmap/1.8' },
  });
  assert.equal(scanner.statusCode, 403);

  // Benign content with "suspicious" words passes.
  const benign = await s.app.inject({
    url: '/rest/v1/todos?title=eq.select a union rep&select=id',
    remoteAddress: newIp(),
    headers: { apikey: service },
  });
  assert.equal(benign.statusCode, 200, benign.body);

  // Same IP keeps attacking -> reputation threshold -> IP blocked even for clean requests.
  for (let i = 0; i < 3; i++) {
    await s.app.inject({
      url: '/rest/v1/todos?x=' + encodeURIComponent('1; DROP TABLE todos; SELECT pg_sleep(5)'),
      remoteAddress: ip,
      headers: { apikey: anon },
    });
  }
  const clean = await s.app.inject({ url: '/health', remoteAddress: ip });
  assert.equal(clean.statusCode, 403);
  assert.equal(clean.json().error, 'blocked');
  // Preflight requests are no way around a block (they were answered before Sentinel ran).
  for (const url of ['/rest/v1/todos', '/storage/v1/object/docs/x.txt']) {
    const pre = await s.app.inject({
      method: 'OPTIONS',
      url,
      remoteAddress: ip,
      headers: { origin: 'https://app.example.com', 'access-control-request-method': 'GET' },
    });
    assert.equal(pre.statusCode, 403, url);
  }

  const blocks = await s.app.inject({
    url: '/sentinel/v1/blocks',
    remoteAddress: newIp(),
    headers: { apikey: service },
  });
  assert.ok(blocks.json().some((b: { ip: string }) => b.ip === ip));

  const events = await s.app.inject({
    url: `/sentinel/v1/events?ip=${ip}`,
    remoteAddress: newIp(),
    headers: { apikey: service },
  });
  assert.ok(events.json().some((e: { rule_id: string }) => e.rule_id === 'sqli-union'));

  const unblock = await s.app.inject({
    method: 'DELETE',
    url: `/sentinel/v1/blocks/${ip}`,
    remoteAddress: newIp(),
    headers: { apikey: service },
  });
  assert.equal(unblock.statusCode, 204);
  assert.equal((await s.app.inject({ url: '/health', remoteAddress: ip })).statusCode, 200);
});

test('sentinel: brute-force protection locks the account then the attacking IP', async () => {
  const ip = newIp();
  await signup('frank@example.com', 'a very good passphrase', newIp());
  let last;
  for (let i = 0; i < 11; i++) {
    last = await s.app.inject({
      method: 'POST',
      url: '/auth/v1/token?grant_type=password',
      remoteAddress: ip,
      headers: { apikey: anon },
      payload: { email: 'frank@example.com', password: `guess-${i}-xxxx` },
    });
  }
  assert.equal(last!.statusCode, 429);
  // Even the right password is refused during lockout.
  const right = await s.app.inject({
    method: 'POST',
    url: '/auth/v1/token?grant_type=password',
    remoteAddress: ip,
    headers: { apikey: anon },
    payload: { email: 'frank@example.com', password: 'a very good passphrase' },
  });
  assert.equal(right.statusCode, 429);
});

test('sentinel: path scanning is detected behaviourally', async () => {
  const ip = newIp();
  for (let i = 0; i < 26; i++) await s.app.inject({ url: `/random-${i}-path`, remoteAddress: ip });
  const r = await s.app.inject({ url: '/health', remoteAddress: ip });
  assert.equal(r.statusCode, 403);
});

test('sentinel: rate limiting', async () => {
  const ip = newIp();
  const limit = s.ctx.cfg.sentinel.rateLimitPerMin;
  let status = 0;
  for (let i = 0; i <= limit; i++) status = (await s.app.inject({ url: '/health', remoteAddress: ip })).statusCode;
  assert.equal(status, 429);
  // Preflights count too, and a refused one still carries CORS headers so the browser can read it.
  const pre = await s.app.inject({
    method: 'OPTIONS',
    url: '/rest/v1/todos',
    remoteAddress: ip,
    headers: { origin: 'https://app.example.com', 'access-control-request-method': 'GET' },
  });
  assert.equal(pre.statusCode, 429);
  assert.ok(pre.headers['x-request-id']);
});

test('sentinel: security events never store credentials from the URL', async () => {
  const ip = newIp();
  const limit = s.ctx.cfg.sentinel.rateLimitPerMin;
  for (let i = 0; i <= limit; i++)
    await s.app.inject({ url: '/storage/v1/object/sign/docs/x.png?token=SIGNED.JWT.SECRET', remoteAddress: ip });
  await s.ctx.sentinel.flush();
  const rows = (await s.ctx.db.query(`SELECT path FROM sentinel.events WHERE ip = $1`, [ip])).rows;
  assert.ok(rows.length > 0, 'the rate limit was recorded');
  for (const r of rows) assert.ok(!String(r.path).includes('SIGNED.JWT.SECRET'), r.path);
});

test('sentinel: the stricter /auth limit applies however the path is encoded', async () => {
  const ip = newIp();
  const limit = Math.max(10, Math.floor(s.ctx.cfg.sentinel.rateLimitPerMin / 10));
  const statuses: number[] = [];
  for (let i = 0; i <= limit; i++) {
    const r = await s.app.inject({
      url: i % 2 ? '/%61uth/v1/settings' : '/auth/v1/settings',
      remoteAddress: ip,
      headers: { apikey: anon },
    });
    statuses.push(r.statusCode);
  }
  assert.equal(statuses.at(-1), 429, statuses.join(','));
});

test('sentinel: custom rules, unsafe rules rejected, dry-run test endpoint', async () => {
  const ip = newIp();
  const h = { apikey: service };
  const bad = await s.app.inject({
    method: 'POST',
    url: '/sentinel/v1/rules',
    remoteAddress: ip,
    headers: h,
    payload: { id: 'redos', category: 'custom', severity: 5, targets: ['body'], pattern: '(a+)+$' },
  });
  assert.equal(bad.statusCode, 400);
  const good = await s.app.inject({
    method: 'POST',
    url: '/sentinel/v1/rules',
    remoteAddress: ip,
    headers: h,
    payload: {
      id: 'no-evil-corp',
      category: 'custom',
      severity: 5,
      targets: ['ua'],
      pattern: 'evilcorp-bot',
      description: 'test',
    },
  });
  assert.equal(good.statusCode, 200, good.body);
  const hit = await s.app.inject({
    url: '/health',
    remoteAddress: newIp(),
    headers: { 'user-agent': 'EvilCorp-Bot/2.0' },
  });
  assert.equal(hit.statusCode, 403);
  const dry = await s.app.inject({
    method: 'POST',
    url: '/sentinel/v1/test',
    remoteAddress: ip,
    headers: h,
    payload: { query: '${jndi:ldap://x/a}' },
  });
  assert.ok(dry.json().matches.some((m: { ruleId: string }) => m.ruleId === 'jndi-injection'));
  assert.equal(
    (await s.app.inject({ method: 'DELETE', url: '/sentinel/v1/rules/no-evil-corp', remoteAddress: ip, headers: h }))
      .statusCode,
    204,
  );
});

test('sentinel: posture audit finds misconfigurations and report recommends fixes', async () => {
  const ip = newIp();
  const audit = await s.app.inject({ url: '/sentinel/v1/audit', remoteAddress: ip, headers: { apikey: service } });
  const findings = audit.json().findings as { id: string; level: string }[];
  const leaky = findings.find((f) => f.id === 'rls-disabled:leaky');
  assert.equal(leaky?.level, 'critical'); // anon can write and there's no RLS
  assert.ok(!findings.some((f) => f.id === 'rls-disabled:todos'));
  assert.ok(findings.some((f) => f.id === 'db-superuser'));

  await s.ctx.sentinel.flush();
  const report = await s.app.inject({ url: '/sentinel/v1/report', remoteAddress: ip, headers: { apikey: service } });
  const body = report.json();
  assert.ok(body.totals.events > 0);
  assert.ok(body.recommendations.length > 0);
  assert.ok(body.new_techniques.includes('sql_injection'));

  const forbidden = await s.app.inject({
    url: '/sentinel/v1/report',
    remoteAddress: newIp(),
    headers: { apikey: anon },
  });
  assert.equal(forbidden.statusCode, 403);
});

test('rpc: GET runs read-only (as PostgREST): a function that writes needs POST', async () => {
  await s.ctx.db.query(`
    CREATE TABLE public.rpc_log (id serial PRIMARY KEY, note text);
    CREATE FUNCTION public.log_note(note text) RETURNS int LANGUAGE sql AS
      $$ INSERT INTO public.rpc_log (note) VALUES (note) RETURNING id $$;
    GRANT ALL ON public.rpc_log TO service_role;
    GRANT USAGE ON SEQUENCE public.rpc_log_id_seq TO service_role;
  `);
  await s.ctx.schema.load();
  const viaGet = await s.app.inject({
    url: '/rest/v1/rpc/log_note?note=from-get',
    remoteAddress: newIp(),
    headers: { apikey: service },
  });
  assert.equal(viaGet.statusCode, 405, viaGet.body);
  assert.equal((await s.ctx.db.query(`SELECT count(*)::int AS n FROM public.rpc_log`)).rows[0].n, 0);
  const viaPost = await s.app.inject({
    method: 'POST',
    url: '/rest/v1/rpc/log_note',
    remoteAddress: newIp(),
    headers: { apikey: service },
    payload: { note: 'from-post' },
  });
  assert.equal(viaPost.statusCode, 200, viaPost.body);
  // Reading functions still work with GET.
  const add = await s.app.inject({
    url: '/rest/v1/rpc/add?a=1&b=2',
    remoteAddress: newIp(),
    headers: { apikey: service },
  });
  assert.equal(add.json(), 3);
});
