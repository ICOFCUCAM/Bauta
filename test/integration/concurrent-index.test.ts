import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import pg from 'pg';
import { Database } from '../../src/db/index.js';
import { ConcurrentIndexes } from '../../src/db/concurrent-index.js';
const ADMIN_URL = process.env.TEST_ADMIN_DATABASE_URL ?? 'postgres://postgres@127.0.0.1:5432/postgres';

// M6.13: indexes built in the background with CREATE INDEX CONCURRENTLY, so writes carry on. The
// HNSW indexes of vector buckets use this; pgvector isn't installed here, so a plain index whose
// expression is slow to compute stands in for a slow HNSW build.
const NAME = 'bauta_test_concurrent_index';
let db: Database;
let url: string;

before(async () => {
  const admin = new pg.Client({ connectionString: ADMIN_URL });
  await admin.connect();
  await admin.query(`DROP DATABASE IF EXISTS ${NAME} WITH (FORCE)`);
  await admin.query(`CREATE DATABASE ${NAME}`);
  await admin.end();
  const u = new URL(ADMIN_URL);
  u.pathname = `/${NAME}`;
  url = u.toString();
  db = new Database(url, 5);
  await db.query(`
    CREATE TABLE public.items (id serial PRIMARY KEY, n int NOT NULL, tag text);
    INSERT INTO public.items (n) SELECT g FROM generate_series(1, 3000) g;
    -- About 1 ms a row: a build that takes a few seconds.
    CREATE FUNCTION public.slow(x int) RETURNS int LANGUAGE plpgsql IMMUTABLE AS
      $$ BEGIN PERFORM pg_sleep(0.001); RETURN x; END $$;`);
});

after(async () => {
  await db?.close();
});

async function insertWithin(ms: number) {
  const c = new pg.Client({ connectionString: url });
  await c.connect();
  try {
    await c.query(`SET lock_timeout = '${ms}ms'`);
    const t = performance.now();
    await c.query(`INSERT INTO public.items (n) VALUES (-1)`);
    return performance.now() - t;
  } finally {
    await c.end();
  }
}

test('a plain CREATE INDEX blocks writes (what the test detects)', async () => {
  const c = new pg.Client({ connectionString: url });
  await c.connect();
  const build = c.query(`CREATE INDEX items_plain ON public.items (public.slow(n))`);
  await new Promise((r) => setTimeout(r, 300));
  await assert.rejects(insertWithin(300), /lock timeout/);
  await build;
  await c.query(`DROP INDEX public.items_plain`);
  await c.end();
});

test('a concurrent build leaves writes free, is single-flight and ends valid', async () => {
  const ix = new ConcurrentIndexes(db);
  const first = ix.ensure('public', 'items_slow', 'public.items (public.slow(n))');
  assert.equal(ix.ensure('public', 'items_slow', 'public.items (public.slow(n))'), first, 'one build at a time');
  await new Promise((r) => setTimeout(r, 300));
  assert.ok(ix.building('public', 'items_slow'), 'still building');
  // Writes go through while it builds.
  for (let i = 0; i < 3; i++) assert.ok((await insertWithin(500)) < 500);
  await first;
  const v = await db.query(`SELECT indisvalid FROM pg_index WHERE indexrelid = 'public.items_slow'::regclass`);
  assert.equal(v.rows[0].indisvalid, true);
  // Once valid, ensure is free (no query).
  await ix.ensure('public', 'items_slow', 'public.items (public.slow(n))');
  await ix.drop('public', 'items_slow');
  assert.equal((await db.query(`SELECT to_regclass('public.items_slow') AS r`)).rows[0].r, null);
  await assert.rejects(ix.drop('public', 'bad"name'), /invalid index name/);
  await assert.rejects(ix.ensure('public', 'x; DROP TABLE items', 'public.items (n)'), /invalid index name/);
});

test('an invalid index left by a failed build is replaced', async () => {
  // A concurrent unique build over duplicates fails and leaves an invalid index behind.
  await db.query(`UPDATE public.items SET tag = 'dup' WHERE id <= 2`);
  await assert.rejects(
    db.query(`CREATE UNIQUE INDEX CONCURRENTLY items_tag ON public.items (tag)`),
    /duplicate|could not create unique/,
  );
  assert.equal(
    (await db.query(`SELECT indisvalid FROM pg_index WHERE indexrelid = 'public.items_tag'::regclass`)).rows[0]
      .indisvalid,
    false,
  );
  await db.query(`UPDATE public.items SET tag = NULL WHERE id = 2`);
  const logs: string[] = [];
  const ix = new ConcurrentIndexes(db, (m) => logs.push(m));
  await ix.ensure('public', 'items_tag', 'public.items (tag)');
  assert.equal(
    (await db.query(`SELECT indisvalid FROM pg_index WHERE indexrelid = 'public.items_tag'::regclass`)).rows[0]
      .indisvalid,
    true,
  );
  assert.ok(
    logs.some((l) => /replacing an invalid index/.test(l)),
    logs.join('\n'),
  );
  // A failing build is recorded, not thrown into the request that started it.
  await ix.ensure('public', 'items_bad', 'public.items (no_such_column)');
  assert.match(ix.failures.get('public.items_bad') ?? '', /no_such_column/);
});
