import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import type { Server } from '../../src/server.js';
import { freshServer, newIp } from './helpers.js';

let s: Server;
let anon: string;
let service: string;

before(async () => {
  s = await freshServer('bauta_test_authflows', {
    AUTH_EMAIL_CONFIRM: 'true',
    AUTH_ANONYMOUS_ENABLED: 'true',
    SITE_URL: 'https://app.example.com',
    AUTH_REDIRECT_URLS: 'myapp://callback,https://preview.example.com/*',
    AUTH_EMAIL_RATE_LIMIT: '0',
    AUTH_HOOK_CUSTOM_ACCESS_TOKEN: 'public.custom_claims',
  });
  anon = await s.ctx.jwt.anonKey;
  service = await s.ctx.jwt.serviceKey;
  await s.ctx.db.query(`
    CREATE FUNCTION public.custom_claims(event jsonb) RETURNS jsonb LANGUAGE sql AS $$
      SELECT jsonb_build_object('claims', (event->'claims') || jsonb_build_object('plan', 'pro', 'role', 'service_role'))
    $$;
  `);
});

after(async () => {
  await s.close();
  for (const k of [
    'AUTH_EMAIL_CONFIRM',
    'AUTH_ANONYMOUS_ENABLED',
    'SITE_URL',
    'AUTH_REDIRECT_URLS',
    'AUTH_EMAIL_RATE_LIMIT',
    'AUTH_HOOK_CUSTOM_ACCESS_TOKEN',
  ]) {
    delete process.env[k];
  }
});

const PW = 'flow test passphrase';
const post = (url: string, payload: object, headers: Record<string, string> = {}) =>
  s.app.inject({ method: 'POST', url, payload, remoteAddress: newIp(), headers: { apikey: anon, ...headers } });
const lastMail = (to: string) => [...s.ctx.auth.mailer.outbox].reverse().find((m) => m.to === to)!;
const linkOf = (to: string) => new URL(/https?:\/\/\S+\/auth\/v1\/verify\?\S+/.exec(lastMail(to).text)![0]);
const codeOf = (to: string) => /code: (\d{6})/.exec(lastMail(to).text)![1];
const claimsOf = (jwt: string) => JSON.parse(Buffer.from(jwt.split('.')[1], 'base64url').toString());

test('signup requires email confirmation by link; password sign-in waits for it', async () => {
  const up = await post('/auth/v1/signup', { email: 'uma@example.com', password: PW });
  assert.equal(up.statusCode, 200);
  assert.equal(up.json().session, null);
  assert.equal(up.json().user.email_confirmed_at, null);

  const early = await post('/auth/v1/token?grant_type=password', { email: 'uma@example.com', password: PW });
  assert.equal(early.json().error, 'email_not_confirmed');

  assert.match(lastMail('uma@example.com').subject, /Confirm your email/);
  const link = linkOf('uma@example.com');
  const click = await s.app.inject({ url: link.pathname + link.search, remoteAddress: newIp() });
  assert.equal(click.statusCode, 303);
  const location = new URL(click.headers.location as string);
  assert.equal(location.origin, 'https://app.example.com');
  const fragment = new URLSearchParams(location.hash.slice(1));
  assert.equal(fragment.get('type'), 'signup');
  assert.ok(fragment.get('access_token'));

  // Links are single-use.
  const again = await s.app.inject({ url: link.pathname + link.search, remoteAddress: newIp() });
  assert.match(String(again.headers.location), /#error=otp_expired/);

  const ok = await post('/auth/v1/token?grant_type=password', { email: 'uma@example.com', password: PW });
  assert.equal(ok.statusCode, 200);
});

test('pre-hijacking: a password set before the owner proved the email stops working', async () => {
  // Someone signs up with another person's address and a password of their choosing...
  const atk = 'attacker chosen passphrase';
  const up = await post('/auth/v1/signup', { email: 'victim@example.com', password: atk });
  assert.equal(up.statusCode, 200, up.body);
  // ...and later the real owner signs in with an email code.
  assert.equal((await post('/auth/v1/otp', { email: 'victim@example.com' })).statusCode, 200);
  const v = await post('/auth/v1/verify', {
    type: 'email',
    email: 'victim@example.com',
    token: codeOf('victim@example.com'),
  });
  assert.equal(v.statusCode, 200, v.body);
  assert.ok(v.json().access_token);
  const login = await post('/auth/v1/token?grant_type=password', { email: 'victim@example.com', password: atk });
  assert.equal(login.statusCode, 400, login.body);
  assert.equal(login.json().error, 'invalid_credentials');
  // The owner's own session works, and they can set a password of their own.
  const set = await s.app.inject({
    method: 'PUT',
    url: '/auth/v1/user',
    payload: { password: 'the real owner passphrase' },
    remoteAddress: newIp(),
    headers: { apikey: anon, authorization: `Bearer ${v.json().access_token}` },
  });
  assert.equal(set.statusCode, 200, set.body);

  // A signup confirmation keeps the password: the person confirming chose it.
  await post('/auth/v1/signup', { email: 'keeper@example.com', password: PW });
  const link = linkOf('keeper@example.com');
  assert.equal((await s.app.inject({ url: link.pathname + link.search, remoteAddress: newIp() })).statusCode, 303);
  assert.equal(
    (await post('/auth/v1/token?grant_type=password', { email: 'keeper@example.com', password: PW })).statusCode,
    200,
  );
});

test('custom access token hook adds claims but cannot escalate the role', async () => {
  const r = await post('/auth/v1/token?grant_type=password', { email: 'uma@example.com', password: PW });
  const claims = claimsOf(r.json().access_token);
  assert.equal(claims.plan, 'pro');
  assert.equal(claims.role, 'authenticated');
  assert.equal(claims.aal, 'aal1');
  assert.equal(claims.amr[0].method, 'password');
});

test('magic link sign-in by 6-digit code, creating the user on first use', async () => {
  assert.equal((await post('/auth/v1/otp', { email: 'vic@example.com' })).statusCode, 200);
  const code = codeOf('vic@example.com');

  const wrong = await post('/auth/v1/verify', { type: 'email', email: 'vic@example.com', token: '000000' });
  assert.equal(wrong.json().error, 'otp_expired');

  const ok = await post('/auth/v1/verify', { type: 'email', email: 'vic@example.com', token: code });
  assert.equal(ok.statusCode, 200, ok.body);
  assert.ok(ok.json().user.email_confirmed_at);
  assert.equal(claimsOf(ok.json().access_token).amr[0].method, 'otp');
});

test('a code is burned after five wrong guesses', async () => {
  await post('/auth/v1/otp', { email: 'wes@example.com' });
  const code = codeOf('wes@example.com');
  for (let i = 0; i < 5; i++) {
    await post('/auth/v1/verify', { type: 'email', email: 'wes@example.com', token: String(100000 + i) });
  }
  const late = await post('/auth/v1/verify', { type: 'email', email: 'wes@example.com', token: code });
  assert.equal(late.json().error, 'otp_expired');
});

test('the five-guess limit on a code holds under concurrent guesses', async () => {
  assert.equal((await post('/auth/v1/otp', { email: 'racer@example.com' })).statusCode, 200);
  const code = codeOf('racer@example.com');
  const wrong = String((Number(code) + 1) % 1_000_000).padStart(6, '0');
  // Twelve wrong guesses at once: each is counted, and the code burns at the fifth.
  const rs = await Promise.all(
    Array.from({ length: 12 }, () =>
      post('/auth/v1/verify', { type: 'email', email: 'racer@example.com', token: wrong }),
    ),
  );
  assert.ok(rs.every((r) => r.statusCode !== 200));
  const row = (
    await s.ctx.db.query(`SELECT attempts, used_at FROM auth.one_time_tokens WHERE email = 'racer@example.com'`)
  ).rows[0];
  assert.equal(row.attempts, 5);
  assert.ok(row.used_at, 'the code was burned');
  const late = await post('/auth/v1/verify', { type: 'email', email: 'racer@example.com', token: code });
  assert.notEqual(late.statusCode, 200);
});

test('password recovery never reveals whether an account exists', async () => {
  const unknown = await post('/auth/v1/recover', { email: 'ghost@example.com' });
  const known = await post('/auth/v1/recover', { email: 'uma@example.com' });
  assert.equal(unknown.statusCode, 200);
  assert.equal(known.statusCode, 200);
  assert.deepEqual(unknown.json(), known.json());
  assert.equal(lastMail('ghost@example.com'), undefined);

  const session = await post('/auth/v1/verify', {
    type: 'recovery',
    email: 'uma@example.com',
    token: codeOf('uma@example.com'),
  });
  const token = session.json().access_token;
  const change = await s.app.inject({
    method: 'PUT',
    url: '/auth/v1/user',
    remoteAddress: newIp(),
    headers: { apikey: anon, authorization: `Bearer ${token}` },
    payload: { password: 'a brand new passphrase' },
  });
  assert.equal(change.statusCode, 200);
  const signIn = await post('/auth/v1/token?grant_type=password', {
    email: 'uma@example.com',
    password: 'a brand new passphrase',
  });
  assert.equal(signIn.statusCode, 200);
});

test('redirects are limited to the site and the allow-list', async () => {
  await post('/auth/v1/otp', { email: 'xan@example.com', redirect_to: 'https://evil.example/steal' });
  assert.equal(linkOf('xan@example.com').searchParams.get('redirect_to'), 'https://app.example.com');
  await post('/auth/v1/otp', { email: 'yara@example.com', redirect_to: 'https://preview.example.com/pr-7' });
  assert.equal(linkOf('yara@example.com').searchParams.get('redirect_to'), 'https://preview.example.com/pr-7');
  await post('/auth/v1/otp', { email: 'zed@example.com', redirect_to: 'myapp://callback' });
  assert.equal(linkOf('zed@example.com').searchParams.get('redirect_to'), 'myapp://callback');
});

test('secure email change: the change is confirmed from both the new and the current address', async () => {
  const signIn = await post('/auth/v1/token?grant_type=password', {
    email: 'uma@example.com',
    password: 'a brand new passphrase',
  });
  const auth = { authorization: `Bearer ${signIn.json().access_token}` };
  const req = await s.app.inject({
    method: 'PUT',
    url: '/auth/v1/user',
    remoteAddress: newIp(),
    headers: { apikey: anon, ...auth },
    payload: { email: 'uma.new@example.com' },
  });
  assert.ok(req.json().email_change_sent_at);
  assert.equal(req.json().email, 'uma@example.com'); // unchanged until confirmed
  assert.match(lastMail('uma@example.com').text, /code: \d{6}/, 'the current address gets a code too');
  const half = await post('/auth/v1/verify', {
    type: 'email_change',
    email: 'uma.new@example.com',
    token: codeOf('uma.new@example.com'),
  });
  assert.equal(half.statusCode, 200, half.body);
  assert.match(half.json().msg, /other email address/);
  assert.equal(half.json().access_token, undefined);
  const still = await s.ctx.db.query(`SELECT 1 FROM auth.users WHERE email = 'uma@example.com'`);
  assert.equal(still.rowCount, 1, 'one confirmation is not enough');
  const done = await post('/auth/v1/verify', {
    type: 'email_change',
    email: 'uma@example.com',
    token: codeOf('uma@example.com'),
  });
  assert.equal(done.statusCode, 200, done.body);
  assert.equal(done.json().user.email, 'uma.new@example.com');
});

test('anonymous users can sign in, then convert to a permanent account', async () => {
  const a = await post('/auth/v1/signup', {});
  assert.equal(a.statusCode, 200, a.body);
  assert.equal(a.json().user.is_anonymous, true);
  assert.equal(claimsOf(a.json().access_token).is_anonymous, true);

  const auth = { authorization: `Bearer ${a.json().access_token}` };
  await s.app.inject({
    method: 'PUT',
    url: '/auth/v1/user',
    remoteAddress: newIp(),
    headers: { apikey: anon, ...auth },
    payload: { email: 'anon.convert@example.com' },
  });
  const done = await post('/auth/v1/verify', {
    type: 'email_change',
    email: 'anon.convert@example.com',
    token: codeOf('anon.convert@example.com'),
  });
  assert.equal(done.json().user.is_anonymous, false);
  assert.equal(done.json().user.email, 'anon.convert@example.com');
});

test('sessions can be listed and revoked individually', async () => {
  const a = (
    await post('/auth/v1/token?grant_type=password', {
      email: 'uma.new@example.com',
      password: 'a brand new passphrase',
    })
  ).json();
  const b = (
    await post(
      '/auth/v1/token?grant_type=password',
      { email: 'uma.new@example.com', password: 'a brand new passphrase' },
      { 'user-agent': 'PhoneApp/1.0' },
    )
  ).json();
  const list = await s.app.inject({
    url: '/auth/v1/sessions',
    remoteAddress: newIp(),
    headers: { apikey: anon, authorization: `Bearer ${a.access_token}` },
  });
  const sessions = list.json() as { id: string; current: boolean; user_agent: string }[];
  assert.ok(sessions.length >= 2);
  assert.equal(sessions.filter((x) => x.current).length, 1);
  const phone = sessions.find((x) => x.user_agent === 'PhoneApp/1.0')!;

  const del = await s.app.inject({
    method: 'DELETE',
    url: `/auth/v1/sessions/${phone.id}`,
    remoteAddress: newIp(),
    headers: { apikey: anon, authorization: `Bearer ${a.access_token}` },
  });
  assert.equal(del.statusCode, 204);
  const refresh = await post('/auth/v1/token?grant_type=refresh_token', { refresh_token: b.refresh_token });
  assert.equal(refresh.statusCode, 401);
});

test('admin invite and generate_link', async () => {
  const inv = await post('/auth/v1/invite', { email: 'invitee@example.com' }, { apikey: service });
  assert.equal(inv.statusCode, 200, inv.body);
  assert.match(lastMail('invitee@example.com').subject, /invited/);
  const accepted = await post('/auth/v1/verify', {
    type: 'invite',
    email: 'invitee@example.com',
    token: codeOf('invitee@example.com'),
  });
  assert.equal(accepted.statusCode, 200);

  const gen = await post(
    '/auth/v1/admin/generate_link',
    { type: 'magiclink', email: 'custom@example.com' },
    { apikey: service },
  );
  assert.match(gen.json().action_link, /\/auth\/v1\/verify\?token=/);
  assert.equal(lastMail('custom@example.com'), undefined); // not sent
  const viaLink = await post('/auth/v1/verify', {
    type: 'magiclink',
    token: new URL(gen.json().action_link).searchParams.get('token'),
  });
  assert.equal(viaLink.statusCode, 200);

  const forbidden = await post('/auth/v1/invite', { email: 'x@example.com' });
  assert.equal(forbidden.statusCode, 403);
});

test('resend never revives an abandoned email change; editing a user whose ban expired keeps their sessions', async () => {
  const { hashPassword } = await import('../../src/auth/password.js');
  await s.ctx.db.query(`INSERT INTO auth.users (email, password_hash, email_confirmed_at) VALUES ($1, $2, now())`, [
    'resender@example.com',
    await hashPassword(PW),
  ]);
  const login = await post('/auth/v1/token?grant_type=password', { email: 'resender@example.com', password: PW });
  const auth = { authorization: `Bearer ${login.json().access_token}` };
  const put = (payload: object) =>
    s.app.inject({
      method: 'PUT',
      url: '/auth/v1/user',
      payload,
      remoteAddress: newIp(),
      headers: { apikey: anon, ...auth },
    });
  // A typo, then the right address: the typo's change is replaced.
  assert.equal((await put({ email: 'resendr@example.com' })).statusCode, 200);
  assert.equal((await put({ email: 'resender2@example.com' })).statusCode, 200);
  const before = s.ctx.auth.mailer.outbox.length;
  // The owner of the typo address asks for a resend: nothing is sent, nothing can be confirmed.
  assert.equal((await post('/auth/v1/resend', { type: 'email_change', email: 'resendr@example.com' })).statusCode, 200);
  assert.equal(s.ctx.auth.mailer.outbox.length, before);
  // The pending change can still be resent: to both addresses (secure email change).
  assert.equal(
    (await post('/auth/v1/resend', { type: 'email_change', email: 'resender2@example.com' })).statusCode,
    200,
  );
  assert.equal(s.ctx.auth.mailer.outbox.length, before + 2);

  // A ban that has expired: an admin's metadata-only edit must not sign the user out.
  await s.ctx.db.query(
    `UPDATE auth.users SET banned_until = now() - interval '1 day' WHERE email = 'resender@example.com'`,
  );
  const fresh = await post('/auth/v1/token?grant_type=password', { email: 'resender@example.com', password: PW });
  assert.equal(fresh.statusCode, 200, fresh.body);
  const upd = await s.app.inject({
    method: 'PUT',
    url: `/auth/v1/admin/users/${fresh.json().user.id}`,
    payload: { user_metadata: { note: 'edited' } },
    remoteAddress: newIp(),
    headers: { apikey: service },
  });
  assert.equal(upd.statusCode, 200, upd.body);
  const refreshed = await post('/auth/v1/token?grant_type=refresh_token', {
    refresh_token: fresh.json().refresh_token,
  });
  assert.equal(refreshed.statusCode, 200, refreshed.body);
});
