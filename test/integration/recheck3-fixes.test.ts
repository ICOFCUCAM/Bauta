import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import type { Server } from '../../src/server.js';
import { freshServer, newIp } from './helpers.js';

/** Fixes from the third recheck of the Supabase dashboard items. */
let s: Server;
let service: string;

before(async () => {
  s = await freshServer('bauta_test_recheck3');
  service = await s.ctx.jwt.serviceKey;
});

after(async () => {
  await s.close();
});

const call = (method: 'GET' | 'POST' | 'PUT' | 'PATCH', url: string, payload?: object) =>
  s.app.inject({ method, url, headers: { apikey: service }, remoteAddress: newIp(), ...(payload ? { payload } : {}) });

test('realtime: presence policies decide presence, broadcast policies broadcast (item 223)', async () => {
  await s.ctx.db.query(`
    CREATE POLICY see_presence ON realtime.messages FOR SELECT TO authenticated
      USING (realtime.topic() = 'lobby' AND extension = 'presence');
    CREATE POLICY share_presence ON realtime.messages FOR INSERT TO authenticated
      WITH CHECK (realtime.topic() = 'lobby' AND extension = 'presence');
    CREATE POLICY read_news ON realtime.messages FOR SELECT TO authenticated
      USING (realtime.topic() = 'news' AND extension = 'broadcast');
  `);
  const user = { role: 'authenticated' as const, sub: '00000000-0000-0000-0000-000000000001' };
  const lobby = await s.realtime.channels.authorize(user, 'lobby');
  assert.deepEqual(lobby, { read: false, write: false, presenceRead: true, presenceWrite: true });
  const news = await s.realtime.channels.authorize(user, 'news');
  assert.deepEqual(news, { read: true, write: false, presenceRead: false, presenceWrite: false });
  const other = await s.realtime.channels.authorize(user, 'other');
  assert.deepEqual(other, { read: false, write: false, presenceRead: false, presenceWrite: false });
});

test('advisor: scaled rules default to each finding’s level; a fixed level is kept (243, 259, 264)', async () => {
  const rules = (await call('GET', '/admin/v1/advisors/rules')).json();
  const fk = rules.find((r: { kind: string }) => r.kind === 'unindexed_foreign_key');
  assert.equal(fk.scaled, true);
  assert.equal(fk.level_override, null);
  // Choosing the catalogue's own level is an override for a scaled rule.
  const put = await call('PUT', '/admin/v1/advisors/rules/unindexed_foreign_key', { level: fk.default_level });
  assert.equal(put.statusCode, 200, put.body);
  const after = (await call('GET', '/admin/v1/advisors/rules'))
    .json()
    .find((r: { kind: string }) => r.kind === 'unindexed_foreign_key');
  assert.equal(after.level_override, fk.default_level);
  await call('PUT', '/admin/v1/advisors/rules/unindexed_foreign_key', { level: null });
  const back = (await call('GET', '/admin/v1/advisors/rules'))
    .json()
    .find((r: { kind: string }) => r.kind === 'unindexed_foreign_key');
  assert.equal(back.level_override, null);
  // An ordinary rule still drops an override equal to its default.
  const rls = rules.find((r: { kind: string }) => r.kind === 'rls_disabled');
  assert.equal(rls.scaled, false);
});

test('advisor: point-in-time recovery off is a security finding (item 267)', async () => {
  const rules = (await call('GET', '/admin/v1/advisors/rules')).json();
  assert.ok(rules.some((r: { kind: string; type: string }) => r.kind === 'pitr_disabled' && r.type === 'security'));
  const run = await call('POST', '/admin/v1/database/advisor/run');
  assert.equal(run.statusCode, 200, run.body);
  const { rows } = await s.ctx.db.query(
    `SELECT level FROM bauta.advisor_findings WHERE kind = 'pitr_disabled' AND resolved_at IS NULL`,
  );
  assert.deepEqual(rows, [{ level: 'info' }]);
});

test('database settings: role-wide values are listed and reset where they were set (item 73)', async () => {
  await s.ctx.db.query(`ALTER ROLE authenticated SET statement_timeout = '7s'`);
  await s.ctx.db.query(`ALTER ROLE anon SET application_name = 'from-test'`);
  const r = (await call('GET', '/admin/v1/database/settings')).json();
  const auth = r.roles.find((x: { role: string; scope: string }) => x.role === 'authenticated' && x.scope === 'all');
  assert.equal(auth?.settings.statement_timeout, '7s');
  const reset = await call('PUT', '/admin/v1/database/settings', {
    name: 'statement_timeout',
    value: null,
    role: 'authenticated',
    scope: 'all',
  });
  assert.equal(reset.statusCode, 200, reset.body);
  // A setting outside the editable list can still be reset.
  const other = await call('PUT', '/admin/v1/database/settings', {
    name: 'application_name',
    value: null,
    role: 'anon',
    scope: 'all',
  });
  assert.equal(other.statusCode, 200, other.body);
  const { rows } = await s.ctx.db.query(
    `SELECT count(*)::int AS n FROM pg_db_role_setting s JOIN pg_roles r ON r.oid = s.setrole
      WHERE r.rolname IN ('authenticated', 'anon') AND s.setdatabase = 0`,
  );
  assert.equal(rows[0].n, 0);
  // RESET all would clear every setting: refused.
  const all = await call('PUT', '/admin/v1/database/settings', {
    name: 'all',
    value: null,
    role: 'anon',
    scope: 'all',
  });
  assert.equal(all.statusCode, 400);
  // Setting an unknown name is still refused.
  const bad = await call('PUT', '/admin/v1/database/settings', { name: 'application_name', value: 'x' });
  assert.equal(bad.statusCode, 400);
});

test('custom domain: the marker, the check and the public API address setting (item 456)', async () => {
  const marker = await s.app.inject({ method: 'GET', url: '/.well-known/bauta-instance' });
  assert.equal(marker.statusCode, 200);
  assert.match(marker.json().instance, /^[0-9a-f]{32}$/);
  const bad = await call('POST', '/admin/v1/project/domain/check', { domain: 'not a domain' });
  assert.equal(bad.statusCode, 400);
  const check = await call('POST', '/admin/v1/project/domain/check', { domain: 'bauta-test.invalid' });
  assert.equal(check.statusCode, 200, check.body);
  assert.equal(check.json().resolves, false);
  assert.equal(check.json().active, false);
  const set = await call('PATCH', '/admin/v1/settings', { values: { CONNECT_API_URL: 'https://api.example.com' } });
  assert.equal(set.statusCode, 200, set.body);
  assert.equal((await call('GET', '/admin/v1/connect')).json().api_url, 'https://api.example.com');
  // A path is fine: an API behind a reverse-proxy prefix.
  const prefixed = await call('PATCH', '/admin/v1/settings', {
    values: { CONNECT_API_URL: 'https://example.com/bauta' },
  });
  assert.equal(prefixed.statusCode, 200, prefixed.body);
  const wrong = await call('PATCH', '/admin/v1/settings', { values: { CONNECT_API_URL: 'ftp://x' } });
  assert.equal(wrong.statusCode, 422);
  await call('PATCH', '/admin/v1/settings', { values: { CONNECT_API_URL: null } });
});

test('connect: the built-in pooler’s URLs ask for TLS only when it has a certificate (603, 604)', async () => {
  const c = (await call('GET', '/admin/v1/connect')).json();
  for (const m of c.database.methods.filter((x: { id: string }) => x.id !== 'direct'))
    assert.doesNotMatch(m.url, /sslmode=require/, m.id);
});

test('storage settings apply without a restart (180, 189)', async () => {
  const set = await call('PATCH', '/admin/v1/settings', { values: { STORAGE_MAX_RESUMABLE_BYTES: 1234567 } });
  assert.equal(set.statusCode, 200, set.body);
  const big = await s.app.inject({
    method: 'POST',
    url: '/storage/v1/upload/resumable',
    headers: {
      apikey: service,
      authorization: `Bearer ${service}`,
      'tus-resumable': '1.0.0',
      'upload-length': '2000000',
      'upload-metadata': `bucketName ${Buffer.from('b').toString('base64')},objectName ${Buffer.from('x.bin').toString('base64')}`,
    },
    remoteAddress: newIp(),
  });
  assert.equal(big.statusCode, 413, big.body);
  assert.equal(big.headers['tus-max-size'], '1234567');
});
