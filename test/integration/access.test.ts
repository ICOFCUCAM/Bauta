import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import type { Server } from '../../src/server.js';
import { PERMISSIONS, policyFor } from '../../src/admin/access.js';
import { freshServer, newIp } from './helpers.js';

/** Scoped, expiring admin access tokens and the route policy (design 02, stage A). */
let s: Server;
let service: string;
let base: string;

before(async () => {
  s = await freshServer('stopalava_test_access', { FUNCTIONS_DIR: '/tmp/stopalava-test-functions-access' });
  service = await s.ctx.jwt.serviceKey;
  await s.ctx.db.query(`
    CREATE TABLE public.invoices (id serial PRIMARY KEY, customer text NOT NULL, total numeric NOT NULL);
    ALTER TABLE public.invoices ENABLE ROW LEVEL SECURITY; -- no policies: only service-level access sees rows
    INSERT INTO public.invoices (customer, total) VALUES ('acme', 100), ('globex', 250);
  `);
  await s.ctx.schema.load();
  await s.app.listen({ port: 0, host: '127.0.0.1' });
  base = `http://127.0.0.1:${(s.app.server.address() as { port: number }).port}`;
});

after(async () => {
  await s?.close();
});

const call = (method: string, url: string, key: string, payload?: object) =>
  s.app.inject({
    method: method as 'GET',
    url,
    payload,
    headers: { apikey: key },
    remoteAddress: newIp(),
  });

async function token(scopes: string[] | { role: string }, name = `t-${Math.random().toString(36).slice(2, 8)}`) {
  const body = Array.isArray(scopes) ? { name, scopes } : { name, ...scopes };
  const r = await call('POST', '/admin/v1/tokens', service, body);
  assert.equal(r.statusCode, 201, r.body);
  return JSON.parse(r.body) as { id: string; token: string; prefix: string; scopes: string[]; expires_at: string };
}

test('every route has an explicit decision for access tokens', () => {
  const undecided = s.routes
    .map((r) => r.split(' '))
    .filter(([m, url]) => m !== 'OPTIONS' && policyFor(m, url, {}) === undefined)
    .map((r) => r.join(' '));
  assert.deepEqual(undecided, [], 'add these routes to policyFor in src/admin/access.ts');
});

test('a token is shown once, stored hashed, and lists its permissions', async () => {
  const t = await token(['data:read']);
  assert.match(t.token, /^stp_pat_[A-Za-z0-9_-]{43}$/);
  assert.equal(t.prefix, t.token.slice(0, 12));
  const days = (Date.parse(t.expires_at) - Date.now()) / 86_400_000;
  assert.ok(days > 89 && days <= 90, 'expires in 90 days by default');
  const list = await call('GET', '/admin/v1/tokens', service);
  assert.ok(!list.body.includes(t.token), 'the token itself is never returned again');
  const stored = await s.ctx.db.query(`SELECT token_hash FROM stopalava.access_tokens WHERE id = $1`, [t.id]);
  assert.notEqual(stored.rows[0].token_hash, t.token);
  const me = JSON.parse((await call('GET', '/admin/v1/me', t.token)).body);
  assert.deepEqual(me.permissions, ['data:read']);
  assert.equal(me.kind, 'token');
});

test('permissions are enforced per route: reads, writes, other areas and user-only endpoints', async () => {
  const t = await token(['data:read', 'project:read']);
  const rows = await call('GET', '/rest/v1/invoices?select=customer&order=id', t.token);
  assert.equal(rows.statusCode, 200, rows.body);
  assert.deepEqual(
    JSON.parse(rows.body),
    [{ customer: 'acme' }, { customer: 'globex' }],
    'acts with service-level access',
  );
  const write = await call('PATCH', '/rest/v1/invoices?id=eq.1', t.token, { total: 1 });
  assert.equal(write.statusCode, 403);
  assert.equal(JSON.parse(write.body).error, 'insufficient_permission');
  assert.match(JSON.parse(write.body).message, /data:write/);
  for (const [m, url] of [
    ['GET', '/auth/v1/admin/users'],
    ['GET', '/storage/v1/bucket'],
    ['GET', '/sentinel/v1/report'],
    ['GET', '/admin/v1/backups'],
    ['GET', '/admin/v1/tokens'],
    ['GET', '/metrics'],
  ]) {
    assert.equal((await call(m, url, t.token)).statusCode, 403, `${m} ${url}`);
  }
  const userOnly = await call('GET', '/auth/v1/user', t.token);
  assert.equal(userOnly.statusCode, 403);
  assert.equal(JSON.parse(userOnly.body).error, 'token_not_allowed');
  assert.equal((await call('GET', '/admin/v1/overview', t.token)).statusCode, 200);
});

test('SQL: read-only needs sql:read, anything else sql:write; admin SQL is not blocked by the WAF', async () => {
  const ro = await token(['sql:read']);
  const ok = await call('POST', '/admin/v1/sql', ro.token, {
    query: 'SELECT count(*) FROM public.invoices',
    read_only: true,
  });
  assert.equal(ok.statusCode, 200, ok.body);
  assert.equal((await call('POST', '/admin/v1/sql', ro.token, { query: 'SELECT 1' })).statusCode, 403);
  const rw = await token(['sql:write']);
  const ddl = await call('POST', '/admin/v1/sql', rw.token, {
    query: "CREATE TABLE public.tmp_x (id int); DROP TABLE public.tmp_x; SELECT 'x' UNION SELECT 'y'",
  });
  assert.equal(ddl.statusCode, 200, ddl.body);
});

test('no escalation: a token can only create tokens with permissions it has', async () => {
  const mgr = await token(['access:manage', 'data:read']);
  const up = await call('POST', '/admin/v1/tokens', mgr.token, { name: 'sneaky', scopes: ['data:write'] });
  assert.equal(up.statusCode, 403);
  assert.equal(JSON.parse(up.body).error, 'scope_escalation');
  const ok = await call('POST', '/admin/v1/tokens', mgr.token, { name: 'narrower', scopes: ['data:read'] });
  assert.equal(ok.statusCode, 201, ok.body);
  assert.match(JSON.parse(ok.body).created_by, /^token:/);
});

test('validation: names, scopes, roles and expiry', async () => {
  for (const [body, code] of [
    [{ name: '', scopes: ['data:read'] }, 400],
    [{ name: 'x', scopes: [] }, 400],
    [{ name: 'x', scopes: ['data:everything'] }, 400],
    [{ name: 'x', role: 'god' }, 400],
    [{ name: 'x', scopes: ['data:read'], expires_in_days: 0 }, 400],
    [{ name: 'x', scopes: ['data:read'], expires_in_days: 366 }, 400],
  ] as const) {
    assert.equal((await call('POST', '/admin/v1/tokens', service, body)).statusCode, code, JSON.stringify(body));
  }
  const dev = await token({ role: 'developer' });
  assert.ok(dev.scopes.includes('sql:write') && !dev.scopes.includes('access:manage'));
  const ro = await token({ role: 'read_only' });
  assert.ok(ro.scopes.every((p) => p.endsWith(':read')));
  assert.ok(PERMISSIONS.length >= 20);
});

test('revoked, expired and unknown tokens get 401, and Sentinel records their use', async () => {
  const t = await token(['project:read']);
  assert.equal((await call('GET', '/admin/v1/overview', t.token)).statusCode, 200);
  const rv = await call('DELETE', `/admin/v1/tokens/${t.id}`, service);
  assert.equal(rv.statusCode, 200, rv.body);
  assert.ok(JSON.parse(rv.body).revoked_at);
  const after = await call('GET', '/admin/v1/overview', t.token);
  assert.equal(after.statusCode, 401, 'revocation takes effect at once on this server');
  assert.equal(JSON.parse(after.body).error, 'invalid_token');

  const e = await token(['project:read']);
  await s.ctx.db.query(
    `UPDATE stopalava.access_tokens SET created_at = now() - interval '2 days', expires_at = now() - interval '1 day' WHERE id = $1`,
    [e.id],
  );
  assert.equal((await call('GET', '/admin/v1/overview', e.token)).statusCode, 401);
  assert.equal((await call('GET', '/admin/v1/overview', `stp_pat_${'A'.repeat(43)}`)).statusCode, 401);
  await s.ctx.sentinel.flush();
  const ev = await s.ctx.db.query(
    `SELECT detail->>'reason' AS reason FROM sentinel.events WHERE kind = 'admin_token_rejected' ORDER BY at`,
  );
  const reasons = ev.rows.map((r) => r.reason);
  assert.ok(reasons.includes('revoked') && reasons.includes('expired') && reasons.includes('unknown'), String(reasons));
});

test('the audit log names the token, and usage is recorded', async () => {
  const t = await token(['users:write', 'users:read'], 'onboarding-bot');
  const r = await call('POST', '/auth/v1/admin/users', t.token, {
    email: 'new-hire@example.com',
    password: 'Correct-Horse-9-Battery',
    email_confirm: true,
  });
  assert.equal(r.statusCode, 200, r.body);
  const a = await s.ctx.db.query(
    `SELECT actor FROM stopalava.audit_log WHERE action LIKE 'user.%' ORDER BY at DESC LIMIT 1`,
  );
  assert.equal(a.rows[0].actor, `token:onboarding-bot (${t.prefix}…)`);
  const tok = (await call('GET', '/admin/v1/tokens', service).then((x) => JSON.parse(x.body))).tokens.find(
    (x: { id: string }) => x.id === t.id,
  );
  assert.ok(tok.last_used_at, 'last use is recorded');
  const created = await s.ctx.db.query(
    `SELECT actor, detail FROM stopalava.audit_log WHERE action = 'token.create' AND target = $1`,
    [t.id],
  );
  assert.equal(created.rows[0].actor, 'service_role');
});

test('an access token is never passed on to Edge Function code', async () => {
  const dep = await fetch(`${base}/admin/v1/functions/echo-auth`, {
    method: 'PUT',
    headers: { apikey: service, 'content-type': 'application/json' },
    body: JSON.stringify({
      verify_jwt: false,
      source: `Deno.serve((req) => Response.json({ auth: req.headers.get('authorization'), apikey: req.headers.get('apikey') }))`,
    }),
  });
  assert.equal(dep.status, 200, await dep.text());
  const t = await token(['functions:write']);
  const r = await fetch(`${base}/functions/v1/echo-auth`, {
    headers: { apikey: t.token, authorization: `Bearer ${t.token}` },
  });
  assert.equal(r.status, 200);
  assert.deepEqual(await r.json(), { auth: null, apikey: null });
  const denied = await token(['functions:read']);
  assert.equal((await fetch(`${base}/functions/v1/echo-auth`, { headers: { apikey: denied.token } })).status, 403);
});

test('posture: access tokens with every permission, or unused for 90 days, are flagged', async () => {
  const t = await token({ role: 'owner' }, 'too-powerful');
  await s.ctx.db.query(`UPDATE stopalava.access_tokens SET created_at = now() - interval '100 days' WHERE id = $1`, [
    t.id,
  ]);
  const ids = (await s.ctx.auditor.audit()).map((f) => f.id);
  assert.ok(ids.includes('access-tokens-all-permissions'));
  assert.ok(ids.includes('access-tokens-unused'));
});
