import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import type { Server } from '../../src/server.js';
import { freshServer, newIp } from './helpers.js';

/** Design 09: saved SQL queries, the Connect page and the getting-started checklist. */
const DB = 'bauta_test_workspace';
let s: Server;
let service: string;
let ada: string;
let bob: string;
let reader: string;

before(async () => {
  s = await freshServer(DB, {
    DATABASE_POOLER_URL: 'postgres://pool.internal:6432/x',
    CONNECT_DATABASE_HOST: 'db.example.com',
  });
  service = await s.ctx.jwt.serviceKey;
  const token = async (name: string, scopes: string[]) =>
    (await call('POST', '/admin/v1/tokens', service, { name, scopes })).json().token as string;
  ada = await token('ada', ['sql:read']);
  bob = await token('bob', ['sql:read']);
  reader = await token('reader', ['data:read']);
});

after(async () => {
  await s.close();
});

function call(method: 'GET' | 'POST' | 'PATCH' | 'PUT' | 'DELETE', url: string, key: string, body?: unknown) {
  return s.app.inject({
    method,
    url,
    headers: key.startsWith('stp_') ? { authorization: `Bearer ${key}` } : { apikey: key },
    remoteAddress: newIp(),
    ...(body !== undefined ? { payload: body as object } : {}),
  });
}

test('saved queries: private by default, shared with the team, folders, tags, search, favorites', async () => {
  const mk = async (key: string, body: object) => {
    const r = await call('POST', '/admin/v1/sql/snippets', key, body);
    assert.equal(r.statusCode, 201, r.body);
    return r.json().id as string;
  };
  const priv = await mk(ada, { name: 'My draft', sql: 'select 1', folder: 'Scratch' });
  const team = await mk(ada, {
    name: 'Weekly revenue',
    sql: 'select sum(total) from invoices',
    folder: 'Reports',
    tags: ['Billing', 'weekly', 'billing'],
    shared: true,
  });

  const mine = (await call('GET', '/admin/v1/sql/snippets', ada)).json();
  assert.deepEqual(mine.snippets.map((x: { name: string }) => x.name).sort(), ['My draft', 'Weekly revenue']);
  assert.deepEqual(mine.folders, ['Reports', 'Scratch']);
  assert.deepEqual(mine.snippets.find((x: { id: string }) => x.id === team).tags, ['billing', 'weekly']);

  // Bob sees only the shared one; Ada's private query doesn't exist for him.
  const bobs = (await call('GET', '/admin/v1/sql/snippets', bob)).json();
  assert.deepEqual(
    bobs.snippets.map((x: { name: string }) => x.name),
    ['Weekly revenue'],
  );
  assert.equal(bobs.snippets[0].mine, false);
  assert.equal((await call('GET', `/admin/v1/sql/snippets/${priv}`, bob)).statusCode, 404);
  assert.equal((await call('PATCH', `/admin/v1/sql/snippets/${priv}`, bob, { sql: 'x' })).statusCode, 404);

  // Bob may improve the shared query, but not unshare or delete it.
  assert.equal((await call('PATCH', `/admin/v1/sql/snippets/${team}`, bob, { sql: 'select 2' })).statusCode, 200);
  assert.match((await call('GET', `/admin/v1/sql/snippets/${team}`, ada)).json().updated_by, /^token:bob /);
  assert.equal((await call('PATCH', `/admin/v1/sql/snippets/${team}`, bob, { shared: false })).statusCode, 403);
  assert.equal((await call('DELETE', `/admin/v1/sql/snippets/${team}`, bob)).statusCode, 403);

  // Search and filters.
  const found = (await call('GET', '/admin/v1/sql/snippets?q=revenue', ada)).json().snippets;
  assert.deepEqual(
    found.map((x: { name: string }) => x.name),
    ['Weekly revenue'],
  );
  assert.equal((await call('GET', '/admin/v1/sql/snippets?tag=weekly', ada)).json().snippets.length, 1);
  assert.equal((await call('GET', '/admin/v1/sql/snippets?folder=Scratch', ada)).json().snippets.length, 1);
  assert.equal(
    (await call('GET', '/admin/v1/sql/snippets?q=%25', ada)).json().snippets.length,
    0,
    'LIKE wildcards are literal',
  );

  // Favorites are per person.
  assert.equal((await call('PUT', `/admin/v1/sql/snippets/${team}/favorite`, bob, { favorite: true })).statusCode, 200);
  assert.equal((await call('GET', '/admin/v1/sql/snippets?favorites=true', bob)).json().snippets.length, 1);
  assert.equal((await call('GET', '/admin/v1/sql/snippets?favorites=true', ada)).json().snippets.length, 0);
  assert.equal((await call('PUT', `/admin/v1/sql/snippets/${priv}/favorite`, bob, {})).statusCode, 404);

  // Validation and ownership.
  assert.equal((await call('POST', '/admin/v1/sql/snippets', ada, { name: '', sql: 'x' })).statusCode, 400);
  assert.equal(
    (await call('POST', '/admin/v1/sql/snippets', ada, { name: 'x', sql: 'x', tags: 'nope' })).statusCode,
    400,
  );
  assert.equal((await call('GET', '/admin/v1/sql/snippets/not-a-uuid', ada)).statusCode, 404);
  assert.equal((await call('DELETE', `/admin/v1/sql/snippets/${team}`, ada)).statusCode, 204);
  assert.equal((await call('GET', '/admin/v1/sql/snippets', bob)).json().snippets.length, 0);
  // Without sql:read, no saved queries.
  assert.equal((await call('GET', '/admin/v1/sql/snippets', reader)).statusCode, 403);
});

test('connect: API URL, public key, connection strings without the password', async () => {
  const r = await call('GET', '/admin/v1/connect', service);
  assert.equal(r.statusCode, 200, r.body);
  const c = r.json();
  // The publishable key a fresh server has (the legacy anon key only when there is none).
  const publishable = (await s.ctx.apiKeys!.list()).find((k) => k.kind === 'publishable' && !k.revoked_at)?.value;
  assert.equal(c.key_kind, 'publishable');
  assert.equal(c.anon_key, publishable);
  assert.match(c.api_url, /^http:\/\/localhost/);
  assert.equal(c.database.host, 'db.example.com');
  // The port is the one the database really listens on (5432 unless the test database says otherwise).
  const port = new URL(s.ctx.cfg.databaseUrl).port || '5432';
  assert.ok(
    c.database.direct.startsWith(`postgresql://postgres:[YOUR-PASSWORD]@db.example.com:${port}/bauta_test_workspace`),
    c.database.direct,
  );
  assert.match(c.database.pooler.url, /@pool\.internal:6432\//);
  assert.equal(c.database.pooler.mode, 'transaction');
  assert.equal(c.database.reachable_hint, null);
  assert.ok(!JSON.stringify(c).includes(await s.ctx.jwt.serviceKey), 'the service key is never included');
  // Behind a proxy, the public address.
  const p = await s.app.inject({
    method: 'GET',
    url: '/admin/v1/connect',
    headers: { apikey: service, 'x-forwarded-proto': 'https', 'x-forwarded-host': 'api.example.com' },
    remoteAddress: newIp(),
  });
  assert.equal(p.json().api_url, 'https://api.example.com');
  assert.equal((await call('GET', '/admin/v1/connect', reader)).statusCode, 403);
});

test('getting started: the checklist follows the project state; the infrastructure card', async () => {
  const before = (await call('GET', '/admin/v1/getting-started', service)).json();
  const step = (r: { steps: { id: string; done: boolean }[] }, id: string) => r.steps.find((x) => x.id === id)!.done;
  assert.equal(step(before, 'table'), false);
  await s.ctx.db.query(`CREATE TABLE public.todos (id int PRIMARY KEY, title text)`);
  const mid = (await call('GET', '/admin/v1/getting-started', service)).json();
  assert.equal(step(mid, 'table'), true);
  assert.equal(step(mid, 'rls'), false);
  await s.ctx.db.query(`ALTER TABLE public.todos ENABLE ROW LEVEL SECURITY`);
  const after = (await call('GET', '/admin/v1/getting-started', service)).json();
  assert.equal(step(after, 'rls'), true);
  assert.ok(after.done > before.done);
  assert.equal(after.total, after.steps.length);
  const i = after.infrastructure;
  assert.ok(i.db_connections >= 1 && i.db_max_connections > i.db_connections);
  assert.ok(i.memory_bytes > 0 && i.system_memory_bytes >= i.memory_bytes);
  assert.match(i.last_migration, /^\d{4}_/);
});
