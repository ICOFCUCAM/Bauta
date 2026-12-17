import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createServer as createHttp, type IncomingMessage, type Server as HttpServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { createHash, randomBytes } from 'node:crypto';
import { createLocalJWKSet, jwtVerify } from 'jose';
import { secp256k1 } from '@noble/curves/secp256k1.js';
import { ed25519 } from '@noble/curves/ed25519.js';
import { keccak_256 } from '@noble/hashes/sha3.js';
import { base58Encode, parseSignInMessage } from '../../src/auth/web3.js';
import { loadConfig, ConfigError } from '../../src/config.js';
import type { Server } from '../../src/server.js';
import { freshServer, newIp } from './helpers.js';

let s: Server;
let anon: string;
let fake: HttpServer;
let fakeUrl = '';
const seen: { path: string; auth?: string; body: string }[] = [];

const readBody = (r: IncomingMessage) =>
  new Promise<string>((ok) => {
    let b = '';
    r.on('data', (c) => (b += c));
    r.on('end', () => ok(b));
  });

before(async () => {
  // A stand-in for Zoom's and WorkOS's OAuth endpoints.
  fake = createHttp(async (req, res) => {
    const body = await readBody(req);
    seen.push({ path: req.url!, auth: req.headers.authorization, body });
    res.setHeader('content-type', 'application/json');
    if (req.url === '/zoom/token') {
      const ok = req.headers.authorization === `Basic ${Buffer.from('zoom-id:zoom-secret').toString('base64')}`;
      return res.end(JSON.stringify(ok ? { access_token: 'zoom-access' } : { error: 'invalid_client' }));
    }
    if (req.url === '/zoom/me')
      return res.end(
        JSON.stringify({ id: 'z-1', email: 'Zed@Example.com', verified: 1, display_name: 'Zed', account_id: 'acc' }),
      );
    if (req.url === '/workos/token')
      return res.end(
        JSON.stringify({
          access_token: 'w',
          profile: {
            id: 'prof_1',
            email: 'wo@corp.example',
            first_name: 'Wo',
            last_name: 'Rk',
            connection_id: 'conn_1',
          },
        }),
      );
    res.statusCode = 404;
    res.end('{}');
  });
  await new Promise<void>((ok) => fake.listen(0, '127.0.0.1', ok));
  fakeUrl = `http://127.0.0.1:${(fake.address() as AddressInfo).port}`;
  s = await freshServer('bauta_test_auth_ext', {
    SMS_PROVIDER: 'memory',
    AUTH_SMS_RATE_LIMIT: '0',
    AUTH_EMAIL_RATE_LIMIT: '0',
    AUTH_EMAIL_CONFIRM: 'false',
    AUTH_ZOOM_CLIENT_ID: 'zoom-id',
    AUTH_ZOOM_SECRET: 'zoom-secret',
    AUTH_ZOOM_AUTHORIZE_URL: `${fakeUrl}/zoom/authorize`,
    AUTH_ZOOM_TOKEN_URL: `${fakeUrl}/zoom/token`,
    AUTH_ZOOM_USERINFO_URL: `${fakeUrl}/zoom/me`,
    AUTH_WORKOS_CLIENT_ID: 'client_w',
    AUTH_WORKOS_SECRET: 'sk_w',
    AUTH_WORKOS_TOKEN_URL: `${fakeUrl}/workos/token`,
    AUTH_WORKOS_ORGANIZATION: 'org_1',
    AUTH_NOTION_CLIENT_ID: 'notion-id',
    AUTH_NOTION_SECRET: 'notion-secret',
    AUTH_MFA_PHONE_ENABLED: 'true',
    AUTH_OAUTH_SERVER_ENABLED: 'true',
    AUTH_WEB3_ETHEREUM_ENABLED: 'true',
    AUTH_WEB3_SOLANA_ENABLED: 'true',
    AUTH_OAUTH_SERVER_DYNAMIC_REGISTRATION: 'true',
    AUTH_SECURITY_NOTIFICATIONS:
      'password_changed,email_changed,mfa_factor_enrolled,mfa_factor_unenrolled,identity_unlinked',
  });
  anon = await s.ctx.jwt.anonKey;
  await s.ctx.db.query(`
    CREATE TABLE public.sms_sent (phone text, otp text, message text);
    CREATE FUNCTION public.send_sms(event jsonb) RETURNS jsonb LANGUAGE sql AS $$
      INSERT INTO public.sms_sent VALUES (event->'user'->>'phone', event->'sms'->>'otp', event->'sms'->>'message');
      SELECT '{}'::jsonb;
    $$;
    CREATE TABLE public.attempts (user_id uuid, valid boolean, kind text);
    CREATE FUNCTION public.password_attempt(event jsonb) RETURNS jsonb LANGUAGE plpgsql AS $$
    DECLARE failures int;
    BEGIN
      SELECT count(*) INTO failures FROM public.attempts
       WHERE user_id = (event->>'user_id')::uuid AND kind = 'password' AND NOT valid;
      INSERT INTO public.attempts VALUES ((event->>'user_id')::uuid, (event->>'valid')::boolean, 'password');
      IF failures >= 2 THEN
        RETURN jsonb_build_object('decision', 'reject', 'message', 'Too many wrong passwords: reset yours',
                                  'should_logout_user', true);
      END IF;
      RETURN jsonb_build_object('decision', 'continue');
    END $$;
    CREATE FUNCTION public.mfa_attempt(event jsonb) RETURNS jsonb LANGUAGE plpgsql AS $$
    BEGIN
      INSERT INTO public.attempts VALUES ((event->>'user_id')::uuid, (event->>'valid')::boolean, event->>'factor_type');
      RETURN jsonb_build_object('decision', 'continue');
    END $$;
  `);
});

after(async () => {
  await s.close();
  fake.close();
  for (const k of Object.keys(process.env))
    if (/^AUTH_(ZOOM|WORKOS|NOTION|MFA_PHONE|SECURITY_NOTIFICATIONS|OAUTH_SERVER|WEB3)/.test(k)) delete process.env[k];
  for (const k of ['SMS_PROVIDER', 'AUTH_SMS_RATE_LIMIT', 'AUTH_EMAIL_RATE_LIMIT', 'AUTH_EMAIL_CONFIRM'])
    delete process.env[k];
});

const req = (method: string, url: string, opts: { payload?: object; token?: string } = {}) =>
  s.app.inject({
    method: method as 'GET',
    url,
    payload: opts.payload,
    remoteAddress: newIp(),
    headers: { apikey: anon, ...(opts.token && { authorization: `Bearer ${opts.token}` }) },
  });
const claimsOf = (jwt: string) => JSON.parse(Buffer.from(jwt.split('.')[1], 'base64url').toString());
const mails = (to: string) => s.ctx.auth.mailer.outbox.filter((m) => m.to === to);
const settle = () => new Promise((r) => setTimeout(r, 50));

async function signup(email: string, password = 'correct horse battery staple') {
  const r = await req('POST', '/auth/v1/signup', { payload: { email, password } });
  assert.equal(r.statusCode, 200, r.body);
  return r.json() as { access_token: string; refresh_token: string; user: { id: string } };
}

test('providers: Zoom signs in with HTTP Basic at the token endpoint; Notion and WorkOS get their parameters', async () => {
  const start = await req('GET', '/auth/v1/authorize?provider=zoom&redirect_to=http://localhost:3000/cb');
  assert.equal(start.statusCode, 302);
  const to = new URL(start.headers.location as string);
  assert.equal(to.origin + to.pathname, `${fakeUrl}/zoom/authorize`);
  assert.equal(to.searchParams.get('scope'), 'user:read:user');
  assert.equal(to.searchParams.get('code_challenge_method'), 'S256');

  const back = await req('GET', `/auth/v1/callback?state=${to.searchParams.get('state')}&code=abc`);
  assert.equal(back.statusCode, 303, back.body);
  const frag = new URLSearchParams(String(back.headers.location).split('#')[1]);
  assert.ok(frag.get('access_token'), String(back.headers.location));
  const tokenCall = seen.find((x) => x.path === '/zoom/token')!;
  assert.doesNotMatch(tokenCall.body, /client_secret/, 'the secret goes in the Authorization header only');
  const claims = claimsOf(frag.get('access_token')!);
  assert.equal(claims.email, 'zed@example.com');
  assert.deepEqual(claims.app_metadata.providers, ['email', 'zoom']);

  const notion = new URL((await req('GET', '/auth/v1/authorize?provider=notion')).headers.location as string);
  assert.equal(notion.searchParams.get('owner'), 'user');
  assert.equal(notion.searchParams.has('scope'), false, 'no empty scope parameter');

  const w = await req('GET', '/auth/v1/authorize?provider=workos&connection=conn_1&evil=%3Cx%3E');
  const wo = new URL(w.headers.location as string);
  assert.equal(wo.searchParams.get('organization'), 'org_1');
  assert.equal(wo.searchParams.get('connection'), 'conn_1');
  assert.equal(wo.searchParams.has('evil'), false);
  const wb = await req('GET', `/auth/v1/callback?state=${wo.searchParams.get('state')}&code=c`);
  const wf = new URLSearchParams(String(wb.headers.location).split('#')[1]);
  assert.equal(claimsOf(wf.get('access_token')!).email, 'wo@corp.example');

  // X is accepted under its new name; Keycloak can't start without its realm URL.
  assert.equal((await req('GET', '/auth/v1/authorize?provider=x')).json().code, 'provider_disabled');
  assert.throws(
    () => loadConfig({ ...process.env, AUTH_KEYCLOAK_CLIENT_ID: 'k', AUTH_KEYCLOAK_SECRET: 'k' }),
    (e: unknown) => e instanceof ConfigError && e.problems.some((p) => p.includes('AUTH_KEYCLOAK_ISSUER')),
  );
});

test('password verification hook: sees every attempt and can refuse and sign the user out', async () => {
  s.ctx.cfg.auth.hooks.passwordVerification = 'public.password_attempt';
  try {
    const u = await signup('pat@example.com');
    const login = (password: string) =>
      req('POST', '/auth/v1/token?grant_type=password', { payload: { email: 'pat@example.com', password } });
    assert.equal((await login('wrong password one')).json().code, 'invalid_credentials');
    assert.equal((await login('wrong password two')).json().code, 'invalid_credentials');
    const right = await login('correct horse battery staple');
    assert.equal(right.statusCode, 400);
    assert.equal(right.json().message, 'Too many wrong passwords: reset yours');
    const live = await s.ctx.db.query(
      `SELECT count(*)::int AS n FROM auth.refresh_tokens WHERE user_id = $1 AND NOT revoked`,
      [u.user.id],
    );
    assert.equal(live.rows[0].n, 0, 'every session was ended');
    const a = await s.ctx.db.query(`SELECT valid FROM public.attempts WHERE user_id = $1 ORDER BY ctid`, [u.user.id]);
    assert.deepEqual(
      a.rows.map((r) => r.valid),
      [false, false, true],
    );
  } finally {
    s.ctx.cfg.auth.hooks.passwordVerification = undefined;
  }
});

test('phone MFA: enrol, code by the send-SMS hook, verify to aal2; the MFA hook sees it; notices are emailed', async () => {
  s.ctx.cfg.auth.hooks.sendSms = 'public.send_sms';
  s.ctx.cfg.auth.hooks.mfaVerification = 'public.mfa_attempt';
  try {
    const u = await signup('pm@example.com');
    const enrol = await req('POST', '/auth/v1/factors', {
      token: u.access_token,
      payload: { factor_type: 'phone', phone: '+1 415 555 0199' },
    });
    assert.equal(enrol.statusCode, 200, enrol.body);
    assert.equal(enrol.json().phone, '+14155550199');
    const factor = enrol.json().id;
    const ch = await req('POST', `/auth/v1/factors/${factor}/challenge`, { token: u.access_token, payload: {} });
    assert.equal(ch.statusCode, 200, ch.body);
    assert.equal(ch.json().type, 'phone');
    const sent = (await s.ctx.db.query(`SELECT * FROM public.sms_sent WHERE phone = '+14155550199'`)).rows;
    assert.equal(sent.length, 1, 'delivered by the hook, not the provider');
    assert.equal(s.ctx.auth.sms.outbox.length, 0);

    const bad = await req('POST', `/auth/v1/factors/${factor}/verify`, {
      token: u.access_token,
      payload: { challenge_id: ch.json().id, code: sent[0].otp === '000000' ? '111111' : '000000' },
    });
    assert.equal(bad.json().code, 'mfa_verification_failed');
    const ok = await req('POST', `/auth/v1/factors/${factor}/verify`, {
      token: u.access_token,
      payload: { challenge_id: ch.json().id, code: sent[0].otp },
    });
    assert.equal(ok.statusCode, 200, ok.body);
    const c = claimsOf(ok.json().access_token);
    assert.equal(c.aal, 'aal2');
    assert.equal(c.amr.at(-1).method, 'mfa/phone');
    const hookSaw = await s.ctx.db.query(
      `SELECT valid FROM public.attempts WHERE user_id = $1 AND kind = 'phone' ORDER BY ctid`,
      [u.user.id],
    );
    assert.deepEqual(
      hookSaw.rows.map((r) => r.valid),
      [false, true],
    );
    await settle();
    assert.ok(mails('pm@example.com').some((m) => /verification method was added/.test(m.subject)));
    // A used code doesn't work again.
    const again = await req('POST', `/auth/v1/factors/${factor}/verify`, {
      token: ok.json().access_token,
      payload: { challenge_id: ch.json().id, code: sent[0].otp },
    });
    assert.equal(again.json().code, 'mfa_challenge_expired');
    const del = await req('DELETE', `/auth/v1/factors/${factor}`, { token: ok.json().access_token });
    assert.equal(del.statusCode, 204);
    await settle();
    assert.ok(mails('pm@example.com').some((m) => /verification method was removed/.test(m.subject)));
  } finally {
    s.ctx.cfg.auth.hooks.sendSms = undefined;
    s.ctx.cfg.auth.hooks.mfaVerification = undefined;
  }
});

test('secure password change: an old sign-in needs a reauthentication code; the change is emailed', async () => {
  s.ctx.cfg.auth.securePasswordChange = true;
  try {
    const u = await signup('re@example.com');
    const fresh = await req('PUT', '/auth/v1/user', {
      token: u.access_token,
      payload: { password: 'another good passphrase 1' },
    });
    assert.equal(fresh.statusCode, 200, 'a recent sign-in may change it directly');

    // The same session, signed in two days ago.
    const claims = claimsOf(u.access_token);
    const old = await s.ctx.jwt.signClaims({
      ...claims,
      amr: [{ method: 'password', timestamp: Math.floor(Date.now() / 1000) - 2 * 86_400 }],
    });
    const refused = await req('PUT', '/auth/v1/user', { token: old, payload: { password: 'third good passphrase 2' } });
    assert.equal(refused.json().code, 'reauthentication_needed');
    assert.equal((await req('POST', '/auth/v1/reauthenticate', { token: old })).statusCode, 200);
    const mail = mails('re@example.com').at(-1)!;
    assert.match(mail.subject, /Confirm it’s you/);
    assert.doesNotMatch(mail.text, /verify\?/, 'a code, no link');
    const code = /(\d{6})/.exec(mail.text)![1];
    const wrong = await req('PUT', '/auth/v1/user', {
      token: old,
      payload: { password: 'third good passphrase 2', nonce: code === '000000' ? '111111' : '000000' },
    });
    assert.equal(wrong.json().code, 'reauthentication_not_valid');
    const done = await req('PUT', '/auth/v1/user', {
      token: old,
      payload: { password: 'third good passphrase 2', nonce: code },
    });
    assert.equal(done.statusCode, 200, done.body);
    await settle();
    assert.ok(mails('re@example.com').some((m) => m.subject === 'Your password was changed'));
  } finally {
    s.ctx.cfg.auth.securePasswordChange = false;
  }
});

test('security notices: an email change is told to the old address; templates can replace the text', async () => {
  const u = await signup('old@example.com');
  const tpl = await s.app.inject({
    method: 'PUT',
    url: '/admin/v1/auth/email-templates/email_changed_notification',
    headers: { apikey: await s.ctx.jwt.serviceKey, authorization: `Bearer ${await s.ctx.jwt.serviceKey}` },
    payload: {
      subject: 'Heads up',
      html: '<p>{{ .OldEmail }} was replaced</p>',
      text_body: '{{ .OldEmail }} was replaced',
    },
  });
  assert.equal(tpl.statusCode, 200, tpl.body);
  const r = await req('PUT', '/auth/v1/user', { token: u.access_token, payload: { email: 'new@example.com' } });
  assert.equal(r.statusCode, 200, r.body);
  await settle();
  const notice = mails('old@example.com').find((m) => m.subject === 'Heads up');
  assert.ok(notice, 'sent to the old address');
  assert.equal(notice.text, 'old@example.com was replaced');
  assert.equal(mails('new@example.com').length, 0);
});

test('OAuth server: an app signs a user in with PKCE, gets an ID token, refreshes, and loses access when revoked', async () => {
  const service = await s.ctx.jwt.serviceKey;
  const admin = (method: string, url: string, payload?: object) =>
    s.app.inject({
      method: method as 'GET',
      url,
      payload,
      headers: { apikey: service, authorization: `Bearer ${service}` },
    });

  // Without an asymmetric signing key, openid isn't offered.
  const disc0 = (await req('GET', '/auth/v1/.well-known/openid-configuration')).json();
  assert.equal(disc0.issuer, `${s.ctx.cfg.auth.externalUrl}/auth/v1`);
  assert.ok(!disc0.scopes_supported.includes('openid'));
  const key = (
    await s.app.inject({
      method: 'POST',
      url: '/admin/v1/auth/signing-keys',
      payload: { algorithm: 'ES256' },
      headers: { apikey: service, authorization: `Bearer ${service}` },
    })
  ).json();
  await admin('POST', `/admin/v1/auth/signing-keys/${key.kid}/activate`);
  const disc = (await req('GET', '/auth/v1/.well-known/openid-configuration')).json();
  assert.deepEqual(disc.id_token_signing_alg_values_supported, ['ES256']);
  assert.ok(disc.registration_endpoint.endsWith('/oauth/clients/register'));

  // Bad redirect URIs are refused when registering.
  const bad = await admin('POST', '/auth/v1/admin/oauth/clients', {
    client_name: 'Bad',
    redirect_uris: ['http://evil.example/cb'],
  });
  assert.equal(bad.json().code, 'invalid_redirect_uri');
  const created = await admin('POST', '/auth/v1/admin/oauth/clients', {
    client_name: 'Notes app',
    redirect_uris: ['https://notes.example/callback'],
  });
  assert.equal(created.statusCode, 201, created.body);
  const app = created.json();
  assert.match(app.client_secret, /^bauta_cs_/);
  assert.equal((await admin('GET', '/auth/v1/admin/oauth/clients')).json().clients[0].client_secret, undefined);

  const verifier = randomBytes(32).toString('base64url');
  const challenge = createHash('sha256').update(verifier).digest('base64url');
  const authorizeUrl = (extra: Record<string, string> = {}) =>
    '/auth/v1/oauth/authorize?' +
    new URLSearchParams({
      response_type: 'code',
      client_id: app.client_id,
      redirect_uri: 'https://notes.example/callback',
      scope: 'openid email profile',
      state: 'st-1',
      nonce: 'n-1',
      code_challenge: challenge,
      code_challenge_method: 'S256',
      ...extra,
    });

  // An unregistered redirect is never followed; a missing PKCE challenge goes back to the app.
  const foreign = await req('GET', authorizeUrl({ redirect_uri: 'https://evil.example/cb' }));
  assert.equal(foreign.statusCode, 400);
  const noPkce = await req('GET', authorizeUrl({ code_challenge: '' }));
  assert.match(noPkce.headers.location as string, /^https:\/\/notes\.example\/callback\?error=invalid_request/);

  const start = await req('GET', authorizeUrl());
  assert.equal(start.statusCode, 302);
  const consentUrl = new URL(start.headers.location as string);
  assert.equal(consentUrl.pathname, '/oauth/consent');
  const authId = consentUrl.searchParams.get('authorization_id')!;

  const u = await signup('oauth-user@example.com');
  await s.ctx.db.query(`UPDATE auth.users SET user_metadata = '{"full_name": "Ada"}' WHERE id = $1`, [u.user.id]);
  const details = await req('GET', `/auth/v1/oauth/authorizations/${authId}`, { token: u.access_token });
  assert.equal(details.statusCode, 200, details.body);
  assert.equal(details.json().client.client_name, 'Notes app');
  assert.equal(details.json().scope, 'openid email profile');
  // Another user can't take over the request.
  const other = await signup('oauth-other@example.com');
  assert.equal(
    (await req('GET', `/auth/v1/oauth/authorizations/${authId}`, { token: other.access_token })).statusCode,
    404,
  );

  const approved = await req('POST', `/auth/v1/oauth/authorizations/${authId}/consent`, {
    token: u.access_token,
    payload: { action: 'approve' },
  });
  const back = new URL(approved.json().redirect_url);
  assert.equal(back.origin + back.pathname, 'https://notes.example/callback');
  assert.equal(back.searchParams.get('state'), 'st-1');
  const code = back.searchParams.get('code')!;

  const tokenReq = (form: Record<string, string>, basic = true) =>
    s.app.inject({
      method: 'POST',
      url: '/auth/v1/oauth/token',
      headers: {
        'content-type': 'application/x-www-form-urlencoded',
        ...(basic && {
          authorization: `Basic ${Buffer.from(`${app.client_id}:${app.client_secret}`).toString('base64')}`,
        }),
      },
      payload: new URLSearchParams(form).toString(),
    });
  const wrongVerifier = await tokenReq({ grant_type: 'authorization_code', code, code_verifier: 'x'.repeat(43) });
  assert.equal(wrongVerifier.json().error, 'invalid_grant');
  // The code was spent by the failed attempt: it can't be retried.
  const spent = await tokenReq({ grant_type: 'authorization_code', code, code_verifier: verifier });
  assert.equal(spent.json().error, 'invalid_grant');

  // Second round: the consent is remembered, so the user goes straight back to the app.
  const again = new URL((await req('GET', authorizeUrl({ state: 'st-2' }))).headers.location as string);
  const auto = await req('GET', `/auth/v1/oauth/authorizations/${again.searchParams.get('authorization_id')}`, {
    token: u.access_token,
  });
  const code2 = new URL(auto.json().redirect_url).searchParams.get('code')!;
  assert.equal(
    (await tokenReq({ grant_type: 'authorization_code', code: code2, code_verifier: verifier }, false)).statusCode,
    401,
  );
  const tok = await tokenReq({ grant_type: 'authorization_code', code: code2, code_verifier: verifier });
  assert.equal(tok.statusCode, 200, tok.body);
  const t = tok.json();
  assert.equal(t.token_type, 'Bearer');
  assert.equal(t.scope, 'openid email profile');
  const access = claimsOf(t.access_token);
  assert.equal(access.client_id, app.client_id);
  assert.equal(access.sub, u.user.id);

  const jwks = createLocalJWKSet((await req('GET', '/auth/v1/.well-known/jwks.json')).json());
  const id = await jwtVerify(t.id_token, jwks, { issuer: disc.issuer, audience: app.client_id });
  assert.equal(id.payload.nonce, 'n-1');
  assert.equal(id.payload.email, 'oauth-user@example.com');
  assert.equal(id.payload.name, 'Ada');

  // The app's token reads data, but can't manage the account or approve other apps.
  const takeover = await req('PUT', '/auth/v1/user', {
    token: t.access_token,
    payload: { password: 'app chose this 1' },
  });
  assert.equal(takeover.statusCode, 403);
  assert.equal(takeover.json().code, 'oauth_app_token_not_allowed');
  assert.equal((await req('GET', '/auth/v1/user/oauth/grants', { token: t.access_token })).statusCode, 403);
  const info = await req('GET', '/auth/v1/oauth/userinfo', { token: t.access_token });
  assert.deepEqual(info.json(), { sub: u.user.id, email: 'oauth-user@example.com', email_verified: true, name: 'Ada' });

  // The app's refresh token works only at the OAuth token endpoint, for this app.
  const viaUserEndpoint = await req('POST', '/auth/v1/token?grant_type=refresh_token', {
    payload: { refresh_token: t.refresh_token },
  });
  assert.equal(viaUserEndpoint.statusCode, 401);
  const refreshed = await tokenReq({ grant_type: 'refresh_token', refresh_token: t.refresh_token });
  assert.equal(refreshed.statusCode, 200, refreshed.body);
  assert.equal(claimsOf(refreshed.json().access_token).client_id, app.client_id);
  // The user's own sign-in refresh token isn't accepted from the app.
  assert.equal(
    (await tokenReq({ grant_type: 'refresh_token', refresh_token: u.refresh_token })).json().error,
    'invalid_grant',
  );

  // The user sees and revokes the grant: the app's session ends.
  const grants = (await req('GET', '/auth/v1/user/oauth/grants', { token: u.access_token })).json();
  assert.equal(grants[0].client.client_name, 'Notes app');
  assert.equal(
    (await req('DELETE', `/auth/v1/user/oauth/grants?client_id=${app.client_id}`, { token: u.access_token }))
      .statusCode,
    204,
  );
  assert.equal(
    (await tokenReq({ grant_type: 'refresh_token', refresh_token: refreshed.json().refresh_token })).json().error,
    'invalid_grant',
  );

  // Deny goes back to the app with access_denied.
  const third = new URL((await req('GET', authorizeUrl({ state: 'st-3' }))).headers.location as string);
  const denied = await req(
    'POST',
    `/auth/v1/oauth/authorizations/${third.searchParams.get('authorization_id')}/consent`,
    {
      token: u.access_token,
      payload: { action: 'deny' },
    },
  );
  assert.equal(new URL(denied.json().redirect_url).searchParams.get('error'), 'access_denied');

  // Dynamic registration: a public app (PKCE, no secret).
  const reg = await req('POST', '/auth/v1/oauth/clients/register', {
    payload: { client_name: 'CLI', redirect_uris: ['http://127.0.0.1:8976/cb'], token_endpoint_auth_method: 'none' },
  });
  assert.equal(reg.statusCode, 201, reg.body);
  assert.equal(reg.json().client_type, 'public');
  assert.equal(reg.json().client_secret, undefined);

  // Secrets can be regenerated; deleting the app removes it.
  const regen = await admin('POST', `/auth/v1/admin/oauth/clients/${app.client_id}/regenerate_secret`);
  assert.notEqual(regen.json().client_secret, app.client_secret);
  assert.equal((await admin('DELETE', `/auth/v1/admin/oauth/clients/${app.client_id}`)).statusCode, 204);
  assert.equal((await req('GET', authorizeUrl())).statusCode, 400);
});

test('Web3: Sign-In with Ethereum and Solana; replays, other sites and wrong signers are refused', async () => {
  const site = new URL(s.ctx.cfg.auth.siteUrl);
  const siwx = (
    chain: 'Ethereum' | 'Solana',
    address: string,
    o: { uri?: string; issued?: Date; nonce?: string } = {},
  ) =>
    [
      `${new URL(o.uri ?? site.href).host} wants you to sign in with your ${chain} account:`,
      address,
      '',
      'Sign in to the notes app.',
      '',
      `URI: ${o.uri ?? site.href}`,
      'Version: 1',
      ...(chain === 'Ethereum' ? ['Chain ID: 1'] : []),
      `Nonce: ${o.nonce ?? randomBytes(8).toString('hex')}`,
      `Issued At: ${(o.issued ?? new Date()).toISOString()}`,
    ].join('\n');
  assert.equal(parseSignInMessage(siwx('Ethereum', '0xabc')).statement, 'Sign in to the notes app.');

  // Ethereum: EIP-191 personal_sign over the message, signature r || s || v.
  const ethKey = secp256k1.utils.randomSecretKey();
  const ethPub = secp256k1.getPublicKey(ethKey, false);
  const ethAddress = `0x${Buffer.from(keccak_256(ethPub.subarray(1)).subarray(12)).toString('hex')}`;
  const ethSign = (message: string) => {
    const msg = Buffer.from(message);
    const digest = keccak_256(Buffer.concat([Buffer.from(`\x19Ethereum Signed Message:\n${msg.length}`), msg]));
    const sig = secp256k1.sign(digest, ethKey, { prehash: false, format: 'recovered' });
    return `0x${Buffer.from([...sig.subarray(1), sig[0] + 27]).toString('hex')}`;
  };
  const web3 = (payload: object) => req('POST', '/auth/v1/token?grant_type=web3', { payload });

  const message = siwx('Ethereum', ethAddress);
  const signed = await web3({ chain: 'ethereum', message, signature: ethSign(message) });
  assert.equal(signed.statusCode, 200, signed.body);
  const user = signed.json().user;
  assert.equal(user.email, null);
  assert.equal(claimsOf(signed.json().access_token).app_metadata.provider, 'web3');
  const identity = (
    await s.ctx.db.query(`SELECT provider_id, identity_data FROM auth.identities WHERE user_id = $1`, [user.id])
  ).rows[0];
  assert.equal(identity.provider_id, `ethereum:${ethAddress}`);
  assert.equal(identity.identity_data.chain_id, 1);

  // The same message can't sign in twice.
  assert.equal(
    (await web3({ chain: 'ethereum', message, signature: ethSign(message) })).json().code,
    'web3_message_reused',
  );
  // A fresh message signs in to the same account.
  const again = siwx('Ethereum', ethAddress.toUpperCase().replace('0X', '0x'));
  const second = await web3({ chain: 'ethereum', message: again, signature: ethSign(again) });
  assert.equal(second.json().user.id, user.id);

  // Someone else's key, another site, or an old message.
  const other = siwx('Ethereum', '0x' + '1'.repeat(40));
  assert.equal(
    (await web3({ chain: 'ethereum', message: other, signature: ethSign(other) })).json().code,
    'web3_invalid_signature',
  );
  const elsewhere = siwx('Ethereum', ethAddress, { uri: 'https://phish.example/' });
  assert.equal(
    (await web3({ chain: 'ethereum', message: elsewhere, signature: ethSign(elsewhere) })).json().code,
    'web3_invalid_message',
  );
  const stale = siwx('Ethereum', ethAddress, { issued: new Date(Date.now() - 3_600_000) });
  assert.equal(
    (await web3({ chain: 'ethereum', message: stale, signature: ethSign(stale) })).json().code,
    'web3_invalid_message',
  );
  // The chain in the request must match the message.
  const solFor = siwx('Ethereum', ethAddress);
  assert.equal(
    (await web3({ chain: 'solana', message: solFor, signature: ethSign(solFor) })).json().code,
    'web3_invalid_message',
  );

  // Solana: ed25519 over the message bytes; base58 address, base58 or base64 signature.
  const solKey = ed25519.utils.randomSecretKey();
  const solAddress = base58Encode(ed25519.getPublicKey(solKey));
  const solMessage = siwx('Solana', solAddress);
  const solSig = ed25519.sign(Buffer.from(solMessage), solKey);
  const sol = await web3({ chain: 'solana', message: solMessage, signature: base58Encode(solSig) });
  assert.equal(sol.statusCode, 200, sol.body);
  assert.notEqual(sol.json().user.id, user.id);
  const sol2 = siwx('Solana', solAddress);
  const viaBase64 = await web3({
    chain: 'solana',
    message: sol2,
    signature: Buffer.from(ed25519.sign(Buffer.from(sol2), solKey)).toString('base64'),
  });
  assert.equal(viaBase64.json().user.id, sol.json().user.id);
  const forged = siwx('Solana', solAddress);
  assert.equal(
    (
      await web3({
        chain: 'solana',
        message: forged,
        signature: base58Encode(ed25519.sign(Buffer.from(forged + ' '), solKey)),
      })
    ).json().code,
    'web3_invalid_signature',
  );

  // Turned off: refused.
  s.ctx.cfg.auth.web3.solana = false;
  try {
    const off = siwx('Solana', solAddress);
    assert.equal(
      (
        await web3({ chain: 'solana', message: off, signature: base58Encode(ed25519.sign(Buffer.from(off), solKey)) })
      ).json().code,
      'web3_provider_disabled',
    );
  } finally {
    s.ctx.cfg.auth.web3.solana = true;
  }
});
