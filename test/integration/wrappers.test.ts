import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, writeFileSync } from 'node:fs';
import pg from 'pg';
import type { Server } from '../../src/server.js';
import { freshServer } from './helpers.js';

const ADMIN_URL = process.env.TEST_ADMIN_DATABASE_URL ?? 'postgres://postgres@127.0.0.1:5432/postgres';
const REMOTE = 'bauta_test_wrappers_remote';
const CSV = '/tmp/bauta-test-wrappers.csv';
let s: Server;
let service: string;
const url = new URL(ADMIN_URL);

before(async () => {
  const admin = new pg.Client({ connectionString: ADMIN_URL });
  await admin.connect();
  await admin.query(`DROP DATABASE IF EXISTS ${REMOTE} WITH (FORCE)`);
  await admin.query(`CREATE DATABASE ${REMOTE}`);
  await admin.end();
  const r = new pg.Client({
    connectionString: Object.assign(new URL(ADMIN_URL), { pathname: `/${REMOTE}` }).toString(),
  });
  await r.connect();
  await r.query(`
    CREATE TABLE public.orders (id int PRIMARY KEY, customer text NOT NULL, total numeric(10,2));
    INSERT INTO public.orders VALUES (1, 'ada', 12.50), (2, 'grace', 99.00);
    CREATE SCHEMA billing;
    CREATE TABLE billing.invoices (id int PRIMARY KEY, amount int);
    CREATE VIEW public.big_orders AS SELECT * FROM public.orders WHERE total > 50;`);
  await r.end();
  writeFileSync(CSV, 'code,name\nNG,Nigeria\nGH,Ghana\n');
  chmodSync(CSV, 0o644);
  s = await freshServer('bauta_test_wrappers');
  service = await s.ctx.jwt.serviceKey;
});

after(async () => {
  await s.close();
  const admin = new pg.Client({ connectionString: ADMIN_URL });
  await admin.connect();
  await admin.query(`DROP DATABASE IF EXISTS ${REMOTE} WITH (FORCE)`);
  await admin.end();
});

const call = async (method: string, path: string, body?: unknown) => {
  const r = await s.app.inject({
    method: method as 'GET',
    url: path,
    headers: { apikey: service, ...(body !== undefined && { 'content-type': 'application/json' }) },
    payload: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: r.statusCode, json: r.body ? JSON.parse(r.body) : null };
};

test('a PostgreSQL connection: test, browse, import, query, hidden password, remove', async () => {
  const list = await call('GET', '/admin/v1/wrappers');
  assert.equal(list.status, 200);
  const pgKind = list.json.kinds.find((k: any) => k.id === 'postgres');
  assert.equal(pgKind.available, true);
  assert.equal(list.json.servers.length, 0);

  const created = await call('POST', '/admin/v1/wrappers', {
    kind: 'postgres',
    name: 'shop',
    server_options: { host: url.hostname, port: url.port || '5432', dbname: REMOTE, sslmode: 'disable' },
    user_options: { user: url.username || 'postgres', password: 'not-shown' },
    comment: 'The shop database',
  });
  assert.equal(created.status, 201, JSON.stringify(created.json));
  // Unknown options and bad names are refused before anything runs.
  assert.equal((await call('POST', '/admin/v1/wrappers', { kind: 'postgres', name: 'Bad Name' })).status, 400);
  assert.equal(
    (
      await call('POST', '/admin/v1/wrappers', {
        kind: 'postgres',
        name: 'x',
        server_options: { host: 'h', dbname: 'd', evil: '1' },
      })
    ).status,
    400,
  );

  const t = await call('POST', '/admin/v1/wrappers/shop/test');
  assert.equal(t.status, 200, JSON.stringify(t.json));
  assert.match(t.json.detail, /^PostgreSQL 16/);

  const remote = await call('GET', '/admin/v1/wrappers/shop/remote');
  assert.equal(remote.status, 200, JSON.stringify(remote.json));
  assert.deepEqual(
    remote.json.map((r: any) => `${r.schema}.${r.name}:${r.type}`),
    ['billing.invoices:table', 'public.big_orders:view', 'public.orders:table'],
  );

  const imp = await call('POST', '/admin/v1/wrappers/shop/import', {
    remote_schema: 'public',
    tables: ['orders', 'big_orders'],
    into_schema: 'shop',
  });
  assert.equal(imp.status, 200, JSON.stringify(imp.json));
  assert.deepEqual(imp.json.imported.map((t: any) => t.name).sort(), ['big_orders', 'orders']);
  // Nothing is reachable through the API until it is granted.
  const rows = await call('GET', '/admin/v1/wrappers/shop/tables/shop/orders/rows');
  assert.deepEqual(rows.json.rows, [
    { id: 1, customer: 'ada', total: '12.50' },
    { id: 2, customer: 'grace', total: '99.00' },
  ]);
  assert.equal((await s.ctx.db.query(`SELECT count(*)::int AS n FROM shop.big_orders`)).rows[0].n, 1);

  const detail = await call('GET', '/admin/v1/wrappers/shop');
  assert.equal(detail.json.comment, 'The shop database');
  assert.equal(detail.json.user_mappings[0].role, 'public');
  assert.equal(detail.json.user_mappings[0].options.password, '••••••');
  assert.ok(!JSON.stringify(detail.json).includes('not-shown'));
  assert.deepEqual(detail.json.tables.find((t: any) => t.name === 'orders').api_roles, []);
  const remoteAgain = await call('GET', '/admin/v1/wrappers/shop/remote');
  assert.equal(remoteAgain.json.find((r: any) => r.name === 'orders').imported_as, 'shop.orders');

  // A wrong password fails the test with the remote error.
  assert.equal(
    (await call('PATCH', '/admin/v1/wrappers/shop', { server_options: { dbname: 'no_such_db' } })).status,
    200,
  );
  const bad = await call('POST', '/admin/v1/wrappers/shop/test');
  assert.equal(bad.status, 502);
  assert.match(bad.json.message, /no_such_db/);
  await call('PATCH', '/admin/v1/wrappers/shop', { server_options: { dbname: REMOTE } });

  assert.equal((await call('DELETE', '/admin/v1/wrappers/shop/tables/shop/big_orders')).status, 204);
  assert.equal((await call('DELETE', '/admin/v1/wrappers/shop')).status, 204);
  const left = await s.ctx.db.query(`SELECT count(*)::int AS n FROM pg_foreign_table`);
  assert.equal(left.rows[0].n, 0);
  const audit = await s.ctx.db.query(`SELECT action FROM bauta.audit_log WHERE action LIKE 'wrapper.%' ORDER BY id`);
  assert.deepEqual(
    audit.rows.map((r) => r.action),
    ['wrapper.create', 'wrapper.import', 'wrapper.update', 'wrapper.update', 'wrapper.table.delete', 'wrapper.delete'],
  );
});

test('a CSV file as a table, with typed columns; injection in types is refused', async () => {
  assert.equal((await call('POST', '/admin/v1/wrappers', { kind: 'files', name: 'files' })).status, 201);
  const bad = await call('POST', '/admin/v1/wrappers/files/tables', {
    schema: 'ext',
    name: 'countries',
    columns: [{ name: 'code', type: 'text); DROP TABLE x; --' }],
    options: { filename: CSV },
  });
  assert.equal(bad.status, 400);
  const t = await call('POST', '/admin/v1/wrappers/files/tables', {
    schema: 'ext',
    name: 'countries',
    columns: [
      { name: 'code', type: 'char(2)' },
      { name: 'name', type: 'text' },
    ],
    options: { filename: CSV },
  });
  assert.equal(t.status, 201, JSON.stringify(t.json));
  const rows = await call('GET', '/admin/v1/wrappers/files/tables/ext/countries/rows');
  assert.deepEqual(rows.json.rows, [
    { code: 'NG', name: 'Nigeria' },
    { code: 'GH', name: 'Ghana' },
  ]);
  const ok = await call('POST', '/admin/v1/wrappers/files/test');
  assert.equal(ok.json.ok, true);
  // Platform schemas are off limits.
  const auth = await call('POST', '/admin/v1/wrappers/files/tables', {
    schema: 'auth',
    name: 'x',
    columns: [{ name: 'a', type: 'text' }],
    options: { filename: CSV },
  });
  assert.equal(auth.status, 400);
  const list = await call('GET', '/admin/v1/wrappers');
  assert.equal(list.json.servers[0].tables, 1);
});
