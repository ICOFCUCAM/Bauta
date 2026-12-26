import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import pg from 'pg';
import { SignJWT } from 'jose';
import { loadConfig } from '../../src/config.js';
import { createServer, type Server } from '../../src/server.js';
import { checksumOf, coreMigrationsDir, listMigrations } from '../../src/db/migrate.js';
import { legacyText } from '../../src/legacy-name.js';

/**
 * Stopalava was renamed BautaBase. A database created under the old name (schema `stopalava`,
 * triggers and functions naming it, migrations recorded with the old text) upgrades itself on
 * the first start, and its data, secrets and issued tokens keep working.
 */
const ADMIN_URL = process.env.TEST_ADMIN_DATABASE_URL ?? 'postgres://postgres@127.0.0.1:5432/postgres';
const DB = 'bauta_test_rename';
const SECRET = 'test-secret-Kq8#vN2$pL5@wR9!zX3&mT6^bY1*cF4-hJ7';
const OLD = ['stopa', 'lava'].join('');
let s: Server | undefined;

after(async () => {
  await s?.close();
});

async function legacyDatabase(url: string) {
  const admin = new pg.Client({ connectionString: ADMIN_URL });
  await admin.connect();
  await admin.query(`DROP DATABASE IF EXISTS ${DB} WITH (FORCE)`);
  await admin.query(`CREATE DATABASE ${DB}`);
  await admin.end();
  // Exactly what the old migration runner did: its bookkeeping table, then each core migration
  // as it was written then, recorded with that text's checksum.
  const c = new pg.Client({ connectionString: url });
  await c.connect();
  await c.query(`CREATE SCHEMA ${OLD};
    CREATE TABLE ${OLD}.schema_migrations (source text NOT NULL, name text NOT NULL, checksum text NOT NULL,
      applied_at timestamptz NOT NULL DEFAULT now(), PRIMARY KEY (source, name));
    REVOKE ALL ON SCHEMA ${OLD} FROM PUBLIC;`);
  const files = await listMigrations(coreMigrationsDir());
  for (const f of files) {
    const sql = legacyText(await readFile(path.join(coreMigrationsDir(), f.name), 'utf8'));
    await c.query('BEGIN');
    await c.query(sql);
    await c.query(`INSERT INTO ${OLD}.schema_migrations (source, name, checksum) VALUES ('core', $1, $2)`, [
      f.name,
      checksumOf(sql),
    ]);
    await c.query('COMMIT');
  }
  // Data made under the old name: a realtime table and a vault secret.
  await c.query(`CREATE TABLE public.notes (id serial PRIMARY KEY, body text);
    SELECT realtime.enable('public.notes');
    GRANT ALL ON public.notes TO service_role; GRANT USAGE ON SEQUENCE public.notes_id_seq TO service_role;`);
  const vaultKey = createHmac('sha256', SECRET).update(`${OLD}-vault`).digest('hex');
  await c.query(`SELECT set_config('${OLD}.vault_key', $1, false)`, [vaultKey]);
  await c.query(`SELECT vault.create_secret('s3cr3t', 'legacy')`);
  await c.end();
  return files.length;
}

test('a database from before the rename upgrades itself on the first start', async () => {
  const url = new URL(ADMIN_URL);
  url.pathname = `/${DB}`;
  const count = await legacyDatabase(url.toString());

  // The old setting name still works, and is reported.
  for (const k of Object.keys(process.env)) if (k.startsWith('BAUTA_')) delete process.env[k];
  Object.assign(process.env, {
    DATABASE_URL: url.toString(),
    [`${OLD.toUpperCase()}_JWT_SECRET`]: SECRET,
    STORAGE_DIR: `/tmp/bauta-test-storage-${DB}`,
    SENTINEL_AUDIT_INTERVAL: '3600',
    MAIL_TRANSPORT: 'memory',
    BACKUP_DIR: `/tmp/bauta-test-backups-${DB}`,
    BACKUP_SCHEDULE: 'off',
  });
  const cfg = loadConfig();
  assert.deepEqual(cfg.legacyEnv, [`${OLD.toUpperCase()}_JWT_SECRET`]);
  assert.equal(cfg.jwtSecret, SECRET);
  s = await createServer(cfg, { logger: false });
  const q = (sql: string, params: unknown[] = []) => s!.ctx.db.query(sql, params);

  // Schema renamed; every migration recognised (none run again), recorded under the new checksums.
  const schemas = await q(`SELECT nspname FROM pg_namespace WHERE nspname IN ('bauta', '${OLD}') ORDER BY 1`);
  assert.deepEqual(
    schemas.rows.map((r) => r.nspname),
    ['bauta'],
  );
  const recorded = await q(`SELECT name, checksum FROM bauta.schema_migrations WHERE source = 'core' ORDER BY name`);
  assert.equal(recorded.rowCount, count);
  const files = await listMigrations(coreMigrationsDir());
  assert.deepEqual(
    recorded.rows.map((r) => r.checksum),
    files.map((f) => f.checksum),
  );

  // No function, trigger, event trigger or constraint names the old schema any more.
  const leftovers = await q(
    `SELECT p.oid::regprocedure::text AS what FROM pg_proc p
      WHERE p.prokind IN ('f', 'p') AND p.pronamespace NOT IN ('pg_catalog'::regnamespace, 'information_schema'::regnamespace)
        AND pg_get_functiondef(p.oid) ~* '${OLD}'
     UNION ALL SELECT tgname FROM pg_trigger WHERE tgname ~* '${OLD}'
     UNION ALL SELECT evtname FROM pg_event_trigger WHERE evtname ~* '${OLD}'
     UNION ALL SELECT conname FROM pg_constraint WHERE contype = 'c' AND pg_get_constraintdef(oid) ~* '${OLD}'`,
  );
  assert.deepEqual(leftovers.rows, []);
  const trig = await q(`SELECT tgname FROM pg_trigger WHERE tgrelid = 'public.notes'::regclass AND NOT tgisinternal`);
  assert.deepEqual(
    trig.rows.map((r) => r.tgname),
    ['bauta_realtime'],
  );

  // Data still works: the realtime trigger fires on writes, the vault secret decrypts.
  await q(`INSERT INTO public.notes (body) VALUES ('after the rename')`);
  const secret = await q(`SELECT decrypted_secret FROM vault.decrypted_secrets WHERE name = 'legacy'`);
  assert.equal(secret.rows[0].decrypted_secret, 's3cr3t');

  // A key issued under the old name is still accepted.
  const old = await new SignJWT({ role: 'service_role' })
    .setProtectedHeader({ alg: 'HS256', typ: 'JWT' })
    .setIssuer(OLD)
    .setIssuedAt()
    .setExpirationTime('1h')
    .sign(new TextEncoder().encode(SECRET));
  const r = await s.app.inject({
    method: 'GET',
    url: '/rest/v1/notes',
    headers: { apikey: old, authorization: `Bearer ${old}` },
  });
  assert.equal(r.statusCode, 200, r.body);
  assert.equal(r.json()[0].body, 'after the rename');

  // Starting again changes nothing.
  await s.close();
  s = await createServer(loadConfig(), { logger: false });
  const again = await s.ctx.db.query(`SELECT count(*)::int AS n FROM bauta.schema_migrations`);
  assert.equal(again.rows[0].n, count);
});
