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
  writeFileSync(CSV, 'code,name\nNG,Nigeria\nGH,Ghana\n');
  chmodSync(CSV, 0o644);
  // file_fdw reads files on the database server. When that is another machine or a container (as in
  // CI), the server writes the same file itself.
  try {
    const seen = await r.query(`SELECT (pg_stat_file($1, true)).size IS NOT NULL AS ok`, [CSV]);
    if (!seen.rows[0].ok)
      await r.query(
        `COPY (SELECT * FROM (VALUES ('NG', 'Nigeria'), ('GH', 'Ghana')) AS v(code, name)) TO '${CSV}' WITH (FORMAT csv, HEADER)`,
      );
  } finally {
    await r.end();
  }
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
  // The remote is a database on the test server, so it reports the same version.
  const major = (await s.ctx.db.query(`SELECT current_setting('server_version_num')::int / 10000 AS m`)).rows[0].m;
  assert.match(t.json.detail, new RegExp(`^PostgreSQL ${major}\\b`));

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

test('Supabase Wrappers: guided services, secrets in the vault, tables from objects, wasm packages', async () => {
  // Stand-ins for the handlers the wrappers extension provides.
  await s.ctx.db.query(`
    CREATE FUNCTION public.stripe_fdw_handler() RETURNS fdw_handler
      AS '$libdir/postgres_fdw', 'postgres_fdw_handler' LANGUAGE C STRICT;
    CREATE FUNCTION public.stripe_fdw_validator(text[], oid) RETURNS void LANGUAGE plpgsql AS $$ BEGIN END $$;
    CREATE FUNCTION public.wasm_fdw_handler() RETURNS fdw_handler
      AS '$libdir/postgres_fdw', 'postgres_fdw_handler' LANGUAGE C STRICT;`);
  const list = await call('GET', '/admin/v1/wrappers');
  const kind = (id: string) => list.json.kinds.find((k: any) => k.id === id);
  assert.equal(list.json.supabase_wrappers.available, false, 'the extension is not on this server');
  for (const id of ['stripe', 'firebase', 's3', 's3_vectors', 'clickhouse', 'bigquery', 'airtable', 'logflare'])
    assert.ok(kind(id), id);
  for (const id of ['auth0', 'cognito', 'redis', 'iceberg', 'paddle', 'snowflake', 'cal', 'calendly', 'clerk'])
    assert.ok(kind(id), id);
  for (const id of ['notion', 'slack', 'cfd1', 'hubspot', 'orb']) assert.ok(kind(id), id);
  assert.equal(kind('stripe').group, 'Supabase Wrappers');
  assert.equal(kind('stripe').available, true, 'its handler exists');
  assert.equal(kind('notion').available, true, 'wasm wrappers share one handler');
  assert.equal(kind('bigquery').available, false);
  assert.equal(kind('stripe').installed, false);
  assert.ok(kind('stripe').server.find((f: any) => f.name === 'api_key_id').secret);

  // Without the extension or its handler: a clear message.
  const missing = await call('POST', '/admin/v1/wrappers', {
    kind: 'bigquery',
    name: 'warehouse',
    server_options: { project_id: 'p', dataset_id: 'd', sa_key_id: '{}' },
  });
  assert.equal(missing.status, 400);
  assert.equal(missing.json.code, 'extension_unavailable');
  assert.match(missing.json.message, /Supabase Wrappers extension/);

  // Stripe: the wrapper is created from the handler, the key goes in the vault.
  const created = await call('POST', '/admin/v1/wrappers', {
    kind: 'stripe',
    name: 'shop_stripe',
    server_options: { api_key_id: 'sk_test_123' },
  });
  assert.equal(created.status, 201, JSON.stringify(created.json));
  assert.equal(created.json.wrapper, 'stripe_wrapper');
  const fdw = await s.ctx.db.query(
    `SELECT fdwhandler::regproc::text AS h, fdwvalidator::regproc::text AS v FROM pg_foreign_data_wrapper WHERE fdwname = 'stripe_wrapper'`,
  );
  assert.deepEqual(fdw.rows[0], { h: 'stripe_fdw_handler', v: 'stripe_fdw_validator' });
  const detail = await call('GET', '/admin/v1/wrappers/shop_stripe');
  assert.equal(detail.json.kind, 'stripe');
  assert.match(detail.json.options.api_key_id, /^[0-9a-f-]{36}$/, 'the option holds the vault id, not the key');
  assert.equal(detail.json.options.api_url, 'https://api.stripe.com/v1');
  const secret = async () =>
    (
      await s.ctx.db.query(`SELECT decrypted_secret FROM vault.decrypted_secrets WHERE id = $1`, [
        detail.json.options.api_key_id,
      ])
    ).rows[0]?.decrypted_secret;
  assert.equal(await secret(), 'sk_test_123');
  assert.ok(detail.json.objects.length >= 24);
  assert.equal(detail.json.import.schema, 'stripe');
  assert.match(detail.json.docs, /wrappers\/stripe$/);

  // A table from one of Stripe's objects.
  const customers = detail.json.objects.find((o: any) => o.label === 'Customers');
  assert.deepEqual(customers.options, { object: 'customers', rowid_column: 'id' });
  const t = await call('POST', '/admin/v1/wrappers/shop_stripe/tables', {
    schema: 'stripe',
    name: 'customers',
    columns: customers.columns.split('\n').map((l: string) => ({ name: l.split(' ')[0], type: l.split(' ')[1] })),
    options: customers.options,
  });
  assert.equal(t.status, 201, JSON.stringify(t.json));
  const tables = (await call('GET', '/admin/v1/wrappers/shop_stripe')).json.tables;
  assert.deepEqual(tables[0].options, { object: 'customers', rowid_column: 'id' });
  assert.deepEqual(
    tables[0].columns.map((c: any) => `${c.name} ${c.type}`),
    ['id text', 'attrs jsonb'],
  );

  // A new key replaces the vault secret in place.
  assert.equal(
    (await call('PATCH', '/admin/v1/wrappers/shop_stripe', { server_options: { api_key_id: 'sk_live_9' } })).status,
    200,
  );
  const after = (await call('GET', '/admin/v1/wrappers/shop_stripe')).json;
  assert.equal(after.options.api_key_id, detail.json.options.api_key_id);
  assert.equal(await secret(), 'sk_live_9');

  // A wasm wrapper gets its pinned package.
  const cal = await call('POST', '/admin/v1/wrappers', {
    kind: 'cal',
    name: 'bookings',
    server_options: { api_key_id: 'cal_live_1' },
  });
  assert.equal(cal.status, 201, JSON.stringify(cal.json));
  const calOpts = (await call('GET', '/admin/v1/wrappers/bookings')).json.options;
  assert.equal(calOpts.fdw_package_name, 'supabase:cal-fdw');
  assert.equal(calOpts.fdw_package_version, '0.1.0');
  assert.match(
    calOpts.fdw_package_url,
    /^https:\/\/github\.com\/supabase\/wrappers\/releases\/download\/wasm_cal_fdw_v0\.1\.0\/cal_fdw\.wasm$/,
  );
  assert.match(calOpts.fdw_package_checksum, /^[0-9a-f]{64}$/);
  assert.equal(calOpts.api_url, 'https://api.cal.com/v2');
  // Unknown options are refused for a guided kind.
  const bad = await call('POST', '/admin/v1/wrappers', {
    kind: 'cal',
    name: 'x',
    server_options: { api_key_id: 'k', evil: '1' },
  });
  assert.equal(bad.status, 400);

  // Removing the connection removes its secrets from the vault.
  assert.equal((await call('DELETE', '/admin/v1/wrappers/shop_stripe')).status, 204);
  assert.equal(await secret(), undefined);
  assert.equal((await call('DELETE', '/admin/v1/wrappers/bookings')).status, 204);
  const left = await s.ctx.db.query(`SELECT count(*)::int AS n FROM vault.secrets WHERE name LIKE 'wrapper:%'`);
  assert.equal(left.rows[0].n, 0);
});
