import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import pg from 'pg';
import type { Server } from '../../src/server.js';
import { ddlFor } from '../../src/schema/ddl.js';
import { freshServer, newIp } from './helpers.js';

// M6.6: typed schema changes instead of SQL text.
let s: Server;
let service: string;
let anon: string;

before(async () => {
  s = await freshServer('bauta_test_ddl');
  service = await s.ctx.jwt.serviceKey;
  anon = await s.ctx.jwt.anonKey;
});

after(async () => {
  await s?.close();
});

const ddl = (body: unknown, key = service) =>
  s.app.inject({
    method: 'POST',
    url: '/admin/v1/database/ddl',
    headers: { apikey: key, authorization: `Bearer ${key}` },
    payload: body as object,
    remoteAddress: newIp(),
  });

test('operations become quoted SQL; nothing runs without apply', async () => {
  const r = await ddl({
    operations: [
      {
        op: 'create_table',
        table: 'Orders "2026"',
        columns: [
          { name: 'id', type: 'bigint generated always as identity', primary_key: true },
          { name: 'state', type: 'text', nullable: false, default: "'draft'" },
          { name: 'total', type: 'numeric(10, 2)' },
          { name: 'tags', type: 'text[]' },
        ],
      },
    ],
  });
  assert.equal(r.statusCode, 200, r.body);
  const b = r.json();
  assert.equal(b.applied, false);
  assert.match(b.sql, /CREATE TABLE "public"\."Orders ""2026"""/);
  assert.match(b.sql, /"state" text NOT NULL DEFAULT 'draft'/);
  assert.match(b.sql, /ENABLE ROW LEVEL SECURITY/, 'row level security on by default');
  assert.equal(b.risk, 'safe');
  assert.equal((await s.ctx.db.query(`SELECT to_regclass('public."Orders ""2026"""') AS r`)).rows[0].r, null);
});

test('apply: tables, columns, indexes built concurrently; the API sees the change', async () => {
  const r = await ddl({
    apply: true,
    operations: [
      {
        op: 'create_table',
        table: 'authors',
        columns: [
          { name: 'id', type: 'int8', primary_key: true },
          { name: 'name', type: 'text', nullable: false },
        ],
        rls: false,
        comment: "People who write ('authors')",
      },
      {
        op: 'create_table',
        table: 'books',
        columns: [
          { name: 'id', type: 'int8', primary_key: true },
          { name: 'author_id', type: 'int8', references: { table: 'authors', on_delete: 'cascade' } },
          { name: 'title', type: 'text' },
        ],
        rls: false,
      },
      { op: 'add_column', table: 'books', column: { name: 'published', type: 'timestamptz', default: 'now()' } },
      { op: 'create_index', table: 'books', columns: ['author_id', 'published'], name: 'books_author_published' },
      { op: 'alter_column', table: 'books', column: 'title', nullable: false, default: "'untitled'" },
      { op: 'rename_column', table: 'books', column: 'published', to: 'published_at' },
    ],
  });
  assert.equal(r.statusCode, 200, r.body);
  assert.equal(r.json().applied, true);
  const ix = await s.ctx.db.query(
    `SELECT indisvalid, pg_get_indexdef(indexrelid) AS def FROM pg_index WHERE indexrelid = 'public.books_author_published'::regclass`,
  );
  assert.equal(ix.rows[0].indisvalid, true);
  assert.match(ix.rows[0].def, /author_id, published_at/);
  assert.equal(
    (await s.ctx.db.query(`SELECT obj_description('public.authors'::regclass) AS c`)).rows[0].c,
    "People who write ('authors')",
  );
  // The schema cache reloaded: the new table is in the API at once.
  await s.ctx.db.query(`GRANT SELECT ON public.books TO anon`);
  await s.ctx.schema.load();
  const api = await s.app.inject({
    url: '/rest/v1/books?select=id,title,published_at',
    headers: { apikey: anon },
    remoteAddress: newIp(),
  });
  assert.equal(api.statusCode, 200, api.body);
  // Dropping a column is flagged as dangerous before it runs.
  const plan = await ddl({ operations: [{ op: 'drop_column', table: 'books', column: 'title' }] });
  assert.equal(plan.json().risk, 'danger');
});

test('one failing operation changes nothing', async () => {
  const r = await ddl({
    apply: true,
    operations: [
      { op: 'create_table', table: 'kept_out', columns: [{ name: 'id', type: 'int' }] },
      { op: 'add_column', table: 'no_such_table', column: { name: 'x', type: 'int' } },
    ],
  });
  assert.equal(r.statusCode, 400);
  assert.equal(r.json().code, 'ddl_failed');
  assert.match(r.json().message, /no_such_table.*Nothing was changed/);
  assert.equal((await s.ctx.db.query(`SELECT to_regclass('public.kept_out') AS r`)).rows[0].r, null);
  // Across a concurrent index, the answer says how far it got.
  const partial = await ddl({
    apply: true,
    operations: [
      { op: 'create_table', table: 'part_one', columns: [{ name: 'id', type: 'int' }] },
      { op: 'create_index', table: 'part_one', columns: ['id'] },
      { op: 'add_column', table: 'no_such_table', column: { name: 'x', type: 'int' } },
    ],
  });
  assert.equal(partial.statusCode, 400);
  assert.match(partial.json().message, /The first 3 of 4 statements were applied/);
  assert.ok((await s.ctx.db.query(`SELECT to_regclass('public.part_one') AS r`)).rows[0].r);
});

test('a held lock times out instead of queueing writes behind it', async () => {
  const holder = new pg.Client({ connectionString: s.ctx.cfg.databaseUrl });
  await holder.connect();
  await holder.query(`BEGIN; LOCK TABLE public.authors IN ACCESS SHARE MODE`);
  try {
    const t = performance.now();
    const r = await ddl({
      apply: true,
      lock_timeout_ms: 300,
      operations: [{ op: 'add_column', table: 'authors', column: { name: 'bio', type: 'text' } }],
    });
    assert.equal(r.statusCode, 409, r.body);
    assert.equal(r.json().code, 'lock_timeout');
    assert.ok(performance.now() - t < 5000);
  } finally {
    await holder.query('ROLLBACK');
    await holder.end();
  }
});

test('names, types and expressions are checked; only the owner may apply', async () => {
  const bad = async (o: unknown, re: RegExp) => {
    const r = await ddl({ operations: [o] });
    assert.equal(r.statusCode, 400, JSON.stringify(o));
    assert.match(r.json().message, re);
  };
  await bad(
    { op: 'add_column', table: 'authors', column: { name: 'x', type: 'int; DROP TABLE authors' } },
    /not a type name/,
  );
  await bad(
    { op: 'add_column', table: 'authors', column: { name: 'x', type: 'int', default: '1); DROP TABLE authors; --' } },
    /one expression/,
  );
  await bad(
    { op: 'add_column', table: 'authors', column: { name: 'x', type: 'int', default: '1 /* swallow' } },
    /one expression/,
  );
  await bad({ op: 'nuke', table: 'authors' }, /op must be one of/);
  await bad({ op: 'drop_table', table: '' }, /operations\[0\]: table must be a name/);
  await bad({ op: 'alter_column', table: 'authors', column: 'name' }, /needs type, nullable or default/);
  // A quote in a name stays inside the name.
  assert.match(
    ddlFor({ op: 'drop_table', table: 'x"; DROP TABLE authors; --' })[0].sql,
    /^DROP TABLE "public"\."x""; DROP TABLE authors; --"$/,
  );
  // The anon key may not use it.
  assert.equal((await ddl({ operations: [{ op: 'drop_table', table: 'authors' }] }, anon)).statusCode, 403);
  assert.ok((await s.ctx.db.query(`SELECT to_regclass('public.authors') AS r`)).rows[0].r);
});
