import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { migrate, coreMigrationsDir, MigrationError } from '../../src/db/migrate.js';
import type { Server } from '../../src/server.js';
import { freshServer, newIp } from './helpers.js';

let s: Server;
let service: string;
let appMigrations: string;

before(async () => {
  appMigrations = await mkdtemp(path.join(tmpdir(), 'bauta-mig-'));
  await writeFile(
    path.join(appMigrations, '0001_notes.sql'),
    `CREATE TABLE public.notes (id serial PRIMARY KEY, body text);
     ALTER TABLE public.notes ENABLE ROW LEVEL SECURITY;`,
  );
  s = await freshServer('bauta_test_ops', {
    MIGRATIONS_DIR: appMigrations,
    CORS_ORIGINS: 'https://app.example.com',
  });
  service = await s.ctx.jwt.serviceKey;
});

after(async () => {
  await s.close();
  delete process.env.MIGRATIONS_DIR;
  delete process.env.CORS_ORIGINS;
});

test('liveness and readiness', async () => {
  const live = await s.app.inject({ url: '/health/live', remoteAddress: newIp() });
  assert.equal(live.statusCode, 200);
  const ready = await s.app.inject({ url: '/health/ready', remoteAddress: newIp() });
  assert.equal(ready.statusCode, 200, ready.body);
  assert.deepEqual(ready.json().checks, { database: true, realtime: true });
});

test('request ids are generated, echoed and included in errors', async () => {
  const r = await s.app.inject({ url: '/nope', remoteAddress: newIp() });
  assert.match(String(r.headers['x-request-id']), /^[0-9a-f-]{36}$/);
  assert.equal(r.json().request_id, r.headers['x-request-id']);
  const traced = await s.app.inject({
    url: '/health',
    remoteAddress: newIp(),
    headers: { 'x-request-id': 'trace-abc-12345' },
  });
  assert.equal(traced.headers['x-request-id'], 'trace-abc-12345');
  // Malformed ids are replaced, not reflected.
  const bad = await s.app.inject({ url: '/health', remoteAddress: newIp(), headers: { 'x-request-id': '<script>' } });
  assert.notEqual(bad.headers['x-request-id'], '<script>');
});

test('metrics require the service key and expose Prometheus text', async () => {
  const denied = await s.app.inject({
    url: '/metrics',
    remoteAddress: newIp(),
    headers: { apikey: await s.ctx.jwt.anonKey },
  });
  assert.equal(denied.statusCode, 403);
  const r = await s.app.inject({ url: '/metrics', remoteAddress: newIp(), headers: { apikey: service } });
  assert.equal(r.statusCode, 200);
  assert.match(r.body, /# TYPE bauta_http_requests_total counter/);
  assert.match(r.body, /bauta_http_requests_total\{method="GET",route="\/health\/live",status="200"\} \d+/);
  assert.match(r.body, /bauta_db_pool_total \d+/);
});

test('CORS only allows configured origins', async () => {
  const ok = await s.app.inject({
    url: '/health',
    remoteAddress: newIp(),
    headers: { origin: 'https://app.example.com' },
  });
  assert.equal(ok.headers['access-control-allow-origin'], 'https://app.example.com');
  const other = await s.app.inject({
    url: '/health',
    remoteAddress: newIp(),
    headers: { origin: 'https://evil.example' },
  });
  assert.equal(other.headers['access-control-allow-origin'], undefined);
});

test('app migrations run after core migrations and are recorded', async () => {
  const { rows } = await s.ctx.db.query(`SELECT source, name FROM bauta.schema_migrations ORDER BY applied_at, source`);
  assert.deepEqual(rows, [
    { source: 'core', name: '0001_init.sql' },
    { source: 'core', name: '0002_audit_log.sql' },
    { source: 'core', name: '0003_auth_flows.sql' },
    { source: 'core', name: '0004_realtime_channels.sql' },
    { source: 'core', name: '0005_storage_cache_control.sql' },
    { source: 'core', name: '0006_webhooks.sql' },
    { source: 'core', name: '0007_edge_functions.sql' },
    { source: 'core', name: '0008_function_schedules.sql' },
    { source: 'core', name: '0009_phone_and_passkeys.sql' },
    { source: 'core', name: '0010_oidc_providers.sql' },
    { source: 'core', name: '0011_recovery_points.sql' },
    { source: 'core', name: '0012_access_tokens.sql' },
    { source: 'core', name: '0013_admin_members.sql' },
    { source: 'core', name: '0014_sentinel_coordination.sql' },
    { source: 'core', name: '0015_storage_platform.sql' },
    { source: 'core', name: '0016_observability.sql' },
    { source: 'core', name: '0017_database_tools.sql' },
    { source: 'core', name: '0018_advisor.sql' },
    { source: 'core', name: '0019_sql_workspace.sql' },
    { source: 'core', name: '0020_branches.sql' },
    { source: 'core', name: '0021_vault_queues.sql' },
    { source: 'core', name: '0022_supabase_compat.sql' },
    { source: 'core', name: '0023_auth_security.sql' },
    { source: 'core', name: '0024_function_versions.sql' },
    { source: 'core', name: '0025_security_baseline.sql' },
    { source: 'core', name: '0026_webhook_policies.sql' },
    { source: 'core', name: '0027_sentinel_operations.sql' },
    { source: 'core', name: '0028_function_operations.sql' },
    { source: 'core', name: '0029_impersonation.sql' },
    { source: 'core', name: '0030_token_purpose.sql' },
    { source: 'core', name: '0031_licensing.sql' },
    { source: 'core', name: '0032_settings.sql' },
    { source: 'core', name: '0033_advisor_rules.sql' },
    { source: 'core', name: '0034_sql_cron.sql' },
    { source: 'core', name: '0035_logs_reports.sql' },
    { source: 'core', name: '0036_auth_extensions.sql' },
    { source: 'core', name: '0037_api_access.sql' },
    { source: 'core', name: '0038_storage_buckets_keys.sql' },
    { source: 'core', name: '0039_pipelines.sql' },
    { source: 'core', name: '0040_read_replicas.sql' },
    { source: 'core', name: '0041_branch_reviews_notebooks.sql' },
    { source: 'core', name: '0042_auth_audit_log.sql' },
    { source: 'core', name: '0043_team_access.sql' },
    { source: 'core', name: '0044_logs_depth.sql' },
    { source: 'core', name: '0045_leaked_keys.sql' },
    { source: 'core', name: '0046_branch_assets.sql' },
    { source: 'core', name: '0047_stripe_sync.sql' },
    { source: 'core', name: '0048_github_connection.sql' },
    { source: 'core', name: '0049_pipeline_warehouses.sql' },
    { source: 'core', name: '0050_secret_rotation.sql' },
    { source: 'core', name: '0051_access_token_details.sql' },
    { source: 'core', name: '0052_recheck_logs.sql' },
    { source: 'core', name: '0053_secure_email_change.sql' },
    { source: 'app', name: '0001_notes.sql' },
  ]);
  const t = await s.ctx.db.query(`SELECT to_regclass('public.notes') IS NOT NULL AS exists`);
  assert.equal(t.rows[0].exists, true);
});

test('editing an applied migration is refused', async () => {
  await writeFile(path.join(appMigrations, '0001_notes.sql'), 'CREATE TABLE public.something_else (id int);');
  await assert.rejects(
    migrate(s.ctx.db.pool, [
      { source: 'core', dir: coreMigrationsDir() },
      { source: 'app', dir: appMigrations },
    ]),
    (e: Error) => e instanceof MigrationError && /was modified after it was applied/.test(e.message),
  );
});

test('a failing migration rolls back completely', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'bauta-mig-bad-'));
  await writeFile(path.join(dir, '0001_half.sql'), 'CREATE TABLE public.half (id int); SELECT 1/0;');
  await assert.rejects(migrate(s.ctx.db.pool, [{ source: 'app', dir }]), /failed/);
  const t = await s.ctx.db.query(`SELECT to_regclass('public.half') IS NULL AS absent`);
  assert.equal(t.rows[0].absent, true);
});
