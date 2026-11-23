import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { rm } from 'node:fs/promises';
import pg from 'pg';
import { loadConfig } from '../../src/config.js';
import { createServer, type Server } from '../../src/server.js';

/**
 * Backups as the recommended production setup: Stopalava connected as a dedicated
 * non-superuser owner role (scripts/bootstrap-roles.sql), without CREATEDB.
 */
const ADMIN_URL = process.env.TEST_ADMIN_DATABASE_URL ?? 'postgres://postgres@127.0.0.1:5432/postgres';
const DB = 'stopalava_test_backups_owner';
const OWNER = 'stopalava_test_owner';
let s: Server;

async function asAdmin(sql: string, db = 'postgres') {
  const u = new URL(ADMIN_URL);
  u.pathname = `/${db}`;
  const c = new pg.Client({ connectionString: u.toString() });
  await c.connect();
  try {
    await c.query(sql);
  } finally {
    await c.end();
  }
}

before(async () => {
  await rm(`/tmp/stopalava-test-backups-${DB}`, { recursive: true, force: true });
  await rm(`/tmp/stopalava-test-storage-${DB}`, { recursive: true, force: true });
  await asAdmin(`DROP DATABASE IF EXISTS ${DB} WITH (FORCE)`);
  await asAdmin(`
    DO $$ BEGIN
      IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = '${OWNER}') THEN
        CREATE ROLE ${OWNER} LOGIN PASSWORD 'owner-test-password';
      END IF;
      IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN CREATE ROLE anon NOLOGIN NOINHERIT; END IF;
      IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN CREATE ROLE authenticated NOLOGIN NOINHERIT; END IF;
      IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN CREATE ROLE service_role NOLOGIN NOINHERIT BYPASSRLS; END IF;
    END $$;
    GRANT anon, authenticated, service_role TO ${OWNER};
  `);
  await asAdmin(`CREATE DATABASE ${DB}`);
  await asAdmin(`GRANT CREATE ON DATABASE ${DB} TO ${OWNER}`);
  await asAdmin(`ALTER SCHEMA public OWNER TO ${OWNER}`, DB);
  const url = new URL(ADMIN_URL);
  url.username = OWNER;
  url.password = 'owner-test-password';
  url.pathname = `/${DB}`;
  Object.assign(process.env, {
    DATABASE_URL: url.toString(),
    STOPALAVA_JWT_SECRET: 'test-secret-Kq8#vN2$pL5@wR9!zX3&mT6^bY1*cF4-hJ7',
    STORAGE_DIR: `/tmp/stopalava-test-storage-${DB}`,
    SENTINEL_AUDIT_INTERVAL: '3600',
    MAIL_TRANSPORT: 'memory',
    BACKUP_DIR: `/tmp/stopalava-test-backups-${DB}`,
    BACKUP_SCHEDULE: 'off',
  });
  s = await createServer(loadConfig(), { logger: false });
});

after(async () => {
  await s?.close();
  await asAdmin(`DROP DATABASE IF EXISTS ${DB} WITH (FORCE)`);
});

test('as a non-superuser owner: backup, skipped test restore (no CREATEDB), and an in-place restore', async () => {
  await s.ctx.db.query(`
    CREATE TABLE public.notes (id serial PRIMARY KEY, body text NOT NULL);
    ALTER TABLE public.notes ENABLE ROW LEVEL SECURITY;
    CREATE POLICY read_all ON public.notes FOR SELECT USING (true);
    GRANT SELECT ON public.notes TO anon;
    INSERT INTO public.notes (body) SELECT 'note ' || g FROM generate_series(1, 40) g;
  `);
  await s.ctx.schema.load();
  const before = await s.app.inject({
    url: '/rest/v1/notes?select=id&limit=1',
    headers: { apikey: await s.ctx.jwt.anonKey },
  });
  assert.equal(before.statusCode, 200, before.body);
  const grantsBefore = await s.ctx.db.query(
    `SELECT grantee, privilege_type FROM information_schema.role_table_grants WHERE table_name = 'notes' ORDER BY 1, 2`,
  );
  const b = await s.backups.create('manual');
  assert.equal(b.state, 'completed', b.error);
  assert.equal(b.verification?.status, 'skipped', 'reported as skipped, never as passed');
  assert.match(b.verification!.details.join(' '), /CREATEDB/);

  await s.ctx.db.query(`DELETE FROM public.notes; DROP POLICY read_all ON public.notes`);
  const r = await s.backups.restore(b.id, { mode: 'in_place', confirm: b.id });
  assert.ok(r.safety_backup);
  assert.equal((await s.ctx.db.query(`SELECT count(*)::int AS n FROM public.notes`)).rows[0].n, 40);
  const policies = await s.ctx.db.query(`SELECT policyname FROM pg_policies WHERE tablename = 'notes'`);
  assert.deepEqual(
    policies.rows.map((x) => x.policyname),
    ['read_all'],
  );
  const grantsAfter = await s.ctx.db.query(
    `SELECT grantee, privilege_type FROM information_schema.role_table_grants WHERE table_name = 'notes' ORDER BY 1, 2`,
  );
  assert.deepEqual(grantsAfter.rows, grantsBefore.rows, 'table privileges are restored');
  // The restored project still works through the API.
  await s.ctx.schema.load();
  const res = await s.app.inject({
    url: '/rest/v1/notes?select=id&limit=1',
    headers: { apikey: await s.ctx.jwt.anonKey },
  });
  assert.equal(res.statusCode, 200, res.body);
  assert.equal(JSON.parse(res.body).length, 1);
});
