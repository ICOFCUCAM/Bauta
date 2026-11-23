import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { loadConfig } from '../../src/config.js';
import type { Server } from '../../src/server.js';
import { freshServer, newIp } from './helpers.js';

let s: Server;
let service: string;
let anon: string;

before(async () => {
  s = await freshServer('stopalava_test_admin');
  service = await s.ctx.jwt.serviceKey;
  anon = await s.ctx.jwt.anonKey;
});

after(async () => {
  await s.close();
});

const sql = (query: string, extra: Record<string, unknown> = {}, key = service) =>
  s.app.inject({
    method: 'POST',
    url: '/admin/v1/sql',
    remoteAddress: newIp(),
    headers: { apikey: key },
    payload: { query, ...extra },
  });

test('SQL editor runs statements, reloads the schema after DDL, and is audited', async () => {
  const r = await sql(`
    CREATE TABLE public.notes (id serial PRIMARY KEY, body text);
    INSERT INTO public.notes (body) VALUES ('a'), ('b');
    SELECT id, body FROM public.notes ORDER BY id;`);
  assert.equal(r.statusCode, 200, r.body);
  const results = r.json().results;
  assert.deepEqual(
    results.map((x: { command: string }) => x.command),
    ['CREATE', 'INSERT', 'SELECT'],
  );
  assert.deepEqual(results[2].columns, ['id', 'body']);
  assert.deepEqual(results[2].rows, [
    [1, 'a'],
    [2, 'b'],
  ]);
  // The REST API sees the new table immediately.
  const rest = await s.app.inject({
    url: '/rest/v1/notes?select=body',
    remoteAddress: newIp(),
    headers: { apikey: service },
  });
  assert.equal(rest.json().length, 2);

  const log = await s.app.inject({
    url: '/sentinel/v1/audit-log?action=sql.execute',
    remoteAddress: newIp(),
    headers: { apikey: service },
  });
  assert.match(log.json()[0].detail.query, /CREATE TABLE public\.notes/);
});

test('SQL errors are returned with position, and roll back the whole batch', async () => {
  const r = await sql(`INSERT INTO public.notes (body) VALUES ('c'); SELECT nope FROM public.notes;`);
  assert.equal(r.statusCode, 200);
  assert.match(r.json().error.message, /column "nope" does not exist/);
  assert.ok(r.json().error.position);
  const count = await sql(`SELECT count(*)::int FROM public.notes`);
  assert.deepEqual(count.json().results[0].rows, [[2]]);
});

test('read-only mode allows reads, blocks writes, and cannot be escaped with COMMIT', async () => {
  assert.equal((await sql(`SELECT 1`, { read_only: true })).json().results[0].rows[0][0], 1);
  assert.match(
    (await sql(`DELETE FROM public.notes`, { read_only: true })).json().error.message,
    /read-only transaction/,
  );
  const escape = await sql(`COMMIT; DELETE FROM public.notes`, { read_only: true });
  assert.ok(escape.json().error, 'multi-statement escape must fail');
  assert.equal((await sql(`SET transaction_read_only = off`, { read_only: true })).json().error !== undefined, true);
  const count = await sql(`SELECT count(*)::int FROM public.notes`);
  assert.deepEqual(count.json().results[0].rows, [[2]]);
});

test('statement timeout and size limits', async () => {
  await sql(`SET statement_timeout = 0`); // a session SET can't outlast the request
  const slow = await sql(`SET LOCAL statement_timeout = '100ms'; SELECT pg_sleep(2)`);
  assert.match(slow.json().error.message, /statement timeout/);
  const big = await sql('SELECT 1 -- ' + 'x'.repeat(100_001));
  assert.equal(big.statusCode, 413);
  const many = await sql(`SELECT g FROM generate_series(1, 1500) g`);
  assert.equal(many.json().results[0].rows.length, 1000);
  assert.equal(many.json().results[0].truncated, true);
});

test('admin endpoints require the service key; SQL bodies from others are still WAF-inspected', async () => {
  assert.equal((await sql('SELECT 1', {}, anon)).statusCode, 403);
  for (const url of ['/admin/v1/overview', '/admin/v1/schema']) {
    assert.equal((await s.app.inject({ url, remoteAddress: newIp(), headers: { apikey: anon } })).statusCode, 403);
  }
  // Without a service key, an attack payload in the body is blocked by the WAF before auth even runs.
  const attack = await sql('SELECT 1 UNION SELECT password_hash FROM auth.users; SELECT pg_sleep(10)', {}, anon);
  assert.equal(attack.json().error, 'waf_blocked');
  // With the service key, the same SQL is allowed (it's the SQL editor).
  assert.equal((await sql('SELECT 1 UNION SELECT 2')).statusCode, 200);
});

test('schema endpoint reports columns, foreign keys, RLS and policies', async () => {
  await sql(`
    CREATE TABLE public.authors (id int PRIMARY KEY, name text NOT NULL);
    CREATE TABLE public.books (id int PRIMARY KEY, author_id int REFERENCES public.authors(id), title text);
    ALTER TABLE public.books ENABLE ROW LEVEL SECURITY;
    CREATE POLICY read_all ON public.books FOR SELECT USING (true);`);
  const r = await s.app.inject({ url: '/admin/v1/schema', remoteAddress: newIp(), headers: { apikey: service } });
  const books = r.json().tables.find((t: { name: string }) => t.name === 'books');
  assert.equal(books.rls_enabled, true);
  assert.deepEqual(books.primary_key, ['id']);
  assert.equal(books.foreign_keys[0].refTable, 'authors');
  assert.equal(books.policies[0].name, 'read_all');
  assert.equal(r.json().tables.find((t: { name: string }) => t.name === 'authors').rls_enabled, false);
});

test('overview summarizes the project', async () => {
  const r = await s.app.inject({ url: '/admin/v1/overview', remoteAddress: newIp(), headers: { apikey: service } });
  assert.equal(r.statusCode, 200);
  const o = r.json();
  assert.equal(o.version, s.ctx.cfg && (await import('../../src/version.js')).VERSION);
  assert.ok(o.counts.tables >= 3);
  assert.equal(typeof o.database.size, 'string'); // bigint as text
  assert.equal(o.auth.mail, 'memory');
});

test('Studio is off by default in production', () => {
  const prod = loadConfig({ NODE_ENV: 'production', STOPALAVA_JWT_SECRET: 'z'.repeat(20) + 'Q8#mP2$vL9@kX4!t' });
  assert.equal(prod.studioEnabled, false);
  assert.equal(loadConfig({}).studioEnabled, true);
  assert.equal(
    loadConfig({
      NODE_ENV: 'production',
      STOPALAVA_JWT_SECRET: 'z'.repeat(20) + 'Q8#mP2$vL9@kX4!t',
      STUDIO_ENABLED: 'true',
    }).studioEnabled,
    true,
  );
});
