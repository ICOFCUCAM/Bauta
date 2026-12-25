import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import pg from 'pg';
import type { Server } from '../../src/server.js';
import { freshServer, newIp } from './helpers.js';

/** Database branches (design 10): copy, diff, conflicts, merge as a migration, expiry. */
const DB = 'bauta_test_branches';
let s: Server;
let service: string;

before(async () => {
  s = await freshServer(DB, { BRANCH_MAX: '3' });
  service = await s.ctx.jwt.serviceKey;
  await s.ctx.db.query(`
    CREATE TABLE public.items (id int PRIMARY KEY, name text);
    INSERT INTO public.items VALUES (1, 'one'), (2, 'two');
    ALTER TABLE public.items ENABLE ROW LEVEL SECURITY;
    CREATE POLICY read_all ON public.items FOR SELECT USING (true);
    GRANT SELECT ON public.items TO anon;
    INSERT INTO auth.users (email) VALUES ('private@example.com');
  `);
});

after(async () => {
  for (const b of await s.branches.list()) await s.branches.remove(b.name).catch(() => {});
  await s.close();
});

const req = (method: 'GET' | 'POST' | 'DELETE', url: string, payload?: object) =>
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

test(
  'a branch copies the schema (and grants, policies), not the data; with_data copies app data only',
  { skip: !process.env.PG_BIN_DIR && 'PG_BIN_DIR not set' },
  async () => {
    const r = await req('POST', '/admin/v1/branches', { name: 'feature-a' });
    assert.equal(r.statusCode, 201, r.body);
    const b = r.json();
    assert.equal(b.database, `${DB}_branch_feature_a`);
    assert.match(b.connection, /\[YOUR-PASSWORD\]@.*\/bauta_test_branches_branch_feature_a$/);
    assert.ok(b.expires_at, 'branches expire by default');
    assert.deepEqual(await onBranch(b.database, `SELECT count(*)::int AS n FROM public.items`), [{ n: 0 }]);
    assert.deepEqual(
      await onBranch(b.database, `SELECT polname FROM pg_policy WHERE polrelid = 'public.items'::regclass`),
      [{ polname: 'read_all' }],
    );
    assert.deepEqual(await onBranch(b.database, `SELECT has_table_privilege('anon', 'public.items', 'SELECT') AS ok`), [
      { ok: true },
    ]);
    assert.ok(
      (await onBranch(b.database, `SELECT count(*)::int AS n FROM bauta.schema_migrations`))[0].n > 10,
      'migration history copied',
    );
    // Right after creation, nothing differs.
    const d = (await req('GET', '/admin/v1/branches/feature-a/diff')).json();
    assert.deepEqual(
      [d.branch_changes.length, d.main_changes.length, d.conflicts.length, d.migration],
      [0, 0, 0, null],
    );

    const wd = await req('POST', '/admin/v1/branches', { name: 'with-data', with_data: true, hours: 0 });
    assert.equal(wd.statusCode, 201, wd.body);
    assert.equal(wd.json().expires_at, null);
    assert.deepEqual(await onBranch(wd.json().database, `SELECT count(*)::int AS n FROM public.items`), [{ n: 2 }]);
    assert.deepEqual(
      await onBranch(wd.json().database, `SELECT count(*)::int AS n FROM auth.users`),
      [{ n: 0 }],
      'users are never copied',
    );

    assert.equal((await req('POST', '/admin/v1/branches', { name: 'feature-a' })).statusCode, 409);
    assert.equal((await req('POST', '/admin/v1/branches', { name: 'Bad Name' })).statusCode, 400);
    await req('POST', '/admin/v1/branches', { name: 'third' });
    assert.equal((await req('POST', '/admin/v1/branches', { name: 'fourth' })).statusCode, 409, 'BRANCH_MAX');
    assert.equal((await req('DELETE', '/admin/v1/branches/third')).statusCode, 204);
    assert.equal((await req('DELETE', '/admin/v1/branches/with-data')).statusCode, 204);
    const gone = await s.ctx.db.query(`SELECT 1 FROM pg_database WHERE datname = $1`, [wd.json().database]);
    assert.equal(gone.rowCount, 0);
  },
);

test(
  'diff, conflicts and merge as a recorded migration',
  { skip: !process.env.PG_BIN_DIR && 'PG_BIN_DIR not set' },
  async () => {
    const b = (await s.branches.list()).find((x) => x.name === 'feature-a')!;
    await onBranch(
      b.database,
      `ALTER TABLE public.items ADD COLUMN price numeric; CREATE TABLE public.tags (id int PRIMARY KEY, label text)`,
    );
    // Main changes something else meanwhile: no conflict.
    await s.ctx.db.query(`CREATE INDEX items_name_idx ON public.items (name)`);
    let d = (await req('GET', '/admin/v1/branches/feature-a/diff')).json();
    assert.deepEqual(d.branch_changes.map((c: { object: string }) => c.object).sort(), [
      'public.items.price',
      'public.tags',
    ]);
    assert.ok(d.main_changes.some((c: { object: string }) => /items_name_idx/.test(c.object)));
    assert.deepEqual(d.conflicts, []);
    assert.match(d.migration.up, /ADD COLUMN "price" numeric/);
    // What the merge does to API clients (M6.1): only additions.
    assert.deepEqual(
      d.api_impact.changes.map((c: { level: string; object: string }) => `${c.level} ${c.object}`),
      ['addition items.price', 'addition tags'],
    );

    // Now main also changes items.price: a conflict, and the merge is refused.
    await s.ctx.db.query(`ALTER TABLE public.items ADD COLUMN price int`);
    d = (await req('GET', '/admin/v1/branches/feature-a/diff')).json();
    assert.deepEqual(
      d.conflicts.map((c: { object: string }) => c.object),
      ['public.items.price'],
    );
    const refused = await req('POST', '/admin/v1/branches/feature-a/merge', { migration_name: '0001_feature_a.sql' });
    assert.equal(refused.statusCode, 409);
    assert.equal(refused.json().error, 'conflicts');

    // Resolve: drop main's column, then merge.
    await s.ctx.db.query(`ALTER TABLE public.items DROP COLUMN price`);
    const m = await req('POST', '/admin/v1/branches/feature-a/merge', { migration_name: '0001_feature_a.sql' });
    assert.equal(m.statusCode, 200, m.body);
    assert.equal(m.json().changes, 2);
    const cols = await s.ctx.db.query(
      `SELECT data_type FROM information_schema.columns WHERE table_name = 'items' AND column_name = 'price'`,
    );
    assert.equal(cols.rows[0].data_type, 'numeric');
    assert.equal((await s.ctx.db.query(`SELECT to_regclass('public.tags') IS NOT NULL AS ok`)).rows[0].ok, true);
    const rec = await s.ctx.db.query(
      `SELECT down_sql IS NOT NULL AS has_down FROM bauta.schema_migrations WHERE name = '0001_feature_a.sql'`,
    );
    assert.equal(rec.rows[0].has_down, true, 'a reversible merge keeps its down migration');
    const listed = (await req('GET', '/admin/v1/branches'))
      .json()
      .find((x: { name: string }) => x.name === 'feature-a');
    assert.equal(listed.merged_as, '0001_feature_a.sql');
    assert.equal(
      (await req('POST', '/admin/v1/branches/feature-a/merge', { migration_name: '0002_again.sql' })).json().error,
      'nothing_to_merge',
    );
  },
);

test('expiry removes old branches', { skip: !process.env.PG_BIN_DIR && 'PG_BIN_DIR not set' }, async () => {
  await req('POST', '/admin/v1/branches', { name: 'short', hours: 1 });
  await s.ctx.db.query(`UPDATE bauta.branches SET expires_at = now() - interval '1 minute' WHERE name = 'short'`);
  const removed = await s.branches.expire();
  assert.ok(removed.includes('short'));
  assert.equal((await req('GET', '/admin/v1/branches/short/diff')).statusCode, 404);
});
