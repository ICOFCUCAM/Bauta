import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import type { Server } from '../../src/server.js';
import { analyze } from '../../src/schema/advisor.js';
import { freshServer, newIp } from './helpers.js';

/** The database advisor and its autopilot (design 09). */
const DB = 'bauta_test_advisor';
let s: Server;
let service: string;

before(async () => {
  s = await freshServer(DB, { ADVISOR_INTERVAL_MINUTES: '0', ADVISOR_AUTO_ANALYZE: 'true' });
  service = await s.ctx.jwt.serviceKey;
  await s.ctx.db.query(`
    CREATE TABLE public.events (kind text, payload json, at timestamp);
    GRANT SELECT ON public.events TO anon;
    CREATE TABLE public.notes (id int PRIMARY KEY, body text);
    CREATE INDEX notes_body_a ON public.notes (body);
    CREATE INDEX notes_body_b ON public.notes (body);
    ALTER TABLE public.notes ENABLE ROW LEVEL SECURITY;
    GRANT SELECT ON public.notes TO authenticated;
    CREATE FUNCTION public.elevated() RETURNS int LANGUAGE sql SECURITY DEFINER AS $$ SELECT 1 $$;
    CREATE TABLE public.big (id int PRIMARY KEY);
    INSERT INTO public.big SELECT generate_series(1, 5000);
  `);
});

after(async () => {
  await s.close();
});

const req = (method: 'GET' | 'POST', url: string, payload?: object) =>
  s.app.inject({ method, url, headers: { apikey: service }, remoteAddress: newIp(), ...(payload ? { payload } : {}) });

test('analyze finds schema, performance, security and configuration problems', async () => {
  const found = await analyze(s.ctx.db);
  const kinds = (k: string) => found.filter((f) => f.kind === k).map((f) => f.object);
  assert.deepEqual(kinds('no_primary_key'), ['public.events']);
  assert.deepEqual(kinds('json_column'), ['public.events.payload']);
  assert.deepEqual(kinds('timestamp_without_tz'), ['public.events.at']);
  assert.deepEqual(kinds('duplicate_index'), ['notes_body_b']);
  assert.deepEqual(kinds('rls_disabled'), ['public.events']);
  assert.deepEqual(kinds('rls_no_policies'), ['public.notes']);
  assert.ok(kinds('definer_search_path')[0]?.startsWith('public.elevated('));
  assert.deepEqual(kinds('never_analyzed'), ['public.big']);
  assert.ok(
    !found.some((f) => f.kind === 'check_failed'),
    JSON.stringify(found.filter((f) => f.kind === 'check_failed')),
  );
  const dup = found.find((f) => f.kind === 'duplicate_index')!;
  assert.equal(dup.sql, 'DROP INDEX CONCURRENTLY notes_body_b;');
  // Errors first (row level security off on an exposed table), then warnings.
  assert.equal(found[0].level, 'error');
  const rank = { error: 0, warn: 1, info: 2 };
  assert.ok(found.every((f, i) => !i || rank[found[i - 1].level] <= rank[f.level]));
  // Platform tables are never reported.
  assert.ok(!found.some((f) => /^(auth|storage|bauta)\./.test(f.object ?? '')));
});

test('the autopilot remembers findings: new, resolved, dismissed; auto-analyze', async () => {
  const first = await req('GET', '/admin/v1/database/advisor');
  assert.equal(first.statusCode, 200, first.body);
  const a = first.json();
  assert.ok(a.last_run, 'the first request runs the advisor');
  assert.deepEqual(a.last_run.analyzed, ['public.big'], 'missing statistics are collected automatically');
  assert.ok(!a.findings.some((f: { kind: string }) => f.kind === 'never_analyzed'));
  const rls = a.findings.find((f: { key: string }) => f.key === 'rls_disabled:public.events');
  assert.equal(rls.new, true);
  assert.equal(rls.category, 'security');

  // Fixing a problem resolves its finding at the next run.
  await s.ctx.db.query(`ALTER TABLE public.events ENABLE ROW LEVEL SECURITY; DROP INDEX public.notes_body_b`);
  const run = await req('POST', '/admin/v1/database/advisor/run');
  assert.equal(run.statusCode, 200, run.body);
  assert.ok(run.json().resolved >= 2);
  const b = (await req('GET', '/admin/v1/database/advisor')).json();
  assert.ok(b.findings.find((f: { key: string }) => f.key === 'rls_disabled:public.events').resolved_at);
  // events now has RLS without policies: a new finding.
  assert.ok(
    b.findings.some(
      (f: { key: string; resolved_at: null }) => f.key === 'rls_no_policies:public.events' && !f.resolved_at,
    ),
  );
  assert.equal(b.runs.length, 2);

  const d = await req('POST', '/admin/v1/database/advisor/dismiss', { key: 'json_column:public.events.payload' });
  assert.equal(d.statusCode, 200);
  const c = (await req('GET', '/admin/v1/database/advisor')).json();
  assert.ok(c.findings.find((f: { key: string }) => f.key === 'json_column:public.events.payload').dismissed_at);
  // Dismissed findings stay dismissed through later runs.
  await req('POST', '/admin/v1/database/advisor/run');
  const e = (await req('GET', '/admin/v1/database/advisor')).json();
  assert.ok(e.findings.find((f: { key: string }) => f.key === 'json_column:public.events.payload').dismissed_at);
  assert.equal(
    (await req('POST', '/admin/v1/database/advisor/restore', { key: 'json_column:public.events.payload' })).statusCode,
    200,
  );
  assert.equal((await req('POST', '/admin/v1/database/advisor/dismiss', { key: 'nope' })).statusCode, 404);
  assert.equal((await req('POST', '/admin/v1/database/advisor/explode', { key: 'x' })).statusCode, 404);
});

test('new findings are logged as advisor.finding events', async () => {
  await s.ctx.db.query(`CREATE TABLE public.loose (v text); GRANT SELECT ON public.loose TO anon`);
  await req('POST', '/admin/v1/database/advisor/run');
  await s.telemetry.flush();
  const rows = (
    await s.ctx.db.query(
      `SELECT message, level FROM bauta.logs WHERE event = 'advisor.finding' AND message LIKE '%public.loose%'`,
    )
  ).rows;
  assert.ok(
    rows.some((r) => /row level security is off/i.test(r.message) && r.level === 'warn'),
    JSON.stringify(rows),
  );
});
