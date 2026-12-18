import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import type { Server } from '../../src/server.js';
import { freshServer, newIp } from './helpers.js';

/**
 * Per-endpoint Auth rate limits (Authentication → Rate limits): counted per client IP, separately
 * for each kind of request, changeable at runtime, and 0 turns one off.
 */
let s: Server;
let anon: string;
let service: string;

before(async () => {
  s = await freshServer('bauta_test_auth_rate_limits', {
    AUTH_ANONYMOUS_ENABLED: 'true',
    AUTH_RATE_LIMIT_SIGN_IN: '3',
    AUTH_RATE_LIMIT_ANONYMOUS: '2',
    AUTH_RATE_LIMIT_TOKEN_REFRESH: '4',
    AUTH_RATE_LIMIT_VERIFY: '2',
  });
  anon = await s.ctx.jwt.anonKey;
  service = await s.ctx.jwt.serviceKey;
});

after(async () => {
  await s.close();
});

const call = (ip: string, url: string, payload: object = {}) =>
  s.app.inject({ method: 'POST', url, remoteAddress: ip, headers: { apikey: anon }, payload });

test('sign-ins, anonymous sign-ins, refreshes and verifications each have their own limit per IP', async () => {
  const ip = newIp();
  const signup = await call(ip, '/auth/v1/signup', {
    email: 'limits@example.com',
    password: 'a long enough passphrase',
  });
  assert.equal(signup.statusCode, 200, signup.body);
  const refresh = signup.json().refresh_token as string;

  // Sign-ups and sign-ins share one budget: the sign-up above was 1 of 3.
  const pw = (password = 'a long enough passphrase') =>
    call(ip, '/auth/v1/token?grant_type=password', { email: 'limits@example.com', password });
  assert.equal((await pw('wrong passphrase here')).statusCode, 400);
  assert.equal((await pw()).statusCode, 200);
  const over = await pw();
  assert.equal(over.statusCode, 429);
  assert.equal(over.json().error, 'over_request_rate_limit');
  assert.match(over.json().message, /sign-ups and sign-ins/);

  // Another address is unaffected; so are refreshes from this one (their own budget of 4).
  assert.equal(
    (
      await call(newIp(), '/auth/v1/token?grant_type=password', {
        email: 'limits@example.com',
        password: 'a long enough passphrase',
      })
    ).statusCode,
    200,
  );
  let token = refresh;
  for (let i = 0; i < 4; i++) {
    const r = await call(ip, '/auth/v1/token?grant_type=refresh_token', { refresh_token: token });
    assert.equal(r.statusCode, 200, r.body);
    token = r.json().refresh_token;
  }
  const r5 = await call(ip, '/auth/v1/token?grant_type=refresh_token', { refresh_token: token });
  assert.equal(r5.statusCode, 429);
  assert.match(r5.json().message, /token refreshes/);

  // Anonymous sign-ins: 2 per hour.
  const anonIp = newIp();
  assert.equal((await call(anonIp, '/auth/v1/signup')).statusCode, 200);
  assert.equal((await call(anonIp, '/auth/v1/signup')).statusCode, 200);
  assert.equal((await call(anonIp, '/auth/v1/signup')).statusCode, 429);

  // Verifications: wrong codes count too.
  const vIp = newIp();
  const verify = () => call(vIp, '/auth/v1/verify', { type: 'email', email: 'limits@example.com', token: '000000' });
  assert.notEqual((await verify()).statusCode, 429);
  assert.notEqual((await verify()).statusCode, 429);
  assert.equal((await verify()).statusCode, 429);

  // The limit is recorded as a security event once.
  await s.ctx.sentinel.flush();
  const events = await s.ctx.db.query(
    `SELECT detail->>'limit' AS limit FROM sentinel.events WHERE kind = 'auth_rate_limited' ORDER BY id`,
  );
  assert.deepEqual(events.rows.map((r) => r.limit).sort(), ['anonymous', 'signIn', 'tokenRefresh', 'verify']);
});

test('limits change at runtime and 0 turns one off', async () => {
  const set = (values: Record<string, unknown>) =>
    s.app.inject({
      method: 'PATCH',
      url: '/admin/v1/settings',
      remoteAddress: '127.0.0.1',
      headers: { apikey: service },
      payload: { values },
    });
  assert.equal((await set({ AUTH_RATE_LIMIT_ANONYMOUS: 0 })).statusCode, 200);
  const ip = newIp();
  for (let i = 0; i < 5; i++) assert.equal((await call(ip, '/auth/v1/signup')).statusCode, 200);
  assert.equal((await set({ AUTH_RATE_LIMIT_ANONYMOUS: 1 })).statusCode, 200);
  assert.equal((await call(newIp(), '/auth/v1/signup')).statusCode, 200);
  const ip2 = newIp();
  assert.equal((await call(ip2, '/auth/v1/signup')).statusCode, 200);
  assert.equal((await call(ip2, '/auth/v1/signup')).statusCode, 429);

  const settings = (
    await s.app.inject({
      method: 'GET',
      url: '/admin/v1/settings?section=auth.ratelimits',
      remoteAddress: '127.0.0.1',
      headers: { apikey: service },
    })
  ).json();
  const keys = settings.sections[0].settings.map((x: { key: string }) => x.key);
  assert.deepEqual(keys, [
    'AUTH_RATE_LIMIT_TOKEN_REFRESH',
    'AUTH_RATE_LIMIT_VERIFY',
    'AUTH_RATE_LIMIT_SIGN_IN',
    'AUTH_RATE_LIMIT_ANONYMOUS',
    'AUTH_RATE_LIMIT_WEB3',
  ]);
  await set({ AUTH_RATE_LIMIT_ANONYMOUS: null });
});
