import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import type { Server } from '../../src/server.js';
import { freshServer, newIp } from './helpers.js';

/**
 * The Auth audit trail: sign-ups, sign-ins, refreshes, changes and sign-outs are written to
 * auth.audit_log_entries in Supabase's payload shape, admins' actions name the admin, and the
 * admin API filters and pages them.
 */
let s: Server;
let anon: string;
let service: string;

before(async () => {
  s = await freshServer('bauta_test_auth_audit_trail', { AUTH_ANONYMOUS_ENABLED: 'true' });
  anon = await s.ctx.jwt.anonKey;
  service = await s.ctx.jwt.serviceKey;
});

after(async () => {
  await s.close();
});

const ip = newIp();
const call = (method: string, url: string, payload?: object, token?: string) =>
  s.app.inject({
    method: method as 'POST',
    url,
    remoteAddress: ip,
    headers: { apikey: anon, ...(token && { authorization: `Bearer ${token}` }) },
    ...(payload && { payload }),
  });
const admin = (method: string, url: string, payload?: object) =>
  s.app.inject({
    method: method as 'GET',
    url,
    remoteAddress: '127.0.0.1',
    headers: { apikey: service },
    ...(payload && { payload }),
  });
const trail = async (query = '') => {
  const r = await admin('GET', `/auth/v1/admin/audit${query}`);
  assert.equal(r.statusCode, 200, r.body);
  return { rows: r.json() as any[], next: r.headers['x-next-cursor'] as string | undefined };
};

test('a user’s sign-up, sign-in, refresh, change and sign-out are in the trail, in order', async () => {
  const up = await call('POST', '/auth/v1/signup', { email: 'trail@example.com', password: 'correct horse battery 9' });
  assert.equal(up.statusCode, 200, up.body);
  const userId = up.json().user.id as string;
  const signin = await call('POST', '/auth/v1/token?grant_type=password', {
    email: 'trail@example.com',
    password: 'correct horse battery 9',
  });
  const refreshed = await call('POST', '/auth/v1/token?grant_type=refresh_token', {
    refresh_token: signin.json().refresh_token,
  });
  const token = refreshed.json().access_token as string;
  assert.equal((await call('PUT', '/auth/v1/user', { data: { nickname: 'T' } }, token)).statusCode, 200);
  assert.equal((await call('POST', '/auth/v1/logout', {}, token)).statusCode, 204);
  // A failed sign-in is not an audit entry (Sentinel records those).
  await call('POST', '/auth/v1/token?grant_type=password', { email: 'trail@example.com', password: 'nope nope nope' });

  const { rows } = await trail(`?user_id=${userId}`);
  assert.deepEqual(rows.map((r) => r.payload.action).reverse(), [
    'user_signedup',
    'login',
    'login',
    'token_refreshed',
    'user_modified',
    'logout',
  ]);
  const login = rows.find((r) => r.payload.action === 'login');
  assert.equal(login.payload.actor_id, userId);
  assert.equal(login.payload.actor_username, 'trail@example.com');
  assert.equal(login.payload.log_type, 'account');
  assert.equal(login.ip_address, ip);
  assert.ok(['password'].includes(login.payload.traits.provider));
  assert.deepEqual(rows.find((r) => r.payload.action === 'user_modified').payload.traits, { fields: ['data'] });

  // Users can't read the trail; the table is Supabase-shaped for SQL too.
  const direct = await s.ctx.db.query(
    `SELECT count(*)::int AS n FROM auth.audit_log_entries WHERE payload->>'actor_id' = $1`,
    [userId],
  );
  assert.equal(direct.rows[0].n, 6);
  const priv = await s.ctx.db.query(
    `SELECT has_table_privilege('authenticated', 'auth.audit_log_entries', 'SELECT') AS a,
            has_table_privilege('anon', 'auth.audit_log_entries', 'SELECT') AS b`,
  );
  assert.deepEqual(priv.rows[0], { a: false, b: false });
});

test('admin actions name the admin and the user they acted on', async () => {
  const created = await admin('POST', '/auth/v1/admin/users', {
    email: 'made@example.com',
    password: 'correct horse battery 9',
  });
  assert.equal(created.statusCode, 200, created.body);
  const id = created.json().id as string;
  assert.equal((await admin('PUT', `/auth/v1/admin/users/${id}`, { ban_duration: '86400' })).statusCode, 200);
  assert.equal((await admin('DELETE', `/auth/v1/admin/users/${id}`)).statusCode, 204);
  const { rows } = await trail(`?user_id=${id}`);
  assert.deepEqual(rows.map((r) => r.payload.action).reverse(), ['user_signedup', 'user_banned', 'user_deleted']);
  for (const r of rows) {
    assert.equal(r.payload.log_type, 'team');
    assert.equal(r.payload.actor_username, 'service_role');
    assert.equal(r.payload.traits.user_id, id);
    assert.equal(r.payload.traits.user_email, 'made@example.com');
  }
  // Search by the affected email, and by action.
  assert.equal((await trail('?q=made@example')).rows.length, 3);
  assert.equal((await trail('?action=user_banned')).rows.length, 1);
});

test('the trail pages with a cursor, and can be turned off', async () => {
  for (let i = 0; i < 5; i++) await call('POST', '/auth/v1/signup', {});
  const seen: string[] = [];
  let cursor: string | undefined;
  let pages = 0;
  do {
    const page = await trail(`?action=user_signedup&limit=3${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`);
    seen.push(...page.rows.map((r) => r.id));
    cursor = page.next;
    pages++;
  } while (cursor && pages < 10);
  const total = (
    await s.ctx.db.query(
      `SELECT count(*)::int AS n FROM auth.audit_log_entries WHERE payload->>'action' = 'user_signedup'`,
    )
  ).rows[0].n;
  assert.equal(seen.length, total);
  assert.equal(new Set(seen).size, total);
  assert.equal(pages, Math.ceil(total / 3));
  assert.equal((await admin('GET', '/auth/v1/admin/audit?cursor=nonsense')).statusCode, 400);

  assert.equal((await admin('PATCH', '/admin/v1/settings', { values: { AUTH_AUDIT_LOG: false } })).statusCode, 200);
  const before = (await s.ctx.db.query(`SELECT count(*)::int AS n FROM auth.audit_log_entries`)).rows[0].n;
  await call('POST', '/auth/v1/signup', {});
  const after = (await s.ctx.db.query(`SELECT count(*)::int AS n FROM auth.audit_log_entries`)).rows[0].n;
  assert.equal(after, before);
  await admin('PATCH', '/admin/v1/settings', { values: { AUTH_AUDIT_LOG: null } });
});
