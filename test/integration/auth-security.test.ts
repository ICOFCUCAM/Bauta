import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { SignJWT, createLocalJWKSet, decodeProtectedHeader, exportJWK, generateKeyPair, jwtVerify } from 'jose';
import type { Server } from '../../src/server.js';
import { freshServer, newIp } from './helpers.js';

/**
 * Auth security (design 11): instant session revocation, signing keys with rotation, third-party
 * issuers, auth hooks, CAPTCHA and email templates. External services (an identity provider's JWKS,
 * a CAPTCHA verifier, a send-email hook) are real HTTP servers on localhost.
 */

let s: Server;
let anon: string;
let service: string;
let ext: http.Server;
let extUrl: string;
const hookCalls: { headers: http.IncomingHttpHeaders; body: string }[] = [];
let idp: Awaited<ReturnType<typeof generateKeyPair>>;
let idpJwk: Record<string, unknown>;
const HOOK_SECRET = 'test-hook-secret-0123456789abcdef';

before(async () => {
  idp = await generateKeyPair('RS256');
  idpJwk = { ...(await exportJWK(idp.publicKey)), kid: 'idp-1', alg: 'RS256', use: 'sig' };
  // One local server plays three external services.
  ext = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      res.setHeader('content-type', 'application/json');
      if (req.url === '/jwks') return res.end(JSON.stringify({ keys: [idpJwk] }));
      if (req.url === '/captcha') {
        const p = new URLSearchParams(body);
        return res.end(JSON.stringify({ success: p.get('response') === 'solved' && p.get('secret') === 'cap-secret' }));
      }
      if (req.url === '/send-email') {
        hookCalls.push({ headers: req.headers, body });
        return res.end('{}');
      }
      res.statusCode = 404;
      res.end('{}');
    });
  });
  await new Promise<void>((r) => ext.listen(0, '127.0.0.1', r));
  extUrl = `http://127.0.0.1:${(ext.address() as AddressInfo).port}`;

  s = await freshServer('bauta_test_auth_security', {
    // The hooks below are served on 127.0.0.1; a real deployment refuses private addresses.
    WEBHOOK_ALLOW_PRIVATE_NETWORKS: 'true',
    AUTH_THIRD_PARTY_ISSUERS: JSON.stringify([
      { issuer: 'https://idp.example.com', jwks_url: `${extUrl}/jwks`, audience: 'bauta-app' },
    ]),
    AUTH_CAPTCHA_PROVIDER: 'turnstile',
    AUTH_CAPTCHA_SECRET: 'cap-secret',
    AUTH_CAPTCHA_VERIFY_URL: `${extUrl}/captcha`,
    AUTH_HOOK_BEFORE_USER_CREATED: 'public.before_user_created',
    AUTH_HOOK_BEFORE_USER_LOGIN: 'public.before_user_login',
    AUTH_HOOK_SECRET: HOOK_SECRET,
  });
  anon = await s.ctx.jwt.anonKey;
  service = await s.ctx.jwt.serviceKey;
  await s.ctx.db.query(`
    CREATE FUNCTION public.before_user_created(event jsonb) RETURNS jsonb LANGUAGE sql AS $$
      SELECT CASE WHEN event #>> '{user,email}' LIKE '%@blocked.example'
        THEN jsonb_build_object('error', jsonb_build_object('message', 'Sign-ups from this domain are closed', 'http_code', 403))
        ELSE '{}'::jsonb END
    $$;
    CREATE FUNCTION public.before_user_login(event jsonb) RETURNS jsonb LANGUAGE sql AS $$
      SELECT CASE WHEN event #>> '{user,user_metadata,suspended}' = 'true'
        THEN jsonb_build_object('error', jsonb_build_object('message', 'This account is suspended', 'http_code', 403))
        ELSE '{}'::jsonb END
    $$;
    CREATE TABLE public.notes (id serial PRIMARY KEY, owner text NOT NULL DEFAULT auth.jwt() ->> 'sub', body text);
    ALTER TABLE public.notes ENABLE ROW LEVEL SECURITY;
    CREATE POLICY own ON public.notes FOR ALL TO authenticated
      USING (owner = auth.jwt() ->> 'sub') WITH CHECK (owner = auth.jwt() ->> 'sub');
    GRANT SELECT, INSERT ON public.notes TO authenticated;
    GRANT USAGE ON SEQUENCE public.notes_id_seq TO authenticated;
  `);
  await s.ctx.schema.load();
});

after(async () => {
  await s.close();
  ext.close();
});

const req = (method: string, url: string, opts: { token?: string; payload?: unknown; ip?: string } = {}) =>
  s.app.inject({
    method: method as 'GET',
    url,
    remoteAddress: opts.ip ?? newIp(),
    headers: { apikey: anon, ...(opts.token && { authorization: `Bearer ${opts.token}` }) },
    ...(opts.payload !== undefined && { payload: opts.payload as object }),
  });
const admin = (method: string, url: string, payload?: unknown) =>
  s.app.inject({
    method: method as 'GET',
    url,
    remoteAddress: '127.0.0.1',
    headers: { apikey: service },
    ...(payload !== undefined && { payload: payload as object }),
  });

async function signup(email: string, data: Record<string, unknown> = {}) {
  const r = await req('POST', '/auth/v1/signup', {
    payload: {
      email,
      password: 'correct horse battery staple',
      data,
      gotrue_meta_security: { captcha_token: 'solved' },
    },
  });
  assert.equal(r.statusCode, 200, r.body);
  return r.json() as { access_token: string; refresh_token: string; user: { id: string } };
}

test('CAPTCHA: sign-up needs a solved CAPTCHA; the service key is exempt', async () => {
  const none = await req('POST', '/auth/v1/signup', {
    payload: { email: 'nocap@example.com', password: 'correct horse battery staple' },
  });
  assert.equal(none.statusCode, 400);
  assert.equal(none.json().code, 'captcha_failed');
  const wrong = await req('POST', '/auth/v1/signup', {
    payload: { email: 'nocap@example.com', password: 'correct horse battery staple', captcha_token: 'guessed' },
  });
  assert.equal(wrong.json().code, 'captcha_failed');
  await signup('cap@example.com');
  const server = await admin('POST', '/auth/v1/signup', {
    email: 'server-side@example.com',
    password: 'correct horse battery staple',
  });
  assert.equal(server.statusCode, 200, server.body);
});

test('signing out ends the access token at once, not when it expires', async () => {
  const { access_token } = await signup('revoke@example.com');
  assert.equal((await req('GET', '/auth/v1/user', { token: access_token })).statusCode, 200);
  assert.equal((await req('POST', '/auth/v1/logout', { token: access_token })).statusCode, 204);
  const after = await req('GET', '/auth/v1/user', { token: access_token });
  assert.equal(after.statusCode, 401);
  assert.equal(after.json().code, 'session_revoked');

  // Banning a user ends all of their sessions too.
  const other = await signup('ban-me@example.com');
  await admin('PUT', `/auth/v1/admin/users/${other.user.id}`, { ban_duration: '3600' });
  for (let i = 0; i < 20 && (await req('GET', '/auth/v1/user', { token: other.access_token })).statusCode !== 401; i++)
    await new Promise((r) => setTimeout(r, 50));
  assert.equal((await req('GET', '/auth/v1/user', { token: other.access_token })).json().code, 'session_revoked');
});

test("an administrator can list and end a user's sessions", async () => {
  const u = await signup('sessions@example.com');
  const list = await admin('GET', `/auth/v1/admin/users/${u.user.id}/sessions`);
  assert.equal(list.statusCode, 200);
  assert.equal(list.json().length, 1);
  const sid = list.json()[0].id;
  assert.equal((await admin('DELETE', `/auth/v1/admin/users/${u.user.id}/sessions/${sid}`)).statusCode, 204);
  assert.equal((await req('GET', '/auth/v1/user', { token: u.access_token })).statusCode, 401);
});

test('signing keys: tokens get a kid, the JWKS verifies them, rotation keeps old tokens valid until revoked', async () => {
  const legacy = await signup('keys-legacy@example.com');
  assert.equal(decodeProtectedHeader(legacy.access_token).alg, 'HS256');

  const k1 = (await admin('POST', '/admin/v1/auth/signing-keys', { algorithm: 'ES256' })).json();
  assert.equal(k1.status, 'standby');
  // A standby key is published before it's used, so verifiers can cache it.
  let jwks = (await req('GET', '/auth/v1/.well-known/jwks.json')).json();
  assert.ok(jwks.keys.some((k: { kid: string }) => k.kid === k1.kid));
  assert.ok(!JSON.stringify(jwks).includes('"d"'), 'no private key material is published');
  assert.equal((await admin('POST', `/admin/v1/auth/signing-keys/${k1.kid}/activate`)).statusCode, 200);

  const a = await signup('keys-a@example.com');
  const h = decodeProtectedHeader(a.access_token);
  assert.equal(h.alg, 'ES256');
  assert.equal(h.kid, k1.kid);
  jwks = (await req('GET', '/auth/v1/.well-known/jwks.json')).json();
  const { payload } = await jwtVerify(a.access_token, createLocalJWKSet(jwks), { issuer: 'bauta' });
  assert.equal(payload.sub, a.user.id);
  assert.equal((await req('GET', '/auth/v1/user', { token: a.access_token })).statusCode, 200);
  assert.equal(
    (await req('GET', '/auth/v1/user', { token: legacy.access_token })).statusCode,
    200,
    'HS256 tokens still valid',
  );

  // Rotate: a new key signs; the old one still verifies (grace) until it's revoked.
  const k2 = (await admin('POST', '/admin/v1/auth/signing-keys', { algorithm: 'RS256' })).json();
  assert.equal(
    (await admin('POST', `/admin/v1/auth/signing-keys/${k1.kid}/revoke`)).statusCode,
    409,
    'the current key cannot be revoked',
  );
  await admin('POST', `/admin/v1/auth/signing-keys/${k2.kid}/activate`);
  const b = await signup('keys-b@example.com');
  assert.equal(decodeProtectedHeader(b.access_token).kid, k2.kid);
  assert.equal(
    (await req('GET', '/auth/v1/user', { token: a.access_token })).statusCode,
    200,
    'previous key: grace period',
  );
  await admin('POST', `/admin/v1/auth/signing-keys/${k1.kid}/revoke`);
  assert.equal((await req('GET', '/auth/v1/user', { token: a.access_token })).statusCode, 401, 'revoked key');
  assert.equal((await req('GET', '/auth/v1/user', { token: b.access_token })).statusCode, 200);

  const list = (await admin('GET', '/admin/v1/auth/signing-keys')).json();
  assert.deepEqual(
    list.map((k: { status: string }) => k.status),
    ['current', 'revoked'],
  );
  assert.ok(!JSON.stringify(list).includes('private_key'));
  await admin('POST', '/admin/v1/auth/signing-keys/deactivate');
  assert.equal(decodeProtectedHeader((await signup('keys-c@example.com')).access_token).alg, 'HS256');
  assert.equal(
    (await req('GET', '/auth/v1/user', { token: b.access_token })).statusCode,
    200,
    'deactivated keys still verify',
  );
});

test('the legacy JWT secret can be revoked for user tokens once a signing key signs them', async () => {
  const off = { values: { AUTH_LEGACY_SECRET_USER_TOKENS: false } };
  const refused = await admin('PATCH', '/admin/v1/settings', off);
  assert.equal(refused.statusCode, 422, refused.body);
  assert.equal(refused.json().code, 'no_signing_key');

  const legacy = await signup('revoke-legacy@example.com');
  assert.equal(decodeProtectedHeader(legacy.access_token).alg, 'HS256');
  const k = (await admin('POST', '/admin/v1/auth/signing-keys', { algorithm: 'ES256' })).json();
  await admin('POST', `/admin/v1/auth/signing-keys/${k.kid}/activate`);
  assert.equal((await admin('PATCH', '/admin/v1/settings', off)).statusCode, 200);
  try {
    const r = await req('GET', '/auth/v1/user', { token: legacy.access_token });
    assert.equal(r.statusCode, 401);
    assert.equal(r.json().code, 'legacy_secret_revoked');
    // The API keys are separate (API_LEGACY_KEYS_ENABLED), and the session itself lives on:
    // refreshing gives a token signed with the signing key.
    const refreshed = await req('POST', '/auth/v1/token?grant_type=refresh_token', {
      payload: { refresh_token: legacy.refresh_token },
    });
    assert.equal(refreshed.statusCode, 200, refreshed.body);
    assert.equal(decodeProtectedHeader(refreshed.json().access_token).kid, k.kid);
    assert.equal((await req('GET', '/auth/v1/user', { token: refreshed.json().access_token })).statusCode, 200);
  } finally {
    await admin('PATCH', '/admin/v1/settings', { values: { AUTH_LEGACY_SECRET_USER_TOKENS: null } });
    await admin('POST', '/admin/v1/auth/signing-keys/deactivate');
  }
  assert.equal((await req('GET', '/auth/v1/user', { token: legacy.access_token })).statusCode, 200);
});

test('third-party auth: tokens from a trusted issuer are users, never privileged roles', async () => {
  const sign = (claims: Record<string, unknown>, iss = 'https://idp.example.com', aud = 'bauta-app') =>
    new SignJWT(claims)
      .setProtectedHeader({ alg: 'RS256', kid: 'idp-1' })
      .setIssuer(iss)
      .setAudience(aud)
      .setSubject('user_2abcExternal')
      .setIssuedAt()
      .setExpirationTime('5m')
      .sign(idp.privateKey);
  const token = await sign({ role: 'service_role', email: 'ext@example.com' });
  const ins = await req('POST', '/rest/v1/notes', { token, payload: { body: 'from Clerk' } });
  assert.equal(ins.statusCode, 201, ins.body);
  const rows = (await req('GET', '/rest/v1/notes?select=owner,body', { token })).json();
  assert.deepEqual(rows, [{ owner: 'user_2abcExternal', body: 'from Clerk' }]);
  // service_role in the claims didn't grant it: RLS still applied (it sees only its own row).
  await s.ctx.db.query(`INSERT INTO public.notes (owner, body) VALUES ('someone-else', 'private')`);
  assert.equal((await req('GET', '/rest/v1/notes', { token })).json().length, 1);
  // auth.uid() is NULL for a non-UUID subject instead of failing.
  const uid = await s.ctx.db.query(
    `SELECT set_config('request.jwt.claims', '{"sub":"user_2abcExternal"}', true), auth.uid() AS uid`,
  );
  assert.equal(uid.rows[0].uid, null);
  // Wrong audience, unknown issuer, or a key the issuer didn't publish: refused.
  assert.equal(
    (await req('GET', '/rest/v1/notes', { token: await sign({}, 'https://idp.example.com', 'other') })).statusCode,
    401,
  );
  assert.equal(
    (await req('GET', '/rest/v1/notes', { token: await sign({}, 'https://evil.example.com') })).statusCode,
    401,
  );
  const stranger = await generateKeyPair('RS256');
  const forged = await new SignJWT({})
    .setProtectedHeader({ alg: 'RS256', kid: 'idp-1' })
    .setIssuer('https://idp.example.com')
    .setAudience('bauta-app')
    .setSubject('x')
    .setExpirationTime('5m')
    .sign(stranger.privateKey);
  assert.equal((await req('GET', '/rest/v1/notes', { token: forged })).statusCode, 401);
});

test('hooks: before-user-created and before-user-login can refuse, with their own message', async () => {
  const blocked = await req('POST', '/auth/v1/signup', {
    payload: { email: 'eve@blocked.example', password: 'correct horse battery staple', captcha_token: 'solved' },
  });
  assert.equal(blocked.statusCode, 403);
  assert.equal(blocked.json().message, 'Sign-ups from this domain are closed');
  assert.equal(blocked.json().code, 'hook_rejected');
  const n = await s.ctx.db.query(`SELECT count(*)::int AS n FROM auth.users WHERE email = 'eve@blocked.example'`);
  assert.equal(n.rows[0].n, 0, 'no account was created');

  // Sign-up itself starts a session, so the login hook runs there too.
  const suspended = await req('POST', '/auth/v1/signup', {
    payload: {
      email: 'sus@example.com',
      password: 'correct horse battery staple',
      data: { suspended: true },
      captcha_token: 'solved',
    },
  });
  assert.equal(suspended.statusCode, 403);
  assert.equal(suspended.json().message, 'This account is suspended');
  await signup('fine@example.com');
  const login = await req('POST', '/auth/v1/token?grant_type=password', {
    payload: { email: 'fine@example.com', password: 'correct horse battery staple', captcha_token: 'solved' },
  });
  assert.equal(login.statusCode, 200, login.body);
});

test('email templates: saved templates are used, values escaped; the send-email hook replaces SMTP, signed', async () => {
  const bad = await admin('PUT', '/admin/v1/auth/email-templates/magiclink', {
    subject: 'Hi',
    html: '<p>hello</p>',
    text_body: 'hello',
  });
  assert.equal(bad.statusCode, 400, 'a template without the link or code is refused');
  const put = await admin('PUT', '/admin/v1/auth/email-templates/magiclink', {
    subject: 'Sign in to Acme',
    html: '<p>Hello {{ .Email }}</p><p><a href="{{ .ConfirmationURL }}">Sign in</a> or use {{ .Token }}</p>',
    text_body: 'Sign in: {{ .ConfirmationURL }} (code {{ .Token }})',
  });
  assert.equal(put.statusCode, 200, put.body);
  const list = (await admin('GET', '/admin/v1/auth/email-templates')).json();
  assert.equal(list.templates.find((t: { kind: string }) => t.kind === 'magiclink').custom, true);
  assert.equal(list.templates.find((t: { kind: string }) => t.kind === 'signup').custom, false);

  await signup('templated@example.com');
  s.ctx.auth.mailer.outbox.length = 0;
  const otp = await req('POST', '/auth/v1/otp', {
    payload: { email: 'templated@example.com', captcha_token: 'solved' },
  });
  assert.equal(otp.statusCode, 200, otp.body);
  const mail = s.ctx.auth.mailer.outbox.at(-1)!;
  assert.equal(mail.subject, 'Sign in to Acme');
  assert.match(mail.html, /Hello templated@example\.com/);
  assert.match(mail.html, /href="http[^"]+verify\?token=[^"]+&amp;type=magiclink/);
  assert.match(mail.text, /code \d{6}/);

  const preview = await admin('POST', '/admin/v1/auth/email-templates/magiclink/preview', {
    subject: 'x',
    html: '<b>{{ .Email }}</b>',
    text_body: '{{ .Token }}',
  });
  assert.equal(preview.json().html, '<b>ada@example.com</b>');

  // Studio's preview frame: a single-use URL whose own policy allows inline styles and nothing else.
  const framed = await admin('POST', '/admin/v1/auth/email-templates/magiclink/preview', {
    subject: 'x',
    html: '<p style="color:red">{{ .Email }}</p>',
    text_body: '{{ .Token }}',
    frame: true,
  });
  const url = framed.json().frame_url as string;
  assert.match(url, /^\/admin\/v1\/auth\/email-templates\/frame\/[\w-]{32}$/);
  const page = await s.app.inject({ method: 'GET', url, remoteAddress: '127.0.0.1' });
  assert.equal(page.statusCode, 200);
  assert.equal(page.body, '<p style="color:red">ada@example.com</p>');
  assert.match(
    page.headers['content-security-policy'] as string,
    /default-src 'none'; style-src 'unsafe-inline'.*sandbox/,
  );
  assert.equal(page.headers['x-frame-options'], 'SAMEORIGIN');
  assert.equal((await s.app.inject({ method: 'GET', url, remoteAddress: '127.0.0.1' })).statusCode, 404, 'single use');

  // Hand delivery to an HTTP hook instead (configured at runtime here, as an operator would at start).
  await signup('hooked@example.com'); // another address: the email rate limit applies per person
  s.ctx.cfg.auth.hooks.sendEmail = `${extUrl}/send-email`;
  try {
    await req('POST', '/auth/v1/otp', { payload: { email: 'hooked@example.com', captcha_token: 'solved' } });
    const call = hookCalls.at(-1)!;
    const body = JSON.parse(call.body);
    assert.equal(body.user.email, 'hooked@example.com');
    assert.equal(body.email_data.email_action_type, 'magiclink');
    assert.match(body.email_data.token, /^\d{6}$/);
    const expected = createHmac('sha256', HOOK_SECRET)
      .update(`${call.headers['webhook-id']}.${call.headers['webhook-timestamp']}.${call.body}`)
      .digest('base64');
    assert.equal(call.headers['webhook-signature'], `v1,${expected}`);
  } finally {
    s.ctx.cfg.auth.hooks.sendEmail = undefined;
  }
  assert.equal((await admin('DELETE', '/admin/v1/auth/email-templates/magiclink')).statusCode, 204);
});

test('the security overview reports signing, issuers and hooks without secrets', async () => {
  const r = (await admin('GET', '/admin/v1/auth/security')).json();
  assert.equal(r.signing.mode, 'shared_secret');
  assert.deepEqual(r.third_party_issuers, [{ issuer: 'https://idp.example.com', audience: 'bauta-app' }]);
  assert.deepEqual(r.hooks, {
    custom_access_token: false,
    before_user_created: true,
    before_user_login: true,
    send_email: false,
    send_sms: false,
    password_verification_attempt: false,
    mfa_verification_attempt: false,
    captcha: 'turnstile',
  });
  assert.ok(!JSON.stringify(r).includes(HOOK_SECRET) && !JSON.stringify(r).includes('cap-secret'));
});
