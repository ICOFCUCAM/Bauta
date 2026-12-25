import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import pg from 'pg';
import { applyMigrations, migrationLockTimeout, MigrationError } from '../../src/db/migrate.js';

/**
 * M2.6: a migration behind a long transaction fails fast (lock_timeout) instead of queueing every
 * query on the table behind it; nothing is recorded and it applies once the lock is gone.
 */
const ADMIN_URL = process.env.TEST_ADMIN_DATABASE_URL ?? 'postgres://postgres@127.0.0.1:5432/postgres';
const DB = 'bauta_test_migration_lock_timeout';
const url = ADMIN_URL.replace(/\/[^/]*$/, `/${DB}`);
let pool: pg.Pool;

before(async () => {
  const admin = new pg.Client({ connectionString: ADMIN_URL });
  await admin.connect();
  await admin.query(`DROP DATABASE IF EXISTS ${DB} WITH (FORCE)`);
  await admin.query(`CREATE DATABASE ${DB}`);
  await admin.end();
  pool = new pg.Pool({ connectionString: url, max: 4 });
  await pool.query(`CREATE SCHEMA bauta; CREATE TABLE public.orders (id int PRIMARY KEY)`);
});
after(async () => {
  await pool?.end();
});

const sql = 'ALTER TABLE public.orders ADD COLUMN note text;';
const files = [{ name: '0001_note.sql', sql, checksum: 'c1' }];

test('the setting is checked', () => {
  assert.equal(migrationLockTimeout(undefined), '10s');
  assert.equal(migrationLockTimeout('500ms'), '500ms');
  assert.equal(migrationLockTimeout('0'), '0');
  assert.throws(() => migrationLockTimeout('soon'), MigrationError);
  assert.throws(() => migrationLockTimeout('1; DROP TABLE x'), MigrationError);
});

test('a migration behind a long transaction fails fast, records nothing, and applies later', async () => {
  const holder = await pool.connect();
  await holder.query('BEGIN');
  await holder.query('SELECT * FROM public.orders'); // a reader holds ACCESS SHARE until it ends
  const started = Date.now();
  try {
    await assert.rejects(
      applyMigrations(pool, [{ source: 'app', files }], { lockTimeout: '300ms' }),
      (e: Error) =>
        e instanceof MigrationError && /lock timeout/i.test(e.message) && /MIGRATION_LOCK_TIMEOUT/.test(e.message),
    );
    assert.ok(Date.now() - started < 5000, 'it failed within seconds, not when the transaction ended');
  } finally {
    await holder.query('ROLLBACK');
    holder.release();
  }
  const recorded = await pool.query(`SELECT count(*)::int AS n FROM bauta.schema_migrations`);
  assert.equal(recorded.rows[0].n, 0);
  const cols = await pool.query(
    `SELECT 1 FROM information_schema.columns WHERE table_name = 'orders' AND column_name = 'note'`,
  );
  assert.equal(cols.rowCount, 0);

  // The pool's connection doesn't keep the setting.
  const r = await applyMigrations(pool, [{ source: 'app', files }], { lockTimeout: '300ms' });
  assert.deepEqual(r.applied, [{ source: 'app', name: '0001_note.sql' }]);
  const timeouts = await Promise.all([1, 2, 3, 4].map(() => pool.query(`SHOW lock_timeout`)));
  assert.ok(timeouts.every((t) => t.rows[0].lock_timeout === '0'));
});
