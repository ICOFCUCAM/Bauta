import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import type { Server } from '../../src/server.js';
import { freshServer } from './helpers.js';

/**
 * Advisors (gap batch 3): the security and performance lints find what they should on a schema
 * built to trip each of them, rules can be switched off or given another level, and the Issues
 * inbox brings advisor findings, alerts and Sentinel together.
 */

let s: Server;
let service: string;
let pg15 = true;

before(async () => {
  s = await freshServer('bauta_test_advisors', {
    AUTH_ANONYMOUS_ENABLED: 'true',
    AUTH_OTP_TTL: '7200',
    ADVISOR_INTERVAL_MINUTES: '0',
  });
  service = await s.ctx.jwt.serviceKey;
  pg15 = Number((await s.ctx.db.query(`SELECT current_setting('server_version_num') AS v`)).rows[0].v) >= 150000;
  await s.ctx.db.query(`
    -- Policies on a table with RLS off.
    CREATE TABLE public.notes (id serial PRIMARY KEY, user_id uuid, body text);
    CREATE POLICY own ON public.notes FOR SELECT TO authenticated USING (auth.uid() = user_id);
    GRANT SELECT ON public.notes TO anon, authenticated;
    -- Per-row auth calls, user_metadata, always-true writes, two permissive policies, anonymous users.
    CREATE TABLE public.docs (id serial PRIMARY KEY, owner uuid, team text);
    ALTER TABLE public.docs ENABLE ROW LEVEL SECURITY;
    CREATE POLICY read_own ON public.docs FOR SELECT TO authenticated USING (owner = auth.uid());
    CREATE POLICY read_team ON public.docs FOR SELECT TO authenticated
      USING (team = (auth.jwt() -> 'user_metadata' ->> 'team'));
    CREATE POLICY anyone_writes ON public.docs FOR INSERT TO anon WITH CHECK (true);
    CREATE POLICY fast ON public.docs FOR UPDATE TO authenticated USING ((select auth.uid()) = owner)
      WITH CHECK (((select auth.jwt()) ->> 'is_anonymous')::boolean IS FALSE);
    GRANT SELECT, INSERT, UPDATE ON public.docs TO anon, authenticated;
    -- A view over auth.users (security definer by default).
    CREATE VIEW public.people AS SELECT id, email FROM auth.users;
    GRANT SELECT ON public.people TO anon, authenticated;
    -- security_invoker views exist from PostgreSQL 15.
    ${
      pg15
        ? `CREATE VIEW public.safe_people WITH (security_invoker = true) AS SELECT id FROM public.docs;
    GRANT SELECT ON public.safe_people TO authenticated;`
        : ''
    }
    -- A materialized view in the API.
    CREATE MATERIALIZED VIEW public.stats AS SELECT count(*) AS n FROM public.docs;
    GRANT SELECT ON public.stats TO anon;
    -- Functions.
    CREATE FUNCTION public.loose(a int) RETURNS int LANGUAGE sql AS 'SELECT a + 1';
    CREATE FUNCTION public.pinned(a int) RETURNS int LANGUAGE sql SET search_path = '' AS 'SELECT a + 1';
    CREATE FUNCTION public.admin_power() RETURNS int LANGUAGE sql SECURITY DEFINER SET search_path = '' AS 'SELECT 1';
    GRANT EXECUTE ON FUNCTION public.admin_power() TO anon;
    -- Sensitive columns readable by anon without RLS, and a reg* column.
    CREATE TABLE public.accounts (id serial PRIMARY KEY, email text, password_hash text, api_key text, handler regproc);
    GRANT SELECT ON public.accounts TO anon;
    -- An extension in public.
    CREATE EXTENSION IF NOT EXISTS pg_trgm SCHEMA public;
    -- A public bucket whose files anyone can list.
    INSERT INTO storage.buckets (id, public) VALUES ('avatars', true);
    CREATE POLICY list_avatars ON storage.objects FOR SELECT TO anon USING (bucket_id = 'avatars');
  `);
  await s.ctx.schema.load();
});

after(async () => {
  await s.close();
});

const admin = (method: string, url: string, payload?: unknown) =>
  s.app.inject({
    method: method as 'GET',
    url,
    remoteAddress: '127.0.0.1',
    headers: { apikey: service },
    ...(payload !== undefined && { payload: payload as object }),
  });

type F = { kind: string; object: string; level: string; type: string; title: string; sql: string | null };
async function run() {
  const r = await admin('POST', '/admin/v1/database/advisor/run');
  assert.equal(r.statusCode, 200, r.body);
  const all = await admin('GET', '/admin/v1/advisors');
  assert.equal(all.statusCode, 200, all.body);
  return all.json() as {
    counts: Record<string, Record<string, number>>;
    findings: (F & { resolved_at: string | null })[];
  };
}
const open = (b: Awaited<ReturnType<typeof run>>) => b.findings.filter((f) => !f.resolved_at);
const has = (fs: F[], kind: string, object: string | RegExp) =>
  fs.find((f) => f.kind === kind && (typeof object === 'string' ? f.object === object : object.test(f.object)));

test('security lints find what the schema exposes', async () => {
  const fs = open(await run());
  const expect = (kind: string, object: string | RegExp, level?: string) => {
    const f = has(fs, kind, object);
    assert.ok(f, `${kind} ${object} not found; got ${fs.map((x) => `${x.kind}:${x.object}`).join(', ')}`);
    if (level) assert.equal(f.level, level, kind);
    return f;
  };
  expect('policy_exists_rls_disabled', 'public.notes', 'error');
  expect('rls_disabled', 'public.notes', 'error');
  expect('rls_references_user_metadata', 'public.docs:read_team', 'error');
  expect('rls_policy_always_true', 'public.docs:anyone_writes', 'warn');
  expect('auth_users_exposed', 'public.people', 'error');
  expect('security_definer_view', 'public.people', 'error');
  if (pg15) assert.ok(!has(fs, 'security_definer_view', 'public.safe_people'), 'a security_invoker view is fine');
  // The suggested fix is one this server can run.
  assert.match(
    has(fs, 'security_definer_view', 'public.people')!.sql ?? '',
    pg15 ? /SET \(security_invoker = true\)/ : /^REVOKE SELECT ON public\.people FROM anon, authenticated;$/,
  );
  expect('materialized_view_in_api', 'public.stats');
  expect('function_search_path_mutable', 'public.loose(a integer)');
  assert.ok(!has(fs, 'function_search_path_mutable', 'public.pinned(a integer)'));
  const definer = expect('security_definer_function_executable', 'public.admin_power()');
  assert.match(definer.sql!, /REVOKE EXECUTE/);
  const sensitive = expect('sensitive_columns_exposed', 'public.accounts', 'error');
  assert.match(sensitive.title, /password_hash, api_key/);
  expect('unsupported_reg_types', 'public.accounts.handler');
  expect('extension_in_public', 'pg_trgm');
  expect('public_bucket_allows_listing', 'avatars');
  expect('graphql_anon_table_exposed', 'public.accounts', 'info');
  // Auth configuration.
  expect('auth_leaked_password_protection', 'auth');
  expect('auth_otp_long_expiry', 'auth');
  expect('auth_anonymous_policies', 'public.docs:read_own');
  assert.ok(!has(fs, 'auth_anonymous_policies', 'public.docs:fast'), 'checks is_anonymous');
  // Types: these are security findings.
  assert.equal(has(fs, 'sensitive_columns_exposed', 'public.accounts')!.type, 'security');
});

test('performance lints: per-row auth calls and overlapping permissive policies', async () => {
  const fs = open(await run());
  const initplan = has(fs, 'auth_rls_initplan', 'public.docs:read_own');
  assert.ok(initplan);
  assert.equal(initplan.type, 'performance');
  assert.ok(!has(fs, 'auth_rls_initplan', 'public.docs:fast'), '(select auth.uid()) is evaluated once');
  assert.ok(has(fs, 'multiple_permissive_policies', 'public.docs:authenticated:SELECT'));
});

test('fixing the schema resolves the findings on the next run', async () => {
  await s.ctx.db.query(`
    ALTER TABLE public.notes ENABLE ROW LEVEL SECURITY;
    ${pg15 ? 'ALTER VIEW public.people SET (security_invoker = true);' : 'DROP VIEW public.people;'}
    ALTER FUNCTION public.loose(int) SET search_path = '';
  `);
  const body = await run();
  const fs = open(body);
  assert.ok(!has(fs, 'policy_exists_rls_disabled', 'public.notes'));
  assert.ok(!has(fs, 'security_definer_view', 'public.people'));
  assert.ok(!has(fs, 'function_search_path_mutable', /loose/));
  // Still listed for a week, as resolved.
  assert.ok(body.findings.some((f) => f.kind === 'policy_exists_rls_disabled' && f.resolved_at));
  // Counts per advisor type and level.
  assert.ok(body.counts.security.error >= 1);
  assert.ok(body.counts.performance.warn >= 1);
  const only = (await admin('GET', '/admin/v1/advisors?type=performance&level=warn')).json();
  assert.ok(only.findings.length && only.findings.every((f: F) => f.type === 'performance' && f.level === 'warn'));
});

test('rules: list, turn off, change level, back to default', async () => {
  const rules = (await admin('GET', '/admin/v1/advisors/rules')).json() as {
    kind: string;
    enabled: boolean;
    level: string;
    open_findings: number;
  }[];
  assert.ok(rules.length >= 40);
  const ext = rules.find((r) => r.kind === 'extension_in_public')!;
  assert.equal(ext.enabled, true);
  assert.equal(ext.open_findings, 1);

  const off = await admin('PUT', '/admin/v1/advisors/rules/extension_in_public', { enabled: false });
  assert.equal(off.statusCode, 200, off.body);
  // Its open findings leave the list at once, and the next run does not bring them back.
  assert.ok(!has(open(await run()), 'extension_in_public', 'pg_trgm'));

  await admin('PUT', '/admin/v1/advisors/rules/extension_in_public', { enabled: true, level: 'error' });
  assert.equal(has(open(await run()), 'extension_in_public', 'pg_trgm')!.level, 'error');

  await admin('PUT', '/admin/v1/advisors/rules/extension_in_public', { enabled: true, level: null });
  assert.equal(has(open(await run()), 'extension_in_public', 'pg_trgm')!.level, 'warn');
  const n = await s.ctx.db.query(`SELECT count(*)::int AS n FROM bauta.advisor_rules`);
  assert.equal(n.rows[0].n, 0);

  assert.equal((await admin('PUT', '/admin/v1/advisors/rules/nope', { enabled: false })).statusCode, 404);
  assert.equal((await admin('PUT', '/admin/v1/advisors/rules/rls_disabled', { level: 'loud' })).statusCode, 400);
});

test('issues: advisor errors, firing alerts and Sentinel in one inbox', async () => {
  await s.ctx.db.query(
    `INSERT INTO bauta.alert_incidents (rule_name, severity, message) VALUES ('High error rate', 'critical', '12% of requests failed')`,
  );
  await s.ctx.db.query(
    `INSERT INTO sentinel.incidents (title, severity, summary) VALUES ('Credential stuffing', 4, 'Many failed sign-ins')`,
  );
  const r = await admin('GET', '/admin/v1/issues');
  assert.equal(r.statusCode, 200, r.body);
  const body = r.json() as {
    counts: Record<string, number>;
    open: { id: string; source: string; severity: string; link: string }[];
  };
  assert.equal(body.open[0].source, 'alert');
  assert.equal(body.open[0].severity, 'critical');
  assert.ok(body.open.some((i) => i.source === 'sentinel_incident' && i.severity === 'high'));
  const adv = body.open.find((i) => i.id === 'advisor:auth_users_exposed:public.people' || i.source === 'advisor')!;
  assert.match(adv.link, /^#\/advisors\/~(security|performance|health)\?key=/);
  assert.equal(body.counts.critical, 1);
  assert.equal(body.counts.open, body.open.length);
});
