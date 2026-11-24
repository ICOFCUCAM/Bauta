import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type Server as HttpServer } from 'node:http';
import type { Server } from '../../src/server.js';
import { freshServer } from './helpers.js';

/** Impersonation with restrictions, and login-provider diagnostics (design 12). */

let s: Server;
let service: string;
let anon: string;
let idp: HttpServer;
let issuer: string;

before(async () => {
  // A stand-in OpenID provider: discovery, keys, and a token endpoint that checks the client secret.
  idp = createServer((req, res) => {
    let body = '';
    req.on('data', (d) => (body += d));
    req.on('end', () => {
      res.setHeader('content-type', 'application/json');
      if (req.url === '/.well-known/openid-configuration')
        return res.end(
          JSON.stringify({
            issuer,
            authorization_endpoint: `${issuer}/authorize`,
            token_endpoint: `${issuer}/token`,
            jwks_uri: `${issuer}/jwks`,
            scopes_supported: ['openid', 'email'],
          }),
        );
      if (req.url === '/jwks')
        return res.end(JSON.stringify({ keys: [{ kty: 'RSA', kid: 'k1', n: 'AQAB', e: 'AQAB' }] }));
      if (req.url === '/token') {
        const p = new URLSearchParams(body);
        res.statusCode = p.get('client_secret') === 'right-secret' ? 400 : 401;
        return res.end(JSON.stringify({ error: res.statusCode === 400 ? 'invalid_grant' : 'invalid_client' }));
      }
      res.statusCode = 404;
      res.end('{}');
    });
  });
  await new Promise<void>((r) => idp.listen(0, '127.0.0.1', () => r()));
  issuer = `http://127.0.0.1:${(idp.address() as { port: number }).port}`;
  s = await freshServer('stopalava_test_auth_ops', {
    AUTH_OIDC_PROVIDERS: 'corp,wrongsecret',
    AUTH_OIDC_CORP_ISSUER: issuer,
    AUTH_OIDC_CORP_CLIENT_ID: 'stopalava-app',
    AUTH_OIDC_CORP_SECRET: 'right-secret',
    AUTH_OIDC_WRONGSECRET_ISSUER: issuer,
    AUTH_OIDC_WRONGSECRET_CLIENT_ID: 'stopalava-app',
    AUTH_OIDC_WRONGSECRET_SECRET: 'stale-secret',
  });
  service = await s.ctx.jwt.serviceKey;
  anon = await s.ctx.jwt.anonKey;
  await s.ctx.db.query(`
    CREATE TABLE public.tickets (id serial PRIMARY KEY, owner uuid DEFAULT auth.uid(), title text);
    ALTER TABLE public.tickets ENABLE ROW LEVEL SECURITY;
    CREATE POLICY own ON public.tickets FOR ALL TO authenticated USING (owner = auth.uid()) WITH CHECK (owner = auth.uid());
    GRANT ALL ON public.tickets TO authenticated;
    GRANT USAGE ON SEQUENCE public.tickets_id_seq TO authenticated;
  `);
  await s.ctx.schema.load();
});

after(async () => {
  await s.close();
  idp.close();
  for (const k of Object.keys(process.env)) if (k.startsWith('AUTH_OIDC_')) delete process.env[k];
});

const admin = (method: string, url: string, payload?: unknown) =>
  s.app.inject({
    method: method as 'GET',
    url,
    remoteAddress: '127.0.0.1',
    headers: { apikey: service },
    ...(payload !== undefined && { payload: payload as object }),
  });
const asUser = (token: string, method: string, url: string, payload?: unknown) =>
  s.app.inject({
    method: method as 'GET',
    url,
    remoteAddress: '127.0.0.1',
    headers: { apikey: anon, authorization: `Bearer ${token}` },
    ...(payload !== undefined && { payload: payload as object }),
  });

test('impersonation: reason required, read-only by default, sees what the user sees, ends at once', async () => {
  const signup = await s.app.inject({
    method: 'POST',
    url: '/auth/v1/signup',
    headers: { apikey: anon },
    payload: { email: 'customer@example.com', password: 'impersonate me please' },
  });
  const user = signup.json().user;
  await asUser(signup.json().access_token, 'POST', '/rest/v1/tickets', { title: 'my ticket' });
  await s.ctx.db.query(`INSERT INTO public.tickets (owner, title) VALUES (gen_random_uuid(), 'someone else')`);

  const noReason = await admin('POST', `/auth/v1/admin/users/${user.id}/impersonate`, {});
  assert.equal(noReason.statusCode, 400);
  const tooLong = await admin('POST', `/auth/v1/admin/users/${user.id}/impersonate`, {
    reason: 'ticket 42',
    minutes: 600,
  });
  assert.equal(tooLong.statusCode, 400);

  const imp = await admin('POST', `/auth/v1/admin/users/${user.id}/impersonate`, { reason: 'support ticket 42' });
  assert.equal(imp.statusCode, 200, imp.body);
  assert.equal(imp.json().read_only, true);
  const token = imp.json().access_token;
  const exp = imp.json().expires_at - Math.floor(Date.now() / 1000);
  assert.ok(exp > 800 && exp <= 900, 'fifteen minutes by default');

  const seen = await asUser(token, 'GET', '/rest/v1/tickets?select=title');
  assert.deepEqual(seen.json(), [{ title: 'my ticket' }], 'row level security applies as the user');
  const write = await asUser(token, 'POST', '/rest/v1/tickets', { title: 'not allowed' });
  assert.equal(write.statusCode, 403);
  assert.equal(write.json().code, 'impersonation_read_only');
  const me = await asUser(token, 'GET', '/auth/v1/user');
  assert.equal(me.json().email, 'customer@example.com');

  // A writable impersonation: writes go through, and each is audited against the administrator.
  const rw = await admin('POST', `/auth/v1/admin/users/${user.id}/impersonate`, {
    reason: 'fix a stuck ticket',
    read_only: false,
    minutes: 5,
  });
  const ins = await asUser(rw.json().access_token, 'POST', '/rest/v1/tickets', { title: 'added by support' });
  assert.equal(ins.statusCode, 201, ins.body);
  await new Promise((r) => setTimeout(r, 100));
  const audit = await s.ctx.db.query(
    `SELECT action, detail FROM stopalava.audit_log WHERE action LIKE 'auth.impersonation.%' ORDER BY id`,
  );
  assert.deepEqual(
    audit.rows.map((r) => r.action),
    ['auth.impersonation.start', 'auth.impersonation.start', 'auth.impersonation.write'],
  );
  assert.equal(audit.rows[2].detail.path, '/rest/v1/tickets');

  const list = (await admin('GET', '/auth/v1/admin/impersonations')).json();
  assert.equal(list.length, 2);
  assert.ok(list.every((i: { active: boolean }) => i.active));
  assert.equal((await admin('POST', `/auth/v1/admin/impersonations/${imp.json().id}/end`)).statusCode, 200);
  const after = await asUser(token, 'GET', '/rest/v1/tickets');
  assert.equal(after.statusCode, 401);
  assert.equal(after.json().code, 'session_revoked');
  assert.equal((await admin('POST', `/auth/v1/admin/impersonations/${imp.json().id}/end`)).statusCode, 404);

  // Not something a user can do to another user.
  const userTry = await asUser(signup.json().access_token, 'POST', `/auth/v1/admin/users/${user.id}/impersonate`, {
    reason: 'sneaky one',
  });
  assert.equal(userTry.statusCode, 403);
});

test('provider diagnostics: endpoints, keys, credentials and scopes are checked without signing in', async () => {
  const list = (await admin('GET', '/admin/v1/auth/providers')).json();
  const corp = list.find((p: { name: string }) => p.name === 'corp');
  assert.equal(corp.openid_connect, true);
  assert.equal(corp.has_secret, true);
  assert.match(corp.callback_url, /\/auth\/v1\/callback$/);
  assert.ok(!JSON.stringify(list).includes('right-secret'), 'secrets are never listed');

  const good = (await admin('POST', '/admin/v1/auth/providers/corp/test')).json();
  const by = (r: { checks: { check: string; status: string; detail: string }[] }) =>
    Object.fromEntries(r.checks.map((c) => [c.check, c.status]));
  assert.equal(good.ok, true, JSON.stringify(good));
  assert.equal(by(good).discovery, 'ok');
  assert.equal(by(good)['signing keys'], 'ok');
  assert.equal(by(good).credentials, 'ok');
  assert.equal(by(good).scopes, 'warn', 'profile is not advertised by this provider');

  const bad = (await admin('POST', '/admin/v1/auth/providers/wrongsecret/test')).json();
  assert.equal(bad.ok, false);
  assert.equal(by(bad).credentials, 'fail');
  assert.match(
    bad.checks.find((c: { check: string }) => c.check === 'credentials').detail,
    /rejected the client id or secret/,
  );

  assert.equal((await admin('POST', '/admin/v1/auth/providers/nope/test')).statusCode, 400);
});

test('impersonation never touches credentials or the user’s own sessions; signing out ends it', async () => {
  const signup = await s.app.inject({
    method: 'POST',
    url: '/auth/v1/signup',
    headers: { apikey: anon },
    payload: { email: 'guarded@example.com', password: 'guard my account please' },
  });
  const user = signup.json().user;
  const own = signup.json().refresh_token;

  // Writable: still no MFA factor, passkey, password or email change (each would outlive it).
  const rw = await admin('POST', `/auth/v1/admin/users/${user.id}/impersonate`, {
    reason: 'ticket 125',
    read_only: false,
    minutes: 5,
  });
  const t = rw.json().access_token;
  for (const [method, url, body] of [
    ['POST', '/auth/v1/factors', { factor_type: 'totp' }],
    ['POST', '/auth/v1/passkeys/registration/options', {}],
    ['PUT', '/auth/v1/user', { password: 'taken over passphrase' }],
    ['PUT', '/auth/v1/user', { email: 'attacker@example.com' }],
  ] as const) {
    const r = await asUser(t, method, url, body);
    assert.equal(r.statusCode, 403, `${method} ${url}`);
    assert.equal(r.json().code, 'impersonation_credentials');
  }
  // Metadata edits are still allowed (and audited).
  assert.equal((await asUser(t, 'PUT', '/auth/v1/user', { data: { plan: 'pro' } })).statusCode, 200);

  // Read-only: can't sign the user out everywhere; its own sign-out ends the impersonation.
  const ro = await admin('POST', `/auth/v1/admin/users/${user.id}/impersonate`, { reason: 'ticket 126' });
  const rt = ro.json().access_token;
  assert.equal((await asUser(rt, 'POST', '/auth/v1/logout?scope=global')).statusCode, 403);
  assert.equal((await asUser(rt, 'POST', '/auth/v1/logout')).statusCode, 204);
  assert.equal((await asUser(rt, 'GET', '/auth/v1/user')).statusCode, 401, 'the impersonation has ended');
  const still = await s.app.inject({
    method: 'POST',
    url: '/auth/v1/token?grant_type=refresh_token',
    headers: { apikey: anon },
    payload: { refresh_token: own },
  });
  assert.equal(still.statusCode, 200, 'the user’s own session is untouched');
});
