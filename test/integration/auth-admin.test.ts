import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import type { Server } from '../../src/server.js';
import { freshServer, newIp } from './helpers.js';

let s: Server;
let anon: string;
let service: string;

before(async () => {
  s = await freshServer('stopalava_test_auth');
  anon = await s.ctx.jwt.anonKey;
  service = await s.ctx.jwt.serviceKey;
});

after(async () => {
  await s.close();
});

const PW = 'a long and unusual passphrase';

async function call(
  method: 'GET' | 'POST' | 'PUT' | 'DELETE',
  url: string,
  headers: Record<string, string>,
  payload?: object,
) {
  return s.app.inject({ method, url, headers, payload, remoteAddress: newIp() });
}

async function signIn(email: string, password = PW) {
  const r = await call('POST', '/auth/v1/token?grant_type=password', { apikey: anon }, { email, password });
  return r;
}

test('profile update, password change signs out other sessions, logout', async () => {
  const up = await call(
    'POST',
    '/auth/v1/signup',
    { apikey: anon },
    { email: 'gina@example.com', password: PW, data: { name: 'Gina' } },
  );
  assert.equal(up.json().user.user_metadata.name, 'Gina');
  const other = (await signIn('gina@example.com')).json();
  const me = { apikey: anon, authorization: `Bearer ${up.json().access_token}` };

  const meta = await call('PUT', '/auth/v1/user', me, { data: { theme: 'dark' } });
  assert.deepEqual(meta.json().user_metadata, { name: 'Gina', theme: 'dark' });

  const weak = await call('PUT', '/auth/v1/user', me, { password: 'gina1234' });
  assert.equal(weak.statusCode, 422);

  const changed = await call('PUT', '/auth/v1/user', me, { password: 'another excellent passphrase' });
  assert.equal(changed.statusCode, 200);
  // The other session's refresh token no longer works.
  const stale = await call(
    'POST',
    '/auth/v1/token?grant_type=refresh_token',
    { apikey: anon },
    { refresh_token: other.refresh_token },
  );
  assert.equal(stale.statusCode, 401);
  // The current session's refresh token still works...
  const current = await call(
    'POST',
    '/auth/v1/token?grant_type=refresh_token',
    { apikey: anon },
    { refresh_token: up.json().refresh_token },
  );
  assert.equal(current.statusCode, 200);

  // ...until logout.
  const fresh = current.json();
  const out = await call('POST', '/auth/v1/logout', { apikey: anon, authorization: `Bearer ${fresh.access_token}` });
  assert.equal(out.statusCode, 204);
  const afterLogout = await call(
    'POST',
    '/auth/v1/token?grant_type=refresh_token',
    { apikey: anon },
    { refresh_token: fresh.refresh_token },
  );
  assert.equal(afterLogout.statusCode, 401);
});

test('anon key cannot use user or admin endpoints', async () => {
  assert.equal((await call('GET', '/auth/v1/user', { apikey: anon })).statusCode, 401);
  assert.equal((await call('GET', '/auth/v1/admin/users', { apikey: anon })).statusCode, 403);
});

test('admin: create, list, ban (revokes sessions), unban, delete', async () => {
  const admin = { apikey: service };
  const created = await call('POST', '/auth/v1/admin/users', admin, {
    email: 'hank@example.com',
    password: PW,
    app_metadata: { plan: 'pro' },
  });
  assert.equal(created.statusCode, 200, created.body);
  const id = created.json().id;
  assert.equal(created.json().password_hash, undefined);

  const dup = await call('POST', '/auth/v1/admin/users', admin, { email: 'hank@example.com', password: PW });
  assert.equal(dup.statusCode, 422);

  const list = await call('GET', '/auth/v1/admin/users?per_page=100', admin);
  assert.ok(list.json().users.some((u: { email: string }) => u.email === 'hank@example.com'));

  const session = (await signIn('hank@example.com')).json();
  const ban = await call('PUT', `/auth/v1/admin/users/${id}`, admin, { ban_duration: 3600 });
  assert.ok(ban.json().banned_until);
  assert.equal((await signIn('hank@example.com')).statusCode, 403);
  const refresh = await call(
    'POST',
    '/auth/v1/token?grant_type=refresh_token',
    { apikey: anon },
    { refresh_token: session.refresh_token },
  );
  assert.equal(refresh.statusCode, 401);

  const unban = await call('PUT', `/auth/v1/admin/users/${id}`, admin, { ban_duration: 'none' });
  assert.equal(unban.json().banned_until, null);
  assert.equal((await signIn('hank@example.com')).statusCode, 200);

  assert.equal((await call('PUT', `/auth/v1/admin/users/${id}`, admin, {})).statusCode, 400);
  assert.equal((await call('PUT', `/auth/v1/admin/users/not-a-uuid`, admin, { ban_duration: 1 })).statusCode, 400);
  assert.equal((await call('DELETE', `/auth/v1/admin/users/${id}`, admin)).statusCode, 204);
  assert.equal((await call('DELETE', `/auth/v1/admin/users/${id}`, admin)).statusCode, 404);
});

test('unsupported grant types and malformed input are rejected cleanly', async () => {
  assert.equal((await call('POST', '/auth/v1/token?grant_type=magic', { apikey: anon }, {})).statusCode, 400);
  assert.equal(
    (await call('POST', '/auth/v1/signup', { apikey: anon }, { email: 'not-an-email', password: PW })).statusCode,
    400,
  );
  const big = await call(
    'POST',
    '/auth/v1/signup',
    { apikey: anon },
    { email: 'big@example.com', password: PW, data: { x: 'y'.repeat(20_000) } },
  );
  assert.equal(big.statusCode, 400);
});

test('admin user list: filter searches every user, not one page; LIKE wildcards are literal', async () => {
  const admin = (url: string) => s.app.inject({ url, remoteAddress: newIp(), headers: { apikey: service } });
  await s.ctx.db.query(
    `INSERT INTO auth.users (email) SELECT 'bulk' || g || '@search.example' FROM generate_series(1, 60) g`,
  );
  const page1 = (await admin('/auth/v1/admin/users?per_page=50')).json().users;
  assert.equal(page1.length, 50);
  const hit = await admin('/auth/v1/admin/users?filter=bulk57%40search');
  assert.deepEqual(
    hit.json().users.map((u: { email: string }) => u.email),
    ['bulk57@search.example'],
  );
  const id = hit.json().users[0].id as string;
  assert.equal((await admin(`/auth/v1/admin/users?filter=${id.slice(0, 13)}`)).json().users[0].id, id);
  assert.equal((await admin('/auth/v1/admin/users?filter=%25')).json().users.length, 0);
  assert.equal((await admin('/auth/v1/admin/users?filter=bulk_7')).json().users.length, 0);
});
