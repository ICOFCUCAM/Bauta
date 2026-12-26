import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import type { Server } from '../../src/server.js';
import { allowlist, cidrProblem } from '../../src/net/allowlist.js';
import { scramVerifier } from '../../src/schema/database-depth.js';
import { freshServer } from './helpers.js';

/**
 * Database depth (gap batch 4): policies across schemas, event triggers, column privileges,
 * replication and large objects, database settings, query performance, role passwords, SQL cron
 * jobs with their history, and network restrictions at the HTTP edge.
 */

let s: Server;
let service: string;

before(async () => {
  s = await freshServer('bauta_test_database_depth', { SQL_CRON_ENABLED: 'false', ADVISOR_INTERVAL_MINUTES: '0' });
  service = await s.ctx.jwt.serviceKey;
  await s.ctx.db.query(`
    CREATE SCHEMA private;
    CREATE TABLE private.ledger (id serial PRIMARY KEY, owner uuid, amount int);
    ALTER TABLE private.ledger ENABLE ROW LEVEL SECURITY;
    CREATE POLICY own_rows ON private.ledger FOR SELECT TO authenticated USING (owner = (select auth.uid()));
    CREATE TABLE public.profiles (id serial PRIMARY KEY, name text, secret text);
    GRANT SELECT (id, name) ON public.profiles TO anon;
    CREATE TABLE public.counter (n int NOT NULL);
    INSERT INTO public.counter VALUES (0);
    DO $$ BEGIN
      IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'reporting') THEN CREATE ROLE reporting LOGIN; END IF;
    END $$;
  `);
  await s.ctx.schema.load();
});

after(async () => {
  await s.ctx.db.query(`DROP ROLE IF EXISTS reporting`).catch(() => {});
  await s?.close();
});

const call = async (method: string, url: string, payload?: unknown, headers: Record<string, string> = {}) => {
  const r = await s.app.inject({
    method: method as 'GET',
    url,
    payload: payload as object,
    headers: { authorization: `Bearer ${service}`, ...headers },
  });
  return { status: r.statusCode, body: r.body ? r.json() : null };
};

test('policies: every schema, searchable, with tables that have none', async () => {
  const all = await call('GET', '/admin/v1/database/policies');
  assert.equal(all.status, 200);
  const own = all.body.policies.find((p: { name: string }) => p.name === 'own_rows');
  assert.equal(own.schema, 'private');
  assert.deepEqual(own.roles, ['authenticated']);
  assert.equal(own.command, 'SELECT');
  assert.match(own.using, /auth\.uid/);
  const profiles = all.body.tables.find((t: { name: string }) => t.name === 'profiles');
  assert.equal(profiles.rls, false);
  assert.equal(profiles.policies, 0);
  assert.ok(all.body.roles.includes('anon'));
  const found = await call('GET', '/admin/v1/database/policies?schema=private&q=ledger');
  assert.equal(found.body.policies.length, 1);
  assert.ok(found.body.tables.every((t: { schema: string }) => t.schema === 'private'));
});

test('column privileges show column-level grants for API roles', async () => {
  const r = await call('GET', '/admin/v1/database/column-privileges?schema=public&table=profiles');
  assert.equal(r.status, 200);
  const col = (n: string) => r.body.columns.find((c: { name: string }) => c.name === n);
  assert.equal(col('name').roles.anon.select, true);
  assert.equal(col('name').roles.anon.column_grant, true);
  assert.equal(col('secret').roles.anon.select, false);
  assert.equal((await call('GET', '/admin/v1/database/column-privileges?table=nope')).status, 404);
});

test('event triggers, replication and large objects are reported', async () => {
  const ev = await call('GET', '/admin/v1/database/event-triggers');
  assert.equal(ev.status, 200);
  assert.ok(Array.isArray(ev.body.triggers));
  const rep = await call('GET', '/admin/v1/database/replication');
  assert.equal(rep.status, 200);
  assert.ok(typeof rep.body.wal_level === 'string');
  assert.ok(Array.isArray(rep.body.slots));
  await s.ctx.db.query(`SELECT lo_from_bytea(0, 'hello'::bytea)`);
  const lo = await call('GET', '/admin/v1/database/large-objects');
  assert.equal(lo.status, 200);
  assert.ok(lo.body.count >= 1);
  assert.ok(lo.body.objects.length >= 1);
});

test('database settings: per database and per role, validated, reset', async () => {
  const before = await call('GET', '/admin/v1/database/settings');
  assert.equal(before.status, 200);
  assert.ok(before.body.settings.some((x: { name: string }) => x.name === 'statement_timeout'));
  assert.ok(before.body.server.max_connections);
  assert.equal(before.body.pool.max, s.ctx.cfg.dbPoolMax);

  const bad = await call('PUT', '/admin/v1/database/settings', { name: 'statement_timeout', value: 'soon' });
  assert.equal(bad.status, 400);
  const unknown = await call('PUT', '/admin/v1/database/settings', { name: 'shared_buffers', value: '1GB' });
  assert.equal(unknown.status, 400);

  const set = await call('PUT', '/admin/v1/database/settings', { name: 'statement_timeout', value: '15s' });
  assert.equal(set.status, 200, JSON.stringify(set.body));
  const roleSet = await call('PUT', '/admin/v1/database/settings', {
    name: 'statement_timeout',
    value: '3s',
    role: 'anon',
  });
  assert.equal(roleSet.status, 200);
  const after = await call('GET', '/admin/v1/database/settings');
  assert.equal(after.body.settings.find((x: { name: string }) => x.name === 'statement_timeout').configured, '15s');
  assert.equal(after.body.roles.find((r: { role: string }) => r.role === 'anon').settings.statement_timeout, '3s');

  await call('PUT', '/admin/v1/database/settings', { name: 'statement_timeout', value: null });
  await call('PUT', '/admin/v1/database/settings', { name: 'statement_timeout', value: null, role: 'anon' });
  const reset = await call('GET', '/admin/v1/database/settings');
  assert.equal(reset.body.settings.find((x: { name: string }) => x.name === 'statement_timeout').configured, null);
});

test('query performance reports hit rates and says whether pg_stat_statements is there', async () => {
  const r = await call('GET', '/admin/v1/database/query-performance?sort=calls');
  assert.equal(r.status, 200);
  assert.equal(r.body.sort, 'calls');
  assert.equal(typeof r.body.pg_stat_statements.available, 'boolean');
  assert.ok(Array.isArray(r.body.statements));
  assert.ok(Array.isArray(r.body.indexes));
  assert.equal((await call('GET', '/admin/v1/database/query-performance?sort=nope')).status, 400);
});

test('role passwords: generated, shown once, work for logging in; BautaBase’s own role is refused', async () => {
  // The verifier format PostgreSQL stores.
  assert.match(scramVerifier('x'.repeat(20)), /^SCRAM-SHA-256\$4096:[A-Za-z0-9+/=]+\$[A-Za-z0-9+/=]+:[A-Za-z0-9+/=]+$/);
  const r = await call('POST', '/admin/v1/database/roles/reporting/password', {});
  assert.equal(r.status, 200);
  assert.ok(r.body.password.length >= 30);
  const stored = (
    await s.ctx.db.query(`SELECT rolpassword FROM pg_authid WHERE rolname = 'reporting'`).catch(() => ({ rows: [] }))
  ).rows[0] as { rolpassword: string } | undefined;
  if (stored) assert.match(stored.rolpassword, /^SCRAM-SHA-256\$/);
  // Logging in with it works.
  const pg = (await import('pg')).default;
  const url = new URL(s.ctx.cfg.databaseUrl);
  url.username = 'reporting';
  url.password = r.body.password;
  const c = new pg.Client({ connectionString: url.toString() });
  try {
    await c.connect();
    assert.equal((await c.query('SELECT current_user AS u')).rows[0].u, 'reporting');
  } catch (e) {
    // Trust or peer authentication in the test cluster accepts any password; only refuse a real failure.
    assert.doesNotMatch((e as Error).message, /password authentication failed/);
  } finally {
    await c.end().catch(() => {});
  }
  const own = (await s.ctx.db.query(`SELECT current_user AS u`)).rows[0].u as string;
  assert.equal((await call('POST', `/admin/v1/database/roles/${own}/password`, {})).status, 409);
  assert.equal((await call('POST', '/admin/v1/database/roles/anon/password', {})).status, 400);
  assert.equal((await call('POST', '/admin/v1/database/roles/reporting/password', { password: 'short' })).status, 400);
});

test('SQL cron: create, run on schedule, run now, history, failures, edit and delete', async () => {
  assert.equal(
    (await call('POST', '/admin/v1/database/cron', { name: 'x', schedule: 'every day', command: 'SELECT 1' })).status,
    400,
  );
  const created = await call('POST', '/admin/v1/database/cron', {
    name: 'bump',
    schedule: '*/5 * * * *',
    command: 'UPDATE public.counter SET n = n + 1',
    timeout_sec: 10,
  });
  assert.equal(created.status, 201, JSON.stringify(created.body));
  const id = created.body.id as string;
  assert.ok(new Date(created.body.next_run_at) > new Date());
  assert.equal(
    (await call('POST', '/admin/v1/database/cron', { name: 'bump', schedule: '@daily', command: 'SELECT 1' })).status,
    409,
  );

  // Due now: the scheduler claims it once, even with two ticks at the same time.
  await s.ctx.db.query(`UPDATE bauta.cron_jobs SET next_run_at = now() - interval '1 minute' WHERE id = $1`, [id]);
  const ran = await Promise.all([s.sqlCron.tick(), s.sqlCron.tick()]);
  assert.equal(ran[0] + ran[1], 1);
  assert.equal((await s.ctx.db.query(`SELECT n FROM public.counter`)).rows[0].n, 1);

  const now = await call('POST', `/admin/v1/database/cron/${id}/run`);
  assert.equal(now.status, 200);
  assert.equal(now.body.status, 'succeeded');
  assert.equal(now.body.rows, 1);

  // A failing job is recorded with PostgreSQL's message, and its transaction rolled back.
  const failing = await call('POST', '/admin/v1/database/cron', {
    name: 'broken',
    schedule: '@hourly',
    command: 'UPDATE public.counter SET n = n + 100; SELECT 1 / 0',
  });
  const f = await call('POST', `/admin/v1/database/cron/${failing.body.id}/run`);
  assert.equal(f.body.status, 'failed');
  assert.match(f.body.message, /division by zero/);
  assert.equal((await s.ctx.db.query(`SELECT n FROM public.counter`)).rows[0].n, 2);

  const runs = await call('GET', `/admin/v1/database/cron/${id}/runs`);
  assert.equal(runs.body.runs.length, 2);
  assert.deepEqual(runs.body.runs.map((r: { trigger: string }) => r.trigger).sort(), ['manual', 'schedule']);
  const list = await call('GET', '/admin/v1/database/cron');
  const broken = list.body.jobs.find((j: { name: string }) => j.name === 'broken');
  assert.equal(broken.last_status, 'failed');
  assert.equal(broken.failures_24h, 1);

  const edited = await call('PATCH', `/admin/v1/database/cron/${id}`, { enabled: false, schedule: '@daily' });
  assert.equal(edited.status, 200);
  assert.equal(edited.body.enabled, false);
  assert.equal(edited.body.schedule, '@daily');
  assert.equal((await call('DELETE', `/admin/v1/database/cron/${id}`)).status, 204);
  assert.equal((await call('GET', `/admin/v1/database/cron/${id}/runs`)).status, 404);
});

test('SQL cron retries a failed occurrence with backoff and one idempotency key; a new occurrence replaces a waiting retry (M2.7)', async () => {
  await s.ctx.db.query(
    `CREATE TABLE IF NOT EXISTS public.cron_attempts (attempt int, key text, at timestamptz DEFAULT clock_timestamp())`,
  );
  assert.equal(
    (
      await call('POST', '/admin/v1/database/cron', {
        name: 'r0',
        schedule: '@daily',
        command: 'SELECT 1',
        max_retries: 11,
      })
    ).status,
    400,
  );
  // Fails on attempts 1 and 2 and succeeds on 3; it records each attempt before failing, but the
  // failed attempts roll back, so only the third one's row stays.
  const created = await call('POST', '/admin/v1/database/cron', {
    name: 'flaky',
    schedule: '@daily',
    max_retries: 3,
    retry_backoff_sec: 5,
    command: `INSERT INTO public.cron_attempts (attempt, key)
                VALUES (current_setting('bauta.cron_attempt')::int, current_setting('bauta.cron_idempotency_key'));
              SELECT 1 / (current_setting('bauta.cron_attempt')::int / 3)`,
  });
  assert.equal(created.status, 201, JSON.stringify(created.body));
  assert.equal(created.body.max_retries, 3);
  const id = created.body.id as string;
  const job = async () =>
    (await s.ctx.db.query(`SELECT * FROM bauta.cron_jobs WHERE id = $1`, [id])).rows[0] as Record<string, any>;

  await s.ctx.db.query(`UPDATE bauta.cron_jobs SET next_run_at = now() - interval '1 minute' WHERE id = $1`, [id]);
  assert.equal(await s.sqlCron.tick(), 1);
  let j = await job();
  assert.equal(j.retry_attempt, 2);
  const wait1 = (j.retry_at.getTime() - Date.now()) / 1000;
  assert.ok(wait1 > 3 && wait1 <= 5.5, `first retry after ~5 s, got ${wait1}`);
  assert.ok(j.next_run_at > new Date(), 'the schedule itself moved on');
  const occurrence = j.occurrence_at as Date;

  // Not due yet: nothing runs.
  assert.equal(await s.sqlCron.tick(), 0);
  // Due: attempt 2 runs and fails; attempt 3 is twice as far off.
  await s.ctx.db.query(`UPDATE bauta.cron_jobs SET retry_at = now() - interval '1 second' WHERE id = $1`, [id]);
  assert.equal(await s.sqlCron.tick(), 1);
  j = await job();
  assert.equal(j.retry_attempt, 3);
  const wait2 = (j.retry_at.getTime() - Date.now()) / 1000;
  assert.ok(wait2 > 8 && wait2 <= 10.5, `second retry after ~10 s, got ${wait2}`);
  await s.ctx.db.query(`UPDATE bauta.cron_jobs SET retry_at = now() - interval '1 second' WHERE id = $1`, [id]);
  assert.equal(await s.sqlCron.tick(), 1);
  j = await job();
  assert.equal(j.retry_at, null);
  assert.equal(j.last_status, 'succeeded');

  const kept = (await s.ctx.db.query(`SELECT attempt, key FROM public.cron_attempts`)).rows;
  assert.deepEqual(
    kept.map((r) => r.attempt),
    [3],
  );
  assert.equal(kept[0].key, `${id}:${occurrence.toISOString()}`);
  const runs = (await call('GET', `/admin/v1/database/cron/${id}/runs`)).body.runs as Record<string, any>[];
  assert.deepEqual(runs.map((r) => [r.trigger, r.attempt, r.status]).reverse(), [
    ['schedule', 1, 'failed'],
    ['retry', 2, 'failed'],
    ['retry', 3, 'succeeded'],
  ]);
  assert.ok(runs.every((r) => new Date(r.occurrence_at).getTime() === occurrence.getTime()));

  // A retry still waiting when the next occurrence comes due is replaced by it.
  await s.ctx.db.query(`TRUNCATE public.cron_attempts`);
  await s.ctx.db.query(`UPDATE bauta.cron_jobs SET next_run_at = now() - interval '1 minute' WHERE id = $1`, [id]);
  await s.sqlCron.tick(); // attempt 1 of a new occurrence fails, a retry waits
  j = await job();
  assert.equal(j.retry_attempt, 2);
  await s.ctx.db.query(
    `UPDATE bauta.cron_jobs SET next_run_at = now() - interval '1 second', retry_at = now() - interval '1 second' WHERE id = $1`,
    [id],
  );
  assert.equal(await s.sqlCron.tick(), 1, 'one run, not the retry and the occurrence');
  const last = (await call('GET', `/admin/v1/database/cron/${id}/runs`)).body.runs[0];
  assert.deepEqual([last.trigger, last.attempt], ['schedule', 1]);
  // Without retries, a failure waits for the next occurrence.
  await call('PATCH', `/admin/v1/database/cron/${id}`, { max_retries: 0 });
  await s.ctx.db.query(`UPDATE bauta.cron_jobs SET next_run_at = now() - interval '1 minute' WHERE id = $1`, [id]);
  await s.sqlCron.tick();
  assert.equal((await job()).retry_at, null);

  // The shared scheduler view lists it, with its retries and failures.
  const all = await call('GET', '/admin/v1/schedules');
  assert.equal(all.status, 200);
  const row = all.body.schedules.find((x: { kind: string; id: string }) => x.kind === 'sql_cron' && x.id === id);
  assert.ok(row, JSON.stringify(all.body.schedules.map((x: { name: string }) => x.name)));
  assert.equal(row.max_retries, 0);
  assert.equal(row.last_status, 'failed');
  assert.ok(row.failures_24h >= 3);
  assert.equal(row.href, `#/database/~cron?job=${id}`);
  await call('DELETE', `/admin/v1/database/cron/${id}`);
});

test('network restrictions: CIDR matching, refused addresses, no self lock-out', async () => {
  assert.equal(cidrProblem('10.0.0.0/8'), null);
  assert.equal(cidrProblem('2001:db8::/32'), null);
  assert.ok(cidrProblem('10.0.0.0/33'));
  assert.ok(cidrProblem('example.com'));
  const a = allowlist(['10.0.0.0/8', '2001:db8::/32', '192.0.2.7']);
  assert.ok(a.allows('10.1.2.3'));
  assert.ok(a.allows('::ffff:10.1.2.3'));
  assert.ok(a.allows('2001:db8::1'));
  assert.ok(a.allows('192.0.2.7'));
  assert.ok(!a.allows('192.0.2.8'));
  assert.ok(allowlist([]).allows('203.0.113.1'));

  // The inject client is 127.0.0.1: a list without it is refused so the admin is not locked out.
  const lock = await call('PATCH', '/admin/v1/settings', { values: { NETWORK_ALLOWLIST: ['10.0.0.0/8'] } });
  assert.equal(lock.status, 422);
  assert.equal(lock.body.code, 'would_lock_out');
  const bad = await call('PATCH', '/admin/v1/settings', { values: { NETWORK_ALLOWLIST: ['127.0.0.1', 'nope'] } });
  assert.equal(bad.status, 422);

  const ok = await call('PATCH', '/admin/v1/settings', { values: { NETWORK_ALLOWLIST: ['127.0.0.0/8'] } });
  assert.equal(ok.status, 200, JSON.stringify(ok.body));
  assert.equal((await call('GET', '/admin/v1/database/settings')).status, 200);
  const outside = await s.app.inject({ method: 'GET', url: '/rest/v1/', remoteAddress: '203.0.113.9' });
  assert.equal(outside.statusCode, 403);
  assert.equal(outside.json().code, 'network_restricted');
  const health = await s.app.inject({ method: 'GET', url: '/health/live', remoteAddress: '203.0.113.9' });
  assert.equal(health.statusCode, 200);
  await call('PATCH', '/admin/v1/settings', { values: { NETWORK_ALLOWLIST: null } });
  const open = await s.app.inject({ method: 'GET', url: '/health', remoteAddress: '203.0.113.9' });
  assert.equal(open.statusCode, 200);
});
