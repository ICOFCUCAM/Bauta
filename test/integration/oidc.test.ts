import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync } from 'node:crypto';
import { createServer as createHttp, type Server as HttpServer } from 'node:http';
import { importSPKI, jwtVerify, type JWTPayload } from 'jose';
import type { Server } from '../../src/server.js';
import { FakeIdp, type SignOpts } from './fake-idp.js';
import { freshServer, newIp } from './helpers.js';

let s: Server;
let anon: string;
let service: string;
let idp: FakeIdp;
let discord: HttpServer;
let discordUser: Record<string, unknown> = {};
const apple = generateKeyPairSync('ec', { namedCurve: 'P-256' });
const ENV: Record<string, string> = {};

before(async () => {
  idp = await new FakeIdp().start();
  discord = createHttp((req, res) => {
    res.setHeader('content-type', 'application/json');
    if (req.url === '/api/oauth2/token') return res.end(JSON.stringify({ access_token: 'dc-token' }));
    if (req.url === '/api/users/@me') return res.end(JSON.stringify(discordUser));
    res.statusCode = 404;
    res.end('{}');
  });
  await new Promise<void>((r) => discord.listen(0, '127.0.0.1', () => r()));
  const dc = `http://127.0.0.1:${(discord.address() as { port: number }).port}`;
  Object.assign(ENV, {
    SITE_URL: 'https://app.example.com',
    AUTH_EMAIL_CONFIRM: 'true',
    AUTH_OIDC_PROVIDERS: 'corp',
    AUTH_OIDC_CORP_ISSUER: idp.issuer('corp'),
    AUTH_OIDC_CORP_CLIENT_ID: 'corp-client',
    AUTH_OIDC_CORP_SECRET: 'corp-secret',
    AUTH_OIDC_CORP_NAME: 'Corp SSO',
    AUTH_APPLE_CLIENT_ID: 'com.example.web',
    AUTH_APPLE_TEAM_ID: 'TEAM123456',
    AUTH_APPLE_KEY_ID: 'KEY1234567',
    AUTH_APPLE_PRIVATE_KEY: apple.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
    AUTH_APPLE_ISSUER: idp.issuer('apple'),
    AUTH_AZURE_CLIENT_ID: 'az-client',
    AUTH_AZURE_SECRET: 'az-secret',
    AUTH_AZURE_ISSUER: idp.issuer('azure'),
    AUTH_SLACK_CLIENT_ID: 'sl-client',
    AUTH_SLACK_SECRET: 'sl-secret',
    AUTH_SLACK_ISSUER: idp.issuer('slack'),
    AUTH_GOOGLE_CLIENT_ID: 'g-web',
    AUTH_GOOGLE_SECRET: 'g-secret',
    AUTH_GOOGLE_ISSUER: idp.issuer('google'),
    AUTH_GOOGLE_EXTRA_CLIENT_IDS: 'g-ios,g-android',
    AUTH_DISCORD_CLIENT_ID: 'dc-client',
    AUTH_DISCORD_SECRET: 'dc-secret',
    AUTH_DISCORD_AUTHORIZE_URL: `${dc}/oauth2/authorize`,
    AUTH_DISCORD_TOKEN_URL: `${dc}/api/oauth2/token`,
    AUTH_DISCORD_USERINFO_URL: `${dc}/api/users/@me`,
  });
  s = await freshServer('stopalava_test_oidc', ENV);
  anon = await s.ctx.jwt.anonKey;
  service = await s.ctx.jwt.serviceKey;
});

after(async () => {
  await s.close();
  idp.stop();
  discord.close();
  for (const k of Object.keys(ENV)) delete process.env[k];
});

const claimsOf = (jwt: string) => JSON.parse(Buffer.from(jwt.split('.')[1], 'base64url').toString());
const CLIENT: Record<string, string> = {
  corp: 'corp-client',
  apple: 'com.example.web',
  azure: 'az-client',
  slack: 'sl-client',
  google: 'g-web',
};

/**
 * Simulate the browser: /authorize -> the provider approves with these claims -> /callback.
 * `tamper` lets a test change what the provider signs (to imitate attacks).
 */
async function signIn(
  provider: string,
  claims: JWTPayload,
  opts: { sign?: SignOpts; tamper?: (c: JWTPayload) => JWTPayload; post?: Record<string, string> } = {},
) {
  const start = await s.app.inject({
    url: `/auth/v1/authorize?provider=${provider}&redirect_to=https://app.example.com/after`,
    remoteAddress: newIp(),
  });
  assert.equal(start.statusCode, 302, start.body);
  const toProvider = new URL(start.headers.location as string);
  const name = toProvider.pathname.split('/')[1];
  const nonce = toProvider.searchParams.get('nonce')!;
  const state = toProvider.searchParams.get('state')!;
  const signed = { aud: CLIENT[name], nonce, ...claims };
  const code = idp.approve(name, opts.tamper ? opts.tamper(signed) : signed, opts.sign);
  const back = opts.post
    ? await s.app.inject({
        method: 'POST',
        url: '/auth/v1/callback',
        payload: new URLSearchParams({ code, state, ...opts.post }).toString(),
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        remoteAddress: newIp(),
      })
    : await s.app.inject({ url: `/auth/v1/callback?${new URLSearchParams({ code, state })}`, remoteAddress: newIp() });
  assert.equal(back.statusCode, 303, back.body);
  const to = new URL(back.headers.location as string);
  return { toProvider, fragment: new URLSearchParams(to.hash.slice(1)) };
}

test('a custom OpenID Connect provider (e.g. Keycloak, Okta): discovery, nonce, signed ID token', async () => {
  const { toProvider, fragment } = await signIn('corp', {
    sub: 'corp-1',
    email: 'Ada@Corp.example',
    email_verified: true,
    name: 'Ada Lovelace',
  });
  assert.equal(toProvider.origin + toProvider.pathname, `${idp.issuer('corp')}/authorize`);
  assert.equal(toProvider.searchParams.get('scope'), 'openid email profile');
  assert.equal(toProvider.searchParams.get('code_challenge_method'), 'S256');
  assert.ok((toProvider.searchParams.get('nonce') ?? '').length >= 32);
  const tokenReq = idp.tokenRequests.at(-1)!.form;
  assert.equal(tokenReq.get('client_secret'), 'corp-secret');
  assert.ok(tokenReq.get('code_verifier'));

  assert.equal(fragment.get('error'), null, fragment.get('error_description') ?? '');
  const c = claimsOf(fragment.get('access_token')!);
  assert.equal(c.email, 'ada@corp.example');
  assert.deepEqual(c.app_metadata.providers, ['email', 'corp']);
  const me = await s.app.inject({
    url: '/auth/v1/user',
    headers: { apikey: anon, authorization: `Bearer ${fragment.get('access_token')}` },
  });
  assert.ok(me.json().email_confirmed_at, 'a verified email from the provider counts as confirmed');
  assert.equal(me.json().user_metadata.full_name, 'Ada Lovelace');
});

test('forged, replayed or misdirected ID tokens are rejected', async () => {
  const base = { sub: 'corp-2', email: 'bob@corp.example', email_verified: true };
  const cases: [string, Parameters<typeof signIn>[2]][] = [
    ['signed with a key the provider never published', { sign: { forged: true } }],
    ['alg: none', { sign: { alg: 'none' } }],
    ['nonce from another sign-in (injected token)', { tamper: (c) => ({ ...c, nonce: 'someone-elses-nonce' }) }],
    ['no nonce', { tamper: ({ nonce: _n, ...c }) => c }],
    ['issued for another app', { tamper: (c) => ({ ...c, aud: 'other-client' }) }],
    ['issued by another provider', { tamper: (c) => ({ ...c, iss: 'https://evil.example' }) }],
    ['expired', { sign: { iat: 1_700_000_000, exp: 1_700_000_600 } }],
    [
      'several audiences, but authorized for another party',
      { tamper: (c) => ({ ...c, aud: ['corp-client', 'other-client'], azp: 'other-client' }) },
    ],
  ];
  for (const [what, opts] of cases) {
    const { fragment } = await signIn('corp', base, opts);
    assert.equal(fragment.get('access_token'), null, what);
    assert.equal(fragment.get('error'), 'bad_id_token', `${what}: ${fragment.get('error_description')}`);
  }
  await s.ctx.sentinel.flush();
  const ev = await s.ctx.db.query(`SELECT count(*)::int AS n FROM sentinel.events WHERE kind = 'id_token_rejected'`);
  assert.equal(ev.rows[0].n, cases.length);
});

test('Sign in with Apple: form_post callback, generated client secret, first-time name', async () => {
  const { toProvider, fragment } = await signIn(
    'apple',
    { sub: 'apple-001', email: 'x7k2@privaterelay.appleid.com', email_verified: 'true', is_private_email: 'true' },
    { post: { user: JSON.stringify({ name: { firstName: 'Grace', lastName: 'Hopper' } }) } },
  );
  assert.equal(toProvider.searchParams.get('response_mode'), 'form_post');
  assert.equal(toProvider.searchParams.get('scope'), 'name email');
  assert.equal(toProvider.searchParams.get('code_challenge'), null, 'Apple does not take PKCE');
  assert.equal(fragment.get('error'), null, fragment.get('error_description') ?? '');

  // The client secret is an ES256 JWT signed with the Sign in with Apple key.
  const secret = idp.tokenRequests.at(-1)!.form.get('client_secret')!;
  const pub = await importSPKI(apple.publicKey.export({ type: 'spki', format: 'pem' }).toString(), 'ES256');
  const { payload, protectedHeader } = await jwtVerify(secret, pub, {
    issuer: 'TEAM123456',
    subject: 'com.example.web',
    audience: 'https://appleid.apple.com',
  });
  assert.equal(protectedHeader.kid, 'KEY1234567');
  assert.ok(payload.exp! - payload.iat! <= 3600);

  const me = await s.app.inject({
    url: '/auth/v1/user',
    headers: { apikey: anon, authorization: `Bearer ${fragment.get('access_token')}` },
  });
  assert.equal(me.json().user_metadata.full_name, 'Grace Hopper');
  assert.equal(me.json().email, 'x7k2@privaterelay.appleid.com');
  assert.equal(me.json().identities[0].identity_data.is_private_email, true);
});

test('Microsoft: an unverified email claim cannot take over an existing account ("nOAuth")', async () => {
  // The victim has a confirmed account.
  const r = await s.app.inject({
    method: 'POST',
    url: '/auth/v1/admin/users',
    payload: { email: 'victim@contoso.example', password: 'correct horse battery staple' },
    headers: { apikey: service },
  });
  assert.equal(r.statusCode, 200);

  // An attacker's own Entra tenant sets the victim's address on an account it controls.
  const evil = await signIn('microsoft', {
    sub: 'attacker-sub',
    tid: '11111111-1111-1111-1111-111111111111',
    email: 'victim@contoso.example',
  });
  // It signs in to an account of its own, which doesn't hold the address and isn't the victim's.
  assert.equal(evil.fragment.get('error'), null, evil.fragment.get('error_description') ?? '');
  const evilClaims = claimsOf(evil.fragment.get('access_token')!);
  assert.notEqual(evilClaims.sub, r.json().id);
  assert.notEqual(evilClaims.email, 'victim@contoso.example');

  // When Microsoft says the domain owner verified the address (xms_edov), linking is safe.
  const ok = await signIn('azure', {
    sub: 'victim-sub',
    tid: '22222222-2222-2222-2222-222222222222',
    email: 'victim@contoso.example',
    xms_edov: true,
  });
  assert.equal(ok.fragment.get('error'), null, ok.fragment.get('error_description') ?? '');
  const c = claimsOf(ok.fragment.get('access_token')!);
  assert.deepEqual(c.app_metadata.providers, ['email', 'azure']);
});

test('an unverified provider email never becomes the account email (pre-hijack by OAuth)', async () => {
  // An attacker's provider asserts the victim's address without verifying it.
  const evil = await signIn('microsoft', {
    sub: 'prehijack-sub',
    tid: '33333333-3333-3333-3333-333333333333',
    email: 'later@contoso.example',
  });
  const atk = claimsOf(evil.fragment.get('access_token')!).sub;
  const row = (await s.ctx.db.query(`SELECT email FROM auth.users WHERE id = $1`, [atk])).rows[0];
  assert.equal(row.email, null);
  // The real owner can still sign up with the address, and gets an account of their own.
  const up = await s.app.inject({
    method: 'POST',
    url: '/auth/v1/signup',
    payload: { email: 'later@contoso.example', password: 'owner passphrase 123' },
    remoteAddress: newIp(),
    headers: { apikey: await s.ctx.jwt.anonKey },
  });
  assert.equal(up.statusCode, 200, up.body);
  assert.notEqual(up.json().user.id, atk);
});

test('provider aliases (slack_oidc) and settings', async () => {
  const { fragment } = await signIn('slack_oidc', { sub: 'U123', email: 'sam@team.example', email_verified: true });
  assert.equal(fragment.get('error'), null, fragment.get('error_description') ?? '');
  assert.deepEqual(claimsOf(fragment.get('access_token')!).app_metadata.providers, ['email', 'slack']);
  // Slack's web flow doesn't take PKCE.
  assert.equal(idp.tokenRequests.at(-1)!.form.get('code_verifier'), null);

  const settings = await s.app.inject({ url: '/auth/v1/settings', headers: { apikey: anon } });
  for (const p of ['apple', 'azure', 'slack', 'google', 'discord', 'corp'])
    assert.equal(settings.json().external[p], true, p);

  const unknown = await s.app.inject({ url: '/auth/v1/authorize?provider=myspace', remoteAddress: newIp() });
  assert.equal(unknown.json().error, 'provider_disabled');
});

test('Discord: only a verified email is trusted', async () => {
  discordUser = {
    id: '42',
    username: 'deedee',
    global_name: 'Dee',
    email: 'dee@example.com',
    verified: false,
    avatar: 'abc',
  };
  const start = await s.app.inject({
    url: '/auth/v1/authorize?provider=discord&redirect_to=https://app.example.com/after',
    remoteAddress: newIp(),
  });
  const state = new URL(start.headers.location as string).searchParams.get('state')!;
  const back = await s.app.inject({ url: `/auth/v1/callback?code=c&state=${state}`, remoteAddress: newIp() });
  const fragment = new URLSearchParams(new URL(back.headers.location as string).hash.slice(1));
  assert.equal(fragment.get('error'), null, fragment.get('error_description') ?? '');
  const me = await s.app.inject({
    url: '/auth/v1/user',
    headers: { apikey: anon, authorization: `Bearer ${fragment.get('access_token')}` },
  });
  assert.equal(me.json().email_confirmed_at, null);
  assert.equal(me.json().user_metadata.avatar_url, 'https://cdn.discordapp.com/avatars/42/abc.png');
});

test('native sign-in with an ID token (iOS/Android/One Tap): audiences, nonce, one use only', async () => {
  const grant = (body: Record<string, unknown>) =>
    s.app.inject({
      method: 'POST',
      url: '/auth/v1/token?grant_type=id_token',
      payload: body,
      headers: { apikey: anon },
      remoteAddress: newIp(),
    });
  const rawNonce = 'a-random-nonce-from-the-app';
  const hashed = createHash('sha256').update(rawNonce).digest('hex');
  const token = await idp.sign(idp.issuer('google'), {
    sub: 'g-777',
    aud: 'g-ios', // the iOS app's client id
    email: 'native@example.com',
    email_verified: true,
    nonce: hashed,
  });

  assert.equal((await grant({ provider: 'google', id_token: token })).json().error, 'bad_id_token', 'nonce required');
  assert.equal((await grant({ provider: 'google', id_token: token, nonce: 'wrong' })).json().error, 'bad_id_token');

  const ok = await grant({ provider: 'google', id_token: token, nonce: rawNonce });
  assert.equal(ok.statusCode, 200, ok.body);
  assert.equal(ok.json().user.email, 'native@example.com');

  // The same token can't be used twice.
  const replay = await grant({ provider: 'google', id_token: token, nonce: rawNonce });
  assert.equal(replay.json().error, 'bad_id_token');
  assert.match(replay.json().message, /already used/);

  // A token for some other app (not one of ours) is refused.
  const foreign = await idp.sign(idp.issuer('google'), { sub: 'g-778', aud: 'someone-elses-app' });
  assert.equal((await grant({ provider: 'google', id_token: foreign })).json().error, 'bad_id_token');

  // Providers without ID tokens use the redirect flow.
  assert.equal((await grant({ provider: 'discord', id_token: token })).json().error, 'provider_not_oidc');

  await s.ctx.sentinel.flush();
  const ev = await s.ctx.db.query(`SELECT 1 FROM sentinel.events WHERE kind = 'id_token_replay'`);
  assert.equal(ev.rowCount, 1);
});

test('client: signInWithIdToken', async () => {
  const { createClient } = await import('../../packages/client/src/index.js');
  await s.app.listen({ port: 0, host: '127.0.0.1' });
  const url = `http://127.0.0.1:${(s.app.server.address() as { port: number }).port}`;
  const db = createClient(url, anon);
  const token = await idp.sign(idp.issuer('apple'), {
    sub: 'apple-ios-1',
    aud: 'com.example.web',
    email: 'ios@example.com',
    email_verified: 'true',
  });
  const r = await db.auth.signInWithIdToken({ provider: 'apple', token });
  assert.equal(r.error, null, r.error?.message);
  assert.equal((await db.auth.getUser()).data?.email, 'ios@example.com');
});

test('Sentinel advises on rejected ID tokens', async () => {
  const report = await s.ctx.auditor.threatReport(1);
  assert.ok(report.recommendations.some((r: string) => r.startsWith('[oidc]')));
});
