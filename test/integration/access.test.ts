import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import type { Server } from '../../src/server.js';
import { PERMISSION_GROUPS, PERMISSIONS, policyFor } from '../../src/admin/access.js';
import { freshServer, newIp } from './helpers.js';

/** Scoped, expiring admin access tokens and the route policy (design 02, stage A). */
let s: Server;
let service: string;
let base: string;

before(async () => {
  s = await freshServer('bauta_test_access', { FUNCTIONS_DIR: '/tmp/bauta-test-functions-access' });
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
  const stored = await s.ctx.db.query(`SELECT token_hash FROM bauta.access_tokens WHERE id = $1`, [t.id]);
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

test('SQL: read-only needs sql:read, anything else sql:write (and sql:owner without a restricted role); not blocked by the WAF', async () => {
  const ro = await token(['sql:read']);
  const ok = await call('POST', '/admin/v1/sql', ro.token, {
    query: 'SELECT count(*) FROM public.invoices',
    read_only: true,
  });
  assert.equal(ok.statusCode, 200, ok.body);
  assert.equal((await call('POST', '/admin/v1/sql', ro.token, { query: 'SELECT 1' })).statusCode, 403);
  // Without DATABASE_SQL_URL there is no restricted role: writing needs sql:owner (M1.13).
  const rw = await token(['sql:write']);
  const query = "CREATE TABLE public.tmp_x (id int); DROP TABLE public.tmp_x; SELECT 'x' UNION SELECT 'y'";
  const refused = await call('POST', '/admin/v1/sql', rw.token, { query });
  assert.equal(refused.statusCode, 403, refused.body);
  assert.equal(JSON.parse(refused.body).error, 'sql_role_not_configured');
  const owner = await token(['sql:write', 'sql:owner']);
  const ddl = await call('POST', '/admin/v1/sql', owner.token, { query });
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
    `UPDATE bauta.access_tokens SET created_at = now() - interval '2 days', expires_at = now() - interval '1 day' WHERE id = $1`,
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
    `SELECT actor FROM bauta.audit_log WHERE action LIKE 'user.%' ORDER BY at DESC LIMIT 1`,
  );
  assert.equal(a.rows[0].actor, `token:onboarding-bot (${t.prefix}…)`);
  const tok = (await call('GET', '/admin/v1/tokens', service).then((x) => JSON.parse(x.body))).tokens.find(
    (x: { id: string }) => x.id === t.id,
  );
  assert.ok(tok.last_used_at, 'last use is recorded');
  const created = await s.ctx.db.query(
    `SELECT actor, detail FROM bauta.audit_log WHERE action = 'token.create' AND target = $1`,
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
  await s.ctx.db.query(`UPDATE bauta.access_tokens SET created_at = now() - interval '100 days' WHERE id = $1`, [t.id]);
  const ids = (await s.ctx.auditor.audit()).map((f) => f.id);
  assert.ok(ids.includes('access-tokens-all-permissions'));
  assert.ok(ids.includes('access-tokens-unused'));
});

// ---------------------------------------------------------------- theme 8K: tokens like an account's personal tokens

const from = (ip: string, method: string, url: string, key: string, payload?: object) =>
  s.app.inject({ method: method as 'GET', url, payload, headers: { apikey: key }, remoteAddress: ip });

test('permission groups cover every permission exactly once', () => {
  const seen = PERMISSION_GROUPS.flatMap((g) => g.permissions);
  assert.deepEqual([...seen].sort(), [...PERMISSIONS].sort());
  assert.equal(new Set(seen).size, seen.length);
});

test('a token keeps its last four characters, can be renamed, and lists the groups', async () => {
  const t = await token(['data:read']);
  const list = JSON.parse((await call('GET', '/admin/v1/tokens', service)).body);
  const listed = list.tokens.find((x: { id: string }) => x.id === t.id);
  assert.equal(listed.last4, t.token.slice(-4));
  assert.equal(list.groups.length, 5);
  assert.equal(list.limits.can_never_expire, true);
  const renamed = await call('PATCH', `/admin/v1/tokens/${t.id}`, service, { name: 'renamed-bot' });
  assert.equal(renamed.statusCode, 200, renamed.body);
  assert.equal(JSON.parse(renamed.body).name, 'renamed-bot');
  assert.equal((await call('PATCH', `/admin/v1/tokens/${t.id}`, service, { name: 'bad/name' })).statusCode, 400);
  assert.equal((await call('PATCH', `/admin/v1/tokens/${t.id}`, service, {})).statusCode, 400);
  // The token still works under its new name, and the audit log names the rename.
  const me = JSON.parse((await call('GET', '/admin/v1/me', t.token)).body);
  assert.equal(me.name, 'renamed-bot');
  const a = await s.ctx.db.query(`SELECT detail FROM bauta.audit_log WHERE action = 'token.update' AND target = $1`, [
    t.id,
  ]);
  assert.equal(a.rows[0].detail.previous_name, listed.name);
});

test('an IP allow-list limits where a token works, and is checked on every request', async () => {
  const r = await call('POST', '/admin/v1/tokens', service, {
    name: 'office-only',
    scopes: ['project:read'],
    allowed_cidrs: ['203.0.113.0/24', '2001:db8::/32'],
  });
  assert.equal(r.statusCode, 201, r.body);
  const t = JSON.parse(r.body);
  assert.deepEqual(t.allowed_cidrs, ['203.0.113.0/24', '2001:db8::/32']);
  assert.equal((await from('203.0.113.9', 'GET', '/admin/v1/overview', t.token)).statusCode, 200);
  // Cached a moment ago: the address is checked all the same.
  const denied = await from('198.51.100.7', 'GET', '/admin/v1/overview', t.token);
  assert.equal(denied.statusCode, 403);
  assert.equal(JSON.parse(denied.body).error, 'token_ip_not_allowed');
  const bad = await call('POST', '/admin/v1/tokens', service, {
    name: 'bad-cidr',
    scopes: ['project:read'],
    allowed_cidrs: ['10.0.0.0/33'],
  });
  assert.equal(bad.statusCode, 400);
  // Opening it up again applies at once.
  assert.equal((await call('PATCH', `/admin/v1/tokens/${t.id}`, service, { allowed_cidrs: [] })).statusCode, 200);
  assert.equal((await from('198.51.100.7', 'GET', '/admin/v1/overview', t.token)).statusCode, 200);
  const activity = JSON.parse((await call('GET', `/admin/v1/tokens/${t.id}/activity`, service)).body);
  const byIp = Object.fromEntries(activity.usage.map((u: { ip: string }) => [u.ip, u]));
  assert.equal(byIp['203.0.113.9'].reads, 1);
  assert.equal(byIp['198.51.100.7'].denied, 1);
  assert.equal(byIp['198.51.100.7'].reads, 1);
  assert.ok(activity.audit.some((e: { action: string }) => e.action === 'token.update'));
});

test('never-expiring tokens are for owners only and are flagged; exact expiry dates work', async () => {
  const never = await call('POST', '/admin/v1/tokens', service, {
    name: 'forever',
    scopes: ['project:read'],
    expires_in_days: null,
  });
  assert.equal(never.statusCode, 201, never.body);
  const forever = JSON.parse(never.body);
  assert.equal(forever.expires_at, null);
  assert.equal((await call('GET', '/admin/v1/overview', forever.token)).statusCode, 200);
  const mgr = await token(['access:manage', 'project:read']);
  const refused = await call('POST', '/admin/v1/tokens', mgr.token, {
    name: 'forever-2',
    scopes: ['project:read'],
    expires_in_days: 'never',
  });
  assert.equal(refused.statusCode, 403);
  assert.equal(JSON.parse(refused.body).error, 'never_expires_not_allowed');
  const at = new Date(Date.now() + 3 * 86_400_000).toISOString();
  const dated = JSON.parse(
    (await call('POST', '/admin/v1/tokens', service, { name: 'dated', scopes: ['project:read'], expires_at: at })).body,
  );
  assert.equal(dated.expires_at, at);
  const tooFar = await call('POST', '/admin/v1/tokens', service, {
    name: 'too-far',
    scopes: ['project:read'],
    expires_at: new Date(Date.now() + 400 * 86_400_000).toISOString(),
  });
  assert.equal(tooFar.statusCode, 400);
  // In use and expiring within a week: a warning, like the never-expiring token.
  await s.ctx.db.query(`UPDATE bauta.access_tokens SET last_used_at = now() WHERE id = $1`, [dated.id]);
  const ids = (await s.ctx.auditor.audit()).map((f) => f.id);
  assert.ok(ids.includes('access-tokens-never-expire'));
  assert.ok(ids.includes('access-tokens-expiring'));
});

test('full-access tokens follow every permission; only members and the service key make them', async () => {
  const r = await call('POST', '/admin/v1/tokens', service, { name: 'full', full_access: true });
  assert.equal(r.statusCode, 201, r.body);
  const t = JSON.parse(r.body);
  assert.equal(t.full_access, true);
  assert.equal(t.scopes.length, PERMISSIONS.length);
  const mgr = await token(['access:manage', 'project:read']);
  const refused = await call('POST', '/admin/v1/tokens', mgr.token, { name: 'full-2', full_access: true });
  assert.equal(refused.statusCode, 403);
});

test('regenerate: a new value with the same settings, and the old one stops now or after a grace period', async () => {
  const r = await call('POST', '/admin/v1/tokens', service, {
    name: 'rotating',
    scopes: ['project:read'],
    allowed_cidrs: ['0.0.0.0/0', '::/0'],
    expires_in_days: 30,
  });
  const old = JSON.parse(r.body);
  const regen = await call('POST', `/admin/v1/tokens/${old.id}/regenerate`, service, { grace_hours: 24 });
  assert.equal(regen.statusCode, 201, regen.body);
  const fresh = JSON.parse(regen.body);
  assert.notEqual(fresh.token, old.token);
  assert.equal(fresh.name, 'rotating');
  assert.deepEqual(fresh.scopes, ['project:read']);
  assert.deepEqual(fresh.allowed_cidrs, ['0.0.0.0/0', '::/0']);
  assert.equal(fresh.previous.replaced_by, fresh.id);
  const lifetime = (Date.parse(fresh.expires_at) - Date.now()) / 86_400_000;
  assert.ok(lifetime > 29 && lifetime <= 30, String(lifetime));
  // Both work during the grace period; the old value ends within a day.
  assert.equal((await call('GET', '/admin/v1/overview', fresh.token)).statusCode, 200);
  assert.equal((await call('GET', '/admin/v1/overview', old.token)).statusCode, 200);
  assert.ok(Date.parse(fresh.previous.expires_at) <= Date.now() + 24 * 3_600_000 + 1000);
  // A token is regenerated once.
  assert.equal((await call('POST', `/admin/v1/tokens/${old.id}/regenerate`, service, {})).statusCode, 409);
  // Without a grace period the old value stops at once.
  const again = JSON.parse((await call('POST', `/admin/v1/tokens/${fresh.id}/regenerate`, service, {})).body);
  assert.equal((await call('GET', '/admin/v1/overview', fresh.token)).statusCode, 401);
  assert.equal((await call('GET', '/admin/v1/overview', again.token)).statusCode, 200);
  assert.equal(
    (await call('POST', `/admin/v1/tokens/${again.id}/regenerate`, service, { grace_hours: 500 })).statusCode,
    400,
  );
});

test('regenerate never hands over more than the caller has', async () => {
  const broad = await token(['project:read', 'sql:write']);
  const mgr = await token(['access:manage', 'project:read']);
  const r = await call('POST', `/admin/v1/tokens/${broad.id}/regenerate`, mgr.token, {});
  assert.equal(r.statusCode, 403);
  assert.equal(JSON.parse(r.body).error, 'scope_escalation');
});

test('function variables follow the functions permissions (M6.12)', async () => {
  const reader = await token(['functions:read']);
  const writer = await token(['functions:read', 'functions:write']);
  assert.equal(
    (await call('PUT', '/admin/v1/function-variables/ACCESS_VAR', reader.token, { value: 'x' })).statusCode,
    403,
  );
  assert.equal(
    (await call('PUT', '/admin/v1/function-variables/ACCESS_VAR', writer.token, { value: 'x' })).statusCode,
    200,
  );
  assert.equal((await call('GET', '/admin/v1/function-variables', reader.token)).statusCode, 200);
  assert.equal((await call('GET', '/admin/v1/function-variables', (await token(['data:read'])).token)).statusCode, 403);
  assert.equal((await call('DELETE', '/admin/v1/function-variables/ACCESS_VAR', writer.token)).statusCode, 204);
});

test('Sentinel and OPALAVA are for owners, admins and the security role only', async () => {
  const { ROLES } = await import('../../src/admin/access.js');
  for (const role of ['developer', 'read_only', 'billing'] as const)
    for (const p of ['sentinel:read', 'sentinel:write', 'opalava:read', 'opalava:write'] as const)
      assert.ok(!(ROLES[role] as readonly string[]).includes(p), `${role} must not have ${p}`);
  for (const role of ['owner', 'admin', 'security'] as const)
    for (const p of ['sentinel:read', 'sentinel:write', 'opalava:read', 'opalava:write'] as const)
      assert.ok((ROLES[role] as readonly string[]).includes(p), `${role} has ${p}`);
  // The general security permission no longer opens Sentinel or OPALAVA.
  const general = await token(['project:read', 'security:read', 'security:write']);
  for (const [m, url] of [
    ['GET', '/sentinel/v1/report'],
    ['GET', '/sentinel/v1/events'],
    ['POST', '/sentinel/v1/test'],
    ['GET', '/admin/v1/opalava'],
    ['GET', '/admin/v1/opalava/decisions'],
  ]) {
    const r = await call(m, url, general.token, m === 'POST' ? { path: '/x' } : undefined);
    assert.equal(r.statusCode, 403, `${m} ${url}: ${r.body}`);
    assert.match(JSON.parse(r.body).message, /sentinel:|opalava:/);
  }
  assert.equal(
    (await call('GET', '/admin/v1/gates', general.token)).statusCode,
    200,
    'other security pages still work',
  );
  // The Issues inbox leaves Sentinel's audit and incidents out for them, and keeps them for Sentinel staff.
  await s.ctx.db.query(
    `INSERT INTO sentinel.incidents (title, severity, status, summary) VALUES ('Credential stuffing', 2, 'open', 'x')`,
  );
  const ids = async (key: string) => {
    const r = await call('GET', '/admin/v1/issues', key);
    assert.equal(r.statusCode, 200, r.body);
    return (JSON.parse(r.body).open as { id: string; source: string }[]).map((i) => i.source);
  };
  assert.ok(!(await ids(general.token)).some((x) => x.startsWith('sentinel_')));
  const staff = await token({ role: 'security' });
  assert.ok((await ids(staff.token)).includes('sentinel_incident'));
  const [{ id }] = (await s.ctx.db.query(`SELECT id FROM sentinel.incidents ORDER BY id DESC LIMIT 1`)).rows;
  assert.equal((await call('GET', `/admin/v1/issues/sentinel_incident:${id}`, general.token)).statusCode, 404);
  assert.equal((await call('GET', `/admin/v1/issues/sentinel_incident:${id}`, staff.token)).statusCode, 200);
  for (const [m, url] of [
    ['GET', '/sentinel/v1/report'],
    ['GET', '/admin/v1/opalava'],
  ])
    assert.equal((await call(m, url, staff.token)).statusCode, 200, `${m} ${url}`);
  // The Overview and the topology map leave Sentinel and OPALAVA out for a developer, not for staff.
  const dev = await token({ role: 'developer' });
  const overview = async (key: string) => JSON.parse((await call('GET', '/admin/v1/overview', key)).body);
  const nodes = async (key: string) => {
    const r = await call('GET', '/admin/v1/topology', key);
    assert.equal(r.statusCode, 200, r.body);
    return (JSON.parse(r.body).nodes as { id: string }[]).map((n) => n.id);
  };
  assert.equal((await overview(dev.token)).security, null);
  assert.notEqual((await overview(staff.token)).security, null);
  assert.ok(!(await nodes(dev.token)).some((n) => n === 'sentinel' || n === 'opalava'));
  assert.ok((await nodes(staff.token)).includes('sentinel'));
});
