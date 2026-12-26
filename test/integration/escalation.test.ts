import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import pg from 'pg';
import { CUSTOM_ROLE_EXCLUDED, ROLES } from '../../src/admin/access.js';
import { DEFAULT_PROTECTED, PrivilegedAccess } from '../../src/admin/privileged.js';
import { loadConfig } from '../../src/config.js';
import { createServer, type Server } from '../../src/server.js';
import { freshServer, newIp } from './helpers.js';

/**
 * M1.13 (D-4): a developer can't become an owner. Their SQL runs as the restricted SQL role
 * (DATABASE_SQL_URL), owner-level SQL routes need sql:owner, and code that runs with the service
 * key needs functions:privileged.
 */
const DB = 'bauta_test_escalation';
const SQL_ROLE = 'bauta_sql_test';
const ADMIN_URL = process.env.TEST_ADMIN_DATABASE_URL ?? 'postgres://postgres@127.0.0.1:5432/postgres';
let s: Server;
let service: string;
let dev: string;

const call = (method: string, url: string, key: string, payload?: object) =>
  s.app.inject({ method: method as 'GET', url, payload, headers: { apikey: key }, remoteAddress: newIp() });
const sql = (key: string, query: string, readOnly = false, server = s) =>
  server.app
    .inject({
      method: 'POST',
      url: '/admin/v1/sql',
      payload: { query, read_only: readOnly },
      headers: { apikey: key },
      remoteAddress: newIp(),
    })
    .then((r) => ({ status: r.statusCode, body: r.json() }));

before(async () => {
  const admin = new pg.Client({ connectionString: ADMIN_URL });
  await admin.connect();
  await admin.query(`DO $$ BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = '${SQL_ROLE}') THEN
      CREATE ROLE ${SQL_ROLE} LOGIN NOINHERIT;
    END IF; END $$`);
  await admin.end();
  const url = new URL(ADMIN_URL);
  url.username = SQL_ROLE;
  url.pathname = `/${DB}`;
  s = await freshServer(DB, { DATABASE_SQL_URL: url.toString(), FUNCTIONS_DIR: `/tmp/bauta-test-functions-${DB}` });
  service = await s.ctx.jwt.serviceKey;
  await s.ctx.db.query(`
    CREATE TABLE public.invoices (id serial PRIMARY KEY, total numeric NOT NULL);
    INSERT INTO public.invoices (total) VALUES (100);
    INSERT INTO auth.users (email, password_hash) VALUES ('someone@example.com', 'not-a-real-hash');
  `);
  // A table created after the start: the owner's default privileges reach the SQL role too.
  const r = await call('POST', '/admin/v1/tokens', service, { name: 'dev', role: 'developer' });
  assert.equal(r.statusCode, 201, r.body);
  dev = r.json().token;
});

after(async () => {
  await s?.close();
});

test('the developer role can no longer run SQL as the owner or deploy service-key code', () => {
  const developer: readonly string[] = ROLES.developer;
  assert.ok(developer.includes('sql:write'));
  assert.ok(!developer.includes('sql:owner'));
  assert.ok(!developer.includes('functions:privileged'));
  assert.ok((ROLES.owner as readonly string[]).includes('sql:owner'));
  assert.ok(CUSTOM_ROLE_EXCLUDED.includes('sql:owner') && CUSTOM_ROLE_EXCLUDED.includes('functions:privileged'));
});

test("a developer's SQL runs as the restricted role: app tables yes, BautaBase's own tables no", async () => {
  const who = await sql(dev, 'SELECT current_user AS u');
  assert.equal(who.body.results[0].rows[0][0], SQL_ROLE);
  assert.notEqual((await sql(service, 'SELECT current_user AS u')).body.results[0].rows[0][0], SQL_ROLE);

  // The escalation: make yourself an owner, or read the tokens.
  const promote = await sql(dev, `UPDATE bauta.admin_members SET role = 'owner'`);
  assert.equal(promote.body.error?.code, '42501', JSON.stringify(promote.body));
  const tokens = await sql(dev, 'SELECT token_hash FROM bauta.access_tokens', true);
  assert.equal(tokens.body.error?.code, '42501', 'read-only too');
  for (const q of [
    'SELECT * FROM sentinel.events',
    'SELECT * FROM auth.refresh_tokens',
    'SELECT password_hash FROM auth.users',
    'SELECT * FROM bauta.function_secrets',
  ])
    assert.equal((await sql(dev, q, true)).body.error?.code, '42501', q);
  // No way back to the owner within the session.
  assert.ok((await sql(dev, `SET ROLE postgres`)).body.error);
  const reset = await sql(dev, 'RESET ROLE; SELECT current_user');
  assert.equal(reset.body.results.at(-1).rows[0][0], SQL_ROLE);

  // What developers do need: app tables, auth.users' safe columns, foreign keys to users.
  const users = await sql(dev, 'SELECT id, email FROM auth.users', true);
  assert.equal(users.status, 200, JSON.stringify(users.body));
  assert.equal(users.body.results[0].rows.length, 1);
  assert.equal((await sql(dev, 'UPDATE public.invoices SET total = 120')).body.results[0].row_count, 1);
  const made = await sql(
    dev,
    `CREATE TABLE public.notes (id serial PRIMARY KEY, user_id uuid REFERENCES auth.users (id), body text);
     INSERT INTO public.notes (body) VALUES ('hello')`,
  );
  assert.ok(!made.body.error, JSON.stringify(made.body));
  // The service key's REST API sees the developer's table.
  const rest = await call('GET', '/rest/v1/notes?select=body', service);
  assert.equal(rest.statusCode, 200, rest.body);
  assert.deepEqual(rest.json(), [{ body: 'hello' }]);
  // Owner tables: data yes, but no triggers (they would run with the rights of whoever writes)
  // and no ALTER (the owner's).
  const trigger = await sql(
    dev,
    `CREATE FUNCTION public.t() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RETURN NEW; END $$;
     CREATE TRIGGER t BEFORE INSERT ON public.invoices FOR EACH ROW EXECUTE FUNCTION public.t()`,
  );
  assert.equal(trigger.body.error?.code, '42501', JSON.stringify(trigger.body));
  assert.equal((await sql(dev, 'ALTER TABLE public.invoices ADD COLUMN note text')).body.error?.code, '42501');
});

test('owner-level routes need sql:owner; service-key functions need functions:privileged', async () => {
  const migrate = await call('POST', '/admin/v1/migrations', dev, { name: '0001_x.sql', sql: 'SELECT 1' });
  assert.equal(migrate.statusCode, 403, migrate.body);
  const cron = await call('POST', '/admin/v1/database/cron', dev, { name: 'x', schedule: '* * * * *', command: '' });
  assert.equal(cron.statusCode, 403);

  const deploy = await call('PUT', '/admin/v1/functions/escalate', dev, {
    source: 'Deno.serve(() => new Response(Deno.env.get("BAUTA_SERVICE_ROLE_KEY")))',
    service_key: true,
  });
  assert.equal(deploy.statusCode, 403, deploy.body);
  assert.equal(deploy.json().error, 'insufficient_permission');
  // New code for a function that already has the service key: the same.
  await s.ctx.db.query(
    `INSERT INTO bauta.functions (name, source, hash, verify_jwt, timeout_ms, memory_mb, service_key)
     VALUES ('admin-task', 'Deno.serve(() => new Response("ok"))', 'x', true, 1000, 128, true)`,
  );
  const update = await call('PUT', '/admin/v1/functions/admin-task', dev, {
    source: 'Deno.serve(() => new Response(Deno.env.get("BAUTA_SERVICE_ROLE_KEY")))',
  });
  assert.equal(update.statusCode, 403, update.body);
  const preview = await call('POST', '/admin/v1/functions/admin-task/previews', dev, {
    source: 'Deno.serve(() => new Response(Deno.env.get("BAUTA_SERVICE_ROLE_KEY")))',
  });
  assert.equal(preview.statusCode, 403, preview.body);
});

test('without DATABASE_SQL_URL a developer may read but not write with SQL', async () => {
  const env = { ...process.env };
  delete process.env.DATABASE_SQL_URL;
  const plain = await createServer(loadConfig(), { logger: false });
  Object.assign(process.env, env);
  try {
    const write = await plain.app.inject({
      method: 'POST',
      url: '/admin/v1/sql',
      payload: { query: `UPDATE bauta.admin_members SET role = 'owner'` },
      headers: { apikey: dev },
      remoteAddress: newIp(),
    });
    assert.equal(write.statusCode, 403, write.body);
    assert.equal(write.json().error, 'sql_role_not_configured');
    assert.equal((await sql(dev, 'SELECT 1', true, plain)).status, 200);
  } finally {
    await plain.close();
  }
});

test('production seeds privileged-access defaults once, when two members can approve', async () => {
  const alerts: string[] = [];
  const pa = new PrivilegedAccess(
    s.ctx.db,
    s.ctx.access,
    () => undefined,
    (m) => alerts.push(m),
    {
      production: true,
    },
  );
  const member = (email: string) =>
    s.ctx.db.query(
      `INSERT INTO bauta.admin_members (email, role, status, invited_by, password_hash) VALUES ($1, 'owner', 'active', 'test', 'x')`,
      [email],
    );
  await member('one@example.com');
  const protectedNow = async () => (await pa.policy()).operations.filter((o) => o.protected).length;
  assert.equal(await protectedNow(), 0, 'one owner: nobody could approve');
  await member('two@example.com');
  assert.equal(await protectedNow(), DEFAULT_PROTECTED.length);
  assert.equal(alerts.length, 1);
  // Removing a default stays removed: the seeding happens once.
  await s.ctx.db.query(`DELETE FROM bauta.protected_operations WHERE route = '/admin/v1/tokens'`);
  const again = new PrivilegedAccess(
    s.ctx.db,
    s.ctx.access,
    () => undefined,
    () => {},
    { production: true },
  );
  assert.equal((await again.policy()).operations.filter((o) => o.protected).length, DEFAULT_PROTECTED.length - 1);
  await s.ctx.db.query(`DELETE FROM bauta.protected_operations; DELETE FROM bauta.admin_members`);
});

test('a table owned by another role (made with psql as postgres) does not stop the SQL role setup', async () => {
  // In a Docker deployment BautaBase connects as an owner role, not a superuser. "GRANT … ON ALL TABLES" failed
  // as a whole when one table belonged to a role it can't grant for, and the server refused to start.
  const OWNER = 'bauta_owner_grant_test';
  const OTHER = 'bauta_other_grant_test';
  const GDB = 'bauta_test_sql_grant';
  const admin = new pg.Client({ connectionString: ADMIN_URL });
  await admin.connect();
  try {
    await admin.query(`DROP DATABASE IF EXISTS ${GDB} WITH (FORCE)`);
    for (const r of [OWNER, OTHER])
      await admin.query(`DO $$ BEGIN IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = '${r}') THEN
        CREATE ROLE ${r} LOGIN; END IF; END $$`);
    await admin.query(`GRANT ${SQL_ROLE} TO ${OWNER}`);
    await admin.query(`CREATE DATABASE ${GDB} OWNER ${OWNER}`);
  } finally {
    await admin.end();
  }
  const url = (user: string) => {
    const u = new URL(ADMIN_URL);
    u.username = user;
    u.pathname = `/${GDB}`;
    return u.toString();
  };
  const su = new pg.Client({ connectionString: url('postgres') });
  await su.connect();
  try {
    await su.query(`CREATE SCHEMA auth AUTHORIZATION ${OWNER}`);
    await su.query(`SET ROLE ${OWNER}; CREATE TABLE auth.users (id uuid PRIMARY KEY, email text, password_hash text);
      CREATE TABLE public.mine (id serial PRIMARY KEY); RESET ROLE`);
    await su.query(`CREATE TABLE public.not_mine (id int); ALTER TABLE public.not_mine OWNER TO ${OTHER}`);
  } finally {
    await su.end();
  }
  const { Database, setupSqlLogin } = await import('../../src/db/index.js');
  const db = new Database(url(OWNER), 2);
  db.useSqlLogin(url(SQL_ROLE));
  const warnings: string[] = [];
  try {
    assert.equal(await setupSqlLogin(db, ['public'], (m) => warnings.push(m)), null);
    assert.equal(warnings.length, 1);
    assert.match(warnings[0], /public\.not_mine/);
    const rights = await db.query<{ mine: boolean; other: boolean }>(
      `SELECT has_table_privilege($1, 'public.mine', 'SELECT') AS mine,
              has_table_privilege($1, 'public.not_mine', 'SELECT') AS other`,
      [SQL_ROLE],
    );
    assert.deepEqual(rights.rows[0], { mine: true, other: false });
  } finally {
    await db.close();
  }
});
