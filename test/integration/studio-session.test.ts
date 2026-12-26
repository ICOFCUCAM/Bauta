import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { internalApiKeys } from '../../src/admin/api-keys.js';
import { loadConfig } from '../../src/config.js';
import { createServer, type Server } from '../../src/server.js';
import { freshServer, newIp } from './helpers.js';

/**
 * M1.14 (D-11): Studio's member session is an HttpOnly cookie that only counts with Studio's own
 * header; in production the service key is refused from a browser unless the glass is broken; and
 * with legacy JWT keys off, BautaBase's own callers (workflows, the channel inspector, the deploy CLI)
 * still work.
 */
const DB = 'bauta_test_studio_session';
const PASSWORD = 'amber kettle orchard 42';
let s: Server;
let prod: Server;
let service: string;

type Headers = Record<string, string>;
const call = (server: Server, method: string, url: string, headers: Headers, payload?: object) =>
  server.app.inject({ method: method as 'GET', url, payload, headers, remoteAddress: newIp() });

async function member(server: Server, key: string, email: string) {
  const inv = await call(server, 'POST', '/admin/v1/members', { apikey: key }, { email, role: 'developer' });
  assert.equal(inv.statusCode, 201, inv.body);
  const token = new URL(inv.json().invite_url).hash.split('token=')[1];
  const acc = await call(server, 'POST', '/admin/v1/invites/accept', {}, { token, name: 'Dev', password: PASSWORD });
  assert.equal(acc.statusCode, 200, acc.body);
}

before(async () => {
  s = await freshServer(DB);
  await s.app.ready();
  service = await s.ctx.jwt.serviceKey;
  await member(s, service, 'cookie@example.com');
});
after(async () => {
  delete process.env.FUNCTIONS_DIR;
  delete process.env.API_LEGACY_KEYS_ENABLED;
  await prod?.close();
  await s?.close();
});

test('Studio sign-in: the session is an HttpOnly, SameSite=Strict cookie that needs Studio’s header', async () => {
  const signIn = await call(
    s,
    'POST',
    '/admin/v1/session',
    { 'x-bauta-studio': 'cookie' },
    { email: 'cookie@example.com', password: PASSWORD },
  );
  assert.equal(signIn.statusCode, 200, signIn.body);
  assert.equal(signIn.json().access_token, undefined, 'the token never reaches the page');
  assert.equal(signIn.json().cookie, true);
  const set = String(signIn.headers['set-cookie']);
  assert.match(set, /^bauta_studio=stp_ses_[A-Za-z0-9_-]+; Path=\/; HttpOnly; SameSite=Strict/);
  const cookie = set.split(';')[0];

  const me = await call(s, 'GET', '/admin/v1/me', {
    cookie,
    'x-bauta-studio': 'cookie',
    'sec-fetch-site': 'same-origin',
  });
  assert.equal(me.statusCode, 200, me.body);
  assert.equal(me.json().member.email, 'cookie@example.com');
  // The REST API (Studio's table editor) takes it the same way.
  assert.equal((await call(s, 'GET', '/rest/v1/', { cookie, 'x-bauta-studio': 'cookie' })).statusCode, 200);

  // Without Studio's header (a link, a form, an image), or from another site, the cookie is nothing.
  assert.equal((await call(s, 'GET', '/admin/v1/me', { cookie })).statusCode, 401);
  for (const site of ['cross-site', 'same-site', 'none'])
    assert.equal(
      (await call(s, 'GET', '/admin/v1/me', { cookie, 'x-bauta-studio': 'cookie', 'sec-fetch-site': site })).statusCode,
      401,
      site,
    );
  // Other sites can't send the header at all: the CORS preflight doesn't allow it.
  const pre = await call(s, 'OPTIONS', '/admin/v1/me', {
    origin: 'https://evil.example',
    'access-control-request-method': 'GET',
    'access-control-request-headers': 'x-bauta-studio',
  });
  assert.doesNotMatch(String(pre.headers['access-control-allow-headers'] ?? ''), /x-bauta-studio/);
  // An explicit credential wins over the cookie.
  assert.equal(
    (await call(s, 'GET', '/admin/v1/me', { cookie, 'x-bauta-studio': 'cookie', apikey: 'nonsense' })).statusCode,
    401,
  );

  // API clients still get the token in the body.
  const api = await call(s, 'POST', '/admin/v1/session', {}, { email: 'cookie@example.com', password: PASSWORD });
  assert.match(api.json().access_token, /^stp_ses_/);
  assert.equal(api.headers['set-cookie'], undefined);

  // Signing out ends the session and tells the browser to forget the cookie.
  const out = await call(s, 'DELETE', '/admin/v1/session', { cookie, 'x-bauta-studio': 'cookie' });
  assert.equal(out.statusCode, 204, out.body);
  assert.match(String(out.headers['set-cookie']), /^bauta_studio=; .*Max-Age=0/);
  assert.equal((await call(s, 'GET', '/admin/v1/me', { cookie, 'x-bauta-studio': 'cookie' })).statusCode, 401);
});

test('production: the service key is refused from a browser unless the glass is broken', async () => {
  Object.assign(process.env, { NODE_ENV: 'production', STUDIO_ENABLED: 'true' });
  try {
    prod = await createServer(loadConfig(), { logger: false });
  } finally {
    delete process.env.NODE_ENV;
    delete process.env.STUDIO_ENABLED;
  }
  await prod.app.ready();
  const key = await prod.ctx.jwt.serviceKey;
  const browser = { apikey: key, 'sec-fetch-site': 'same-origin' };

  const refused = await call(prod, 'GET', '/admin/v1/me', browser);
  assert.equal(refused.statusCode, 403, refused.body);
  assert.equal(refused.json().error, 'service_key_interactive_disabled');
  assert.equal(
    (await call(prod, 'POST', '/admin/v1/me/sign-in', { ...browser, origin: 'https://x' }, {})).statusCode,
    403,
  );
  // Servers and the CLI send no browser headers: unchanged.
  assert.equal((await call(prod, 'GET', '/admin/v1/me', { apikey: key })).statusCode, 200);
  // A member's session from a browser is fine.
  const ses = await call(prod, 'POST', '/admin/v1/session', {}, { email: 'cookie@example.com', password: PASSWORD });
  assert.equal(
    (await call(prod, 'GET', '/admin/v1/me', { apikey: ses.json().access_token, 'sec-fetch-site': 'same-origin' }))
      .statusCode,
    200,
  );

  // Breaking the glass is allowed from the browser (every owner is alerted), and then the key works.
  const glass = await call(prod, 'POST', '/admin/v1/privileged/break-glass', browser, {
    reason: 'Every owner lost their second factor',
    minutes: 5,
  });
  assert.ok(glass.statusCode < 300, glass.body);
  assert.equal((await call(prod, 'GET', '/admin/v1/me', browser)).statusCode, 200);
  const { rows } = await prod.ctx.db.query(
    `SELECT action FROM bauta.audit_log WHERE action = 'privileged.break_glass_started'`,
  );
  assert.equal(rows.length, 1);

  // Ended: refused again.
  const id = glass.json().id as string;
  assert.ok(
    (await call(prod, 'POST', `/admin/v1/privileged/requests/${id}/end`, { apikey: key }, {})).statusCode < 300,
  );
  assert.equal((await call(prod, 'GET', '/admin/v1/me', browser)).statusCode, 403);
});

test('legacy JWT keys off: the inspector, workflows and the deploy CLI’s key still work', async () => {
  await s.close();
  s = await freshServer(DB, { API_LEGACY_KEYS_ENABLED: 'false', FUNCTIONS_DIR: '/tmp/bauta-test-studio-session-fn' });
  await s.app.ready();
  const secret = s.ctx.apiKeys!.internal.secret;
  // The deploy CLI derives the same key from BAUTA_JWT_SECRET in bauta.env.
  assert.equal(internalApiKeys(s.ctx.cfg.jwtSecret).secret, secret);
  assert.equal((await call(s, 'GET', '/admin/v1/me', { apikey: secret })).statusCode, 200);
  assert.equal((await call(s, 'GET', '/admin/v1/me', { apikey: service })).statusCode, 401, 'legacy key off');

  const anon = await call(s, 'POST', '/admin/v1/realtime/inspector-token', { apikey: secret }, { role: 'anon' });
  assert.match(anon.json().access_token, /^bauta_publishable_/);
  const tok = await call(s, 'POST', '/admin/v1/realtime/inspector-token', { apikey: secret }, { role: 'service_role' });
  assert.equal(tok.statusCode, 200, tok.body);
  const claims = await s.ctx.jwt.verify(tok.json().access_token);
  assert.equal(claims.role, 'service_role');

  // A workflow's function step calls the function through the server as the service role.
  const call2 = (method: string, url: string, payload?: object) => call(s, method, url, { apikey: secret }, payload);
  const dep = await call2('PUT', '/admin/v1/functions/double', {
    source: `export default async (req) => { const c = await req.json(); return Response.json({ doubled: c.input.n * 2 }); }`,
  });
  assert.ok(dep.statusCode < 300, dep.body);
  const made = await call2('POST', '/admin/v1/workflows', {
    name: 'double-it',
    trigger: { type: 'manual' },
    steps: [{ name: 'double', type: 'function', function: 'double' }],
  });
  assert.equal(made.statusCode, 201, made.body);
  const run = (await call2('POST', '/admin/v1/workflows/double-it/run', { input: { n: 21 } })).json();
  const engine = (s as unknown as { workflows?: { tick(): Promise<number> } }).workflows;
  let done: { status: string; steps: { output: unknown }[] } | undefined;
  for (let i = 0; i < 100 && !['succeeded', 'failed'].includes(done?.status ?? ''); i++) {
    await engine?.tick();
    done = (await call2('GET', `/admin/v1/workflows/runs/${run.id}`)).json();
    if (done?.status !== 'succeeded') await new Promise((r) => setTimeout(r, 100));
  }
  assert.equal(done?.status, 'succeeded', JSON.stringify(done));
  assert.deepEqual(done?.steps[0].output, { doubled: 42 });
});

test('an ended session’s cookie left in the browser does not block signing in again', async () => {
  const studio = (cookie?: string) => ({
    'x-bauta-studio': 'cookie',
    'sec-fetch-site': 'same-origin',
    ...(cookie && { cookie }),
  });
  // Test 3 rebuilt the database with the legacy keys off: the internal secret key invites.
  await member(s, s.ctx.apiKeys?.internal.secret ?? service, 'stale@example.com');
  const first = await call(s, 'POST', '/admin/v1/session', studio(), {
    email: 'stale@example.com',
    password: PASSWORD,
  });
  assert.equal(first.statusCode, 200, first.body);
  const stale = String(first.headers['set-cookie']).split(';')[0];
  // The session ends on the server (idle timeout, signed out elsewhere); the browser keeps the cookie.
  await s.ctx.db.query(`DELETE FROM bauta.admin_sessions`);
  assert.equal((await call(s, 'GET', '/admin/v1/me', studio(stale))).statusCode, 401);

  const again = await call(s, 'POST', '/admin/v1/session', studio(stale), {
    email: 'stale@example.com',
    password: PASSWORD,
  });
  assert.equal(again.statusCode, 200, again.body);
  const fresh = String(again.headers['set-cookie']).split(';')[0];
  assert.notEqual(fresh, stale);
  assert.equal((await call(s, 'GET', '/admin/v1/me', studio(fresh))).statusCode, 200);
  // A wrong password is still a wrong password, not a token error.
  const wrong = await call(s, 'POST', '/admin/v1/session', studio(stale), {
    email: 'stale@example.com',
    password: 'not the password',
  });
  assert.equal(wrong.statusCode, 400);
  assert.notEqual(wrong.json().code, 'invalid_token');
  // Forgotten password and the options call work with it too.
  assert.equal(
    (await call(s, 'POST', '/admin/v1/session/reset', studio(stale), { email: 'stale@example.com' })).statusCode,
    202,
  );
  assert.equal((await call(s, 'GET', '/admin/v1/session/options', studio(stale))).statusCode, 200);
});
