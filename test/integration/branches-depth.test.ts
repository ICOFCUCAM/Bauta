import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import pg from 'pg';
import type { Server } from '../../src/server.js';
import { freshServer, newIp } from './helpers.js';

/** Branching depth (gap batch 8): sync from main, reset, merge requests, connection details. */
const DB = 'bauta_test_branches_depth';
const skip = !process.env.PG_BIN_DIR && 'PG_BIN_DIR not set';
let s: Server;
let service: string;

before(async () => {
  s = await freshServer(DB);
  service = await s.ctx.jwt.serviceKey;
  await s.ctx.db.query(`CREATE TABLE public.items (id int PRIMARY KEY, name text);`);
});

after(async () => {
  for (const b of await s.branches.list()) await s.branches.remove(b.name).catch(() => {});
  await s.close();
});

const req = (method: 'GET' | 'POST' | 'PUT' | 'DELETE', url: string, payload?: object) =>
  s.app.inject({ method, url, headers: { apikey: service }, remoteAddress: newIp(), ...(payload ? { payload } : {}) });

const onBranch = async (database: string, sql: string) => {
  const u = new URL(s.ctx.cfg.databaseUrl);
  u.pathname = `/${database}`;
  const c = new pg.Client({ connectionString: u.toString() });
  await c.connect();
  try {
    return (await c.query(sql)).rows;
  } finally {
    await c.end();
  }
};
const columns = (database: string, table: string) =>
  onBranch(
    database,
    `SELECT column_name AS c FROM information_schema.columns WHERE table_schema = 'public' AND table_name = '${table}' ORDER BY ordinal_position`,
  ).then((r) => r.map((x) => x.c));

test('sync brings main’s changes into a branch and keeps the branch’s own', { skip }, async () => {
  const b = (await req('POST', '/admin/v1/branches', { name: 'sync-me' })).json();
  await onBranch(b.database, `ALTER TABLE public.items ADD COLUMN colour text`);
  await s.ctx.db.query(
    `ALTER TABLE public.items ADD COLUMN price numeric; CREATE TABLE public.orders (id int PRIMARY KEY)`,
  );

  let d = (await req('GET', '/admin/v1/branches/sync-me/diff')).json();
  assert.equal(d.main_changes.length, 2);
  let r = await req('POST', '/admin/v1/branches/sync-me/sync');
  assert.equal(r.statusCode, 200, r.body);
  assert.equal(r.json().applied.length, 2);
  assert.deepEqual(await columns(b.database, 'items'), ['id', 'name', 'colour', 'price']);
  assert.deepEqual(await columns(b.database, 'orders'), ['id']);

  // After a sync, main's earlier changes are no longer "on main", and the branch's change remains.
  d = (await req('GET', '/admin/v1/branches/sync-me/diff')).json();
  assert.equal(d.main_changes.length, 0);
  assert.deepEqual(
    d.branch_changes.map((c: { object: string }) => c.object),
    ['public.items.colour'],
  );
  assert.ok(
    (await req('GET', '/admin/v1/branches')).json().find((x: { name: string }) => x.name === 'sync-me').synced_at,
  );

  // Syncing again with nothing new is a no-op.
  r = await req('POST', '/admin/v1/branches/sync-me/sync');
  assert.equal(r.json().applied.length, 0);

  // A conflict (the same column made differently on both sides) refuses the sync and changes nothing.
  await onBranch(b.database, `ALTER TABLE public.orders ADD COLUMN note text`);
  await s.ctx.db.query(
    `ALTER TABLE public.orders ADD COLUMN note varchar(10); ALTER TABLE public.items ADD COLUMN sku text`,
  );
  r = await req('POST', '/admin/v1/branches/sync-me/sync');
  assert.equal(r.statusCode, 409);
  assert.equal(r.json().code, 'conflicts');
  assert.match(r.json().message, /public\.orders\.note/);
  assert.deepEqual(await columns(b.database, 'items'), ['id', 'name', 'colour', 'price']);

  // The branch merges cleanly into main once the conflict is gone.
  await onBranch(b.database, `ALTER TABLE public.orders DROP COLUMN note`);
  await s.ctx.db.query(`ALTER TABLE public.orders DROP COLUMN note`);
  r = await req('POST', '/admin/v1/branches/sync-me/sync');
  assert.equal(r.statusCode, 200, r.body);
  assert.deepEqual(await columns(b.database, 'items'), ['id', 'name', 'colour', 'price', 'sku']);
  r = await req('POST', '/admin/v1/branches/sync-me/merge', { migration_name: '0001_colour.sql' });
  assert.equal(r.statusCode, 200, r.body);
  const main = await s.ctx.db.query(
    `SELECT column_name FROM information_schema.columns WHERE table_name = 'items' AND column_name = 'colour'`,
  );
  assert.equal(main.rowCount, 1);
});

test('reset recreates the branch from main and discards its changes', { skip }, async () => {
  const b = (await req('POST', '/admin/v1/branches', { name: 'scratch', hours: 5 })).json();
  await onBranch(b.database, `CREATE TABLE public.experiment (id int); DROP TABLE public.orders`);
  await s.ctx.db.query(`CREATE TABLE public.invoices (id int PRIMARY KEY)`);
  await req('PUT', '/admin/v1/branches/scratch/review', { title: 'Try things' });
  const r = await req('POST', '/admin/v1/branches/scratch/reset');
  assert.equal(r.statusCode, 200, r.body);
  const after = r.json();
  assert.equal(after.database, b.database);
  assert.equal(after.expires_at, b.expires_at);
  assert.ok(after.reset_at);
  assert.equal(after.review_state, 'closed');
  const tables = (
    await onBranch(b.database, `SELECT tablename FROM pg_tables WHERE schemaname = 'public' ORDER BY 1`)
  ).map((x) => x.tablename);
  assert.deepEqual(tables, ['invoices', 'items', 'orders']);
  const d = (await req('GET', '/admin/v1/branches/scratch/diff')).json();
  assert.equal(d.branch_changes.length, 0);
  assert.equal(d.main_changes.length, 0);
  // The branch's migration history matches main's again.
  const n = (await s.ctx.db.query(`SELECT count(*)::int AS n FROM bauta.schema_migrations`)).rows[0].n;
  assert.deepEqual(await onBranch(b.database, `SELECT count(*)::int AS n FROM bauta.schema_migrations`), [{ n }]);
});

test('merge requests open, update, close, and become merged on merge', { skip }, async () => {
  const b = (await req('POST', '/admin/v1/branches', { name: 'review-me' })).json();
  assert.equal((await req('PUT', '/admin/v1/branches/review-me/review', { title: '' })).statusCode, 400);
  let r = await req('PUT', '/admin/v1/branches/review-me/review', { title: 'Add tags', notes: 'Adds a tags column.' });
  assert.equal(r.statusCode, 200, r.body);
  assert.equal(r.json().review_state, 'open');
  const opened = r.json().review_opened_at;
  r = await req('PUT', '/admin/v1/branches/review-me/review', { title: 'Add tags to items' });
  assert.equal(r.json().review_title, 'Add tags to items');
  assert.equal(r.json().review_opened_at, opened, 'editing keeps when it was opened');
  assert.equal((await req('DELETE', '/admin/v1/branches/review-me/review')).statusCode, 204);
  assert.equal((await req('DELETE', '/admin/v1/branches/review-me/review')).statusCode, 409);
  await req('PUT', '/admin/v1/branches/review-me/review', { title: 'Add tags again' });
  await onBranch(b.database, `ALTER TABLE public.items ADD COLUMN tags text[]`);
  r = await req('POST', '/admin/v1/branches/review-me/merge', { migration_name: '0002_tags.sql' });
  assert.equal(r.statusCode, 200, r.body);
  const listed = (await req('GET', '/admin/v1/branches')).json().find((x: { name: string }) => x.name === 'review-me');
  assert.equal(listed.review_state, 'merged');
  const audit = await s.ctx.db.query(
    `SELECT action FROM bauta.audit_log WHERE target = 'review-me' AND action LIKE 'branch.review%' ORDER BY id`,
  );
  assert.ok(audit.rows.length >= 3);
});

test('connection details for a branch, without the password', { skip }, async () => {
  const r = await req('GET', '/admin/v1/branches/scratch/connect');
  assert.equal(r.statusCode, 200, r.body);
  const c = r.json();
  assert.equal(c.database, `${DB}_branch_scratch`);
  assert.match(c.uri, /^postgresql:\/\/[^:]+:\[YOUR-PASSWORD\]@[^/]+\/bauta_test_branches_depth_branch_scratch/);
  assert.equal(c.env.DATABASE_URL, c.uri);
  assert.equal(c.env.PGDATABASE, c.database);
  assert.match(c.psql, /^psql "/);
  assert.equal((await req('GET', '/admin/v1/branches/nope/connect')).statusCode, 404);
});
