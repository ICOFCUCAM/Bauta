import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import type { Server } from '../../src/server.js';
import { patchFinding, parseVersion, LATEST_PATCH } from '../../src/schema/health-lints.js';
import { freshServer } from './helpers.js';

/**
 * Advisor rules and the Issues inbox (gap batch 9): password rules, GraphQL for signed-in users,
 * PostgreSQL patch releases, secret keys seen in browsers, built-in health rules over recorded
 * metrics, issue categories and a page per issue with its history.
 */
let s: Server;
let service: string;

before(async () => {
  s = await freshServer('bauta_test_advisor_health', {
    AUTH_PASSWORD_MIN_LENGTH: '6',
    ADVISOR_INTERVAL_MINUTES: '0',
  });
  service = await s.ctx.jwt.serviceKey;
  await s.ctx.db.query(`
    CREATE TABLE public.members (id serial PRIMARY KEY, name text);
    ALTER TABLE public.members ENABLE ROW LEVEL SECURITY;
    GRANT SELECT ON public.members TO authenticated;
    -- The Data API failed 10% of the time in each of the last three 5-minute windows; Auth only once.
    INSERT INTO bauta.request_stats (minute, service, route, method, status_class, count, buckets)
    SELECT date_trunc('minute', now()) - make_interval(mins => m), 'api', '/rest/v1/:table', 'GET', c, n, '{}'
      FROM (VALUES (1), (6), (11)) w(m), (VALUES (2, 90), (5, 10)) x(c, n);
    INSERT INTO bauta.request_stats (minute, service, route, method, status_class, count, buckets)
    SELECT date_trunc('minute', now()) - make_interval(mins => m), 'auth', '/auth/v1/token', 'POST', c, n, '{}'
      FROM (VALUES (1, 2, 50), (1, 5, 50), (6, 2, 100), (11, 2, 100)) x(m, c, n);
    -- Realtime: slow private-channel authorization, a jump in Postgres Changes, clients near the limit.
    INSERT INTO bauta.metric_points (at, node, name, value)
    SELECT now() - make_interval(mins => m), 'n1', 'realtime_authz_p95_ms', 800 FROM generate_series(1, 4) m;
    INSERT INTO bauta.metric_points (at, node, name, value)
    SELECT now() - make_interval(mins => m), 'n1', 'realtime_changes_per_min', 10 FROM generate_series(10, 100, 5) m;
    INSERT INTO bauta.metric_points (at, node, name, value)
    SELECT now() - make_interval(mins => m), 'n1', 'realtime_changes_per_min', 600 FROM generate_series(1, 3) m;
    INSERT INTO bauta.metric_points (at, node, name, value) VALUES (now() - interval '1 minute', 'n1', 'realtime_connections_percent', 86);
  `);
  await s.ctx.schema.load();
});

after(async () => {
  await s?.close();
});

const admin = (method: string, url: string, payload?: unknown, headers: Record<string, string> = {}) =>
  s.app.inject({
    method: method as 'GET',
    url,
    remoteAddress: '127.0.0.1',
    headers: { apikey: service, ...headers },
    ...(payload !== undefined && { payload: payload as object }),
  });

type F = { key: string; kind: string; object: string; level: string; type: string; title: string };
async function findings() {
  const r = await admin('POST', '/admin/v1/database/advisor/run');
  assert.equal(r.statusCode, 200, r.body);
  const all = await admin('GET', '/admin/v1/advisors');
  return (all.json().findings as (F & { resolved_at: string | null })[]).filter((f) => !f.resolved_at);
}

test('PostgreSQL patch releases: behind, current and unsupported versions', () => {
  assert.deepEqual(parseVersion('16.4 (Ubuntu 16.4-1.pgdg24.04+1)'), [16, 4]);
  const behind = patchFinding('16.4');
  assert.equal(behind?.kind, 'postgres_patch_available');
  assert.match(behind!.title, new RegExp(LATEST_PATCH[16].replace('.', '\\.')));
  assert.equal(patchFinding(LATEST_PATCH[17]), undefined);
  assert.equal(patchFinding('19.1'), undefined, 'a major newer than this release knows is left alone');
  assert.equal(patchFinding('13.20')?.kind, 'postgres_major_unsupported');
  assert.equal(
    patchFinding('14.25')?.kind,
    'postgres_major_unsupported',
    'PostgreSQL 14 reached end of life in November 2026',
  );
});

test('new rules: passwords, GraphQL for signed-in users, a secret key in a browser, health', async () => {
  // A secret key sent by a page on another site is refused, and remembered.
  const created = await admin('POST', '/admin/v1/api-keys', { kind: 'secret', name: 'backend' });
  assert.equal(created.statusCode, 201, created.body);
  const secret = created.json().secret as string;
  const leaked = await s.app.inject({
    method: 'GET',
    url: '/rest/v1/members',
    remoteAddress: '127.0.0.1',
    headers: { apikey: secret, origin: 'https://shop.example' },
  });
  assert.equal(leaked.statusCode, 401, leaked.body);
  assert.equal(leaked.json().code, 'secret_key_in_browser');
  await (s.ctx.telemetry as unknown as { flush(): Promise<void> }).flush();

  const fs = await findings();
  const has = (kind: string) => fs.find((f) => f.kind === kind);
  assert.ok(has('auth_password_min_length'), 'minimum length 6');
  assert.ok(has('auth_password_policy_missing'), 'no required characters');
  const gql = fs.find((f) => f.kind === 'graphql_authenticated_table_exposed' && f.object === 'public.members');
  assert.ok(gql, 'members is visible to signed-in users in GraphQL');
  const key = has('secret_key_exposed');
  assert.ok(key, 'the leaked secret key is reported');
  assert.equal(key!.level, 'error');
  assert.match(key!.title, /backend/);

  const api = has('api_error_rate_high');
  assert.ok(api, 'Data API failed in every window');
  assert.equal(api!.type, 'health');
  assert.match(api!.title, /10%/);
  assert.equal(has('auth_error_rate_high'), undefined, 'one bad window is not persistent');
  assert.ok(has('realtime_authz_slow'));
  assert.match(has('realtime_changes_spike')!.title, /600 database changes a minute/);
  assert.match(has('realtime_clients_near_limit')!.title, /86%/);
  // The server here runs a current patch release.
  assert.equal(has('postgres_patch_available'), undefined);

  // Rules are listed with the others, so they can be turned off or given another level.
  const rules = (await admin('GET', '/admin/v1/advisors/rules')).json();
  const kinds = JSON.stringify(rules);
  for (const k of [
    'auth_password_min_length',
    'secret_key_exposed',
    'storage_error_rate_high',
    'realtime_clients_near_limit',
  ])
    assert.ok(kinds.includes(k), k);

  // Revoking the key ends the finding on the next run.
  await admin('DELETE', `/admin/v1/api-keys/${created.json().id}`);
  assert.equal(
    (await findings()).find((f) => f.kind === 'secret_key_exposed'),
    undefined,
  );
});

test('issues: categories, a category filter, and a page per issue with its history', async () => {
  await s.ctx.db.query(
    `INSERT INTO bauta.alert_incidents (rule_name, severity, message, started_at, resolved_at)
       VALUES ('Slow API', 'warning', 'p95 above 2s', now() - interval '3 days', now() - interval '3 days' + interval '20 minutes'),
              ('Slow API', 'warning', 'p95 above 2s again', now() - interval '10 minutes', NULL)`,
  );
  await s.ctx.db.query(
    `WITH i AS (INSERT INTO sentinel.incidents (title, severity, summary) VALUES ('Scraping', 3, 'One IP read every row') RETURNING id)
     INSERT INTO sentinel.incident_notes (incident_id, kind, body, author) SELECT id, 'action', 'Blocked the IP', 'ops' FROM i`,
  );
  let r = await admin('GET', '/admin/v1/issues');
  assert.equal(r.statusCode, 200, r.body);
  const all = r.json();
  assert.ok(all.by_category.security >= 2 && all.by_category.health >= 2, JSON.stringify(all.by_category));
  for (const i of all.open) assert.ok(['security', 'performance', 'health'].includes(i.category), i.id);
  assert.equal(all.open.find((i: { id: string }) => i.id.startsWith('alert:')).category, 'health');

  r = await admin('GET', '/admin/v1/issues?category=security');
  const sec = r.json();
  assert.ok(sec.open.length > 0 && sec.open.every((i: { category: string }) => i.category === 'security'));
  assert.equal((await admin('GET', '/admin/v1/issues?category=money')).statusCode, 400);

  // An advisor finding's page: what it is, how to fix, when it was seen.
  const adv = all.open.find((i: { id: string }) => i.id.startsWith('advisor:api_error_rate_high'));
  r = await admin('GET', `/admin/v1/issues/${encodeURIComponent(adv.id)}`);
  assert.equal(r.statusCode, 200, r.body);
  const a = r.json();
  assert.equal(a.category, 'health');
  assert.equal(a.rule.kind, 'api_error_rate_high');
  assert.ok(a.occurrences >= 1);
  assert.equal(a.history[0].event, 'First found');

  // An alert's page lists every time its rule fired.
  const alert = all.open.find((i: { title: string }) => i.title === 'Alert: Slow API');
  const al = (await admin('GET', `/admin/v1/issues/${encodeURIComponent(alert.id)}`)).json();
  assert.equal(al.occurrences, 2);
  assert.equal(al.related.length, 2);
  assert.ok(al.related.some((x: { resolved_at: string | null }) => x.resolved_at));

  // An incident's page is its timeline.
  const inc = all.open.find((i: { title: string }) => i.title.startsWith('Incident: Scraping'));
  const ip = (await admin('GET', `/admin/v1/issues/${encodeURIComponent(inc.id)}`)).json();
  assert.deepEqual(
    ip.history.map((e: { event: string }) => e.event),
    ['Opened', 'Action'],
  );
  assert.match(ip.history[1].detail, /Blocked the IP \(ops\)/);

  assert.equal((await admin('GET', '/admin/v1/issues/advisor%3Anope')).statusCode, 404);
  assert.equal((await admin('GET', '/admin/v1/issues/alert%3Aabc')).statusCode, 404);
  assert.equal((await admin('GET', '/admin/v1/issues/whatever')).statusCode, 404);
});

test('rules: database down, database not usable and firing alerts are advisor rules that raise issues', async () => {
  const { Advisor } = await import('../../src/schema/advisor.js');
  const { Database } = await import('../../src/db/index.js');
  const { batch9Lints } = await import('../../src/schema/health-lints.js');
  const kinds = ((await admin('GET', '/admin/v1/advisors/rules')).json() as { kind: string; type: string }[]).filter(
    (r) => ['database_unreachable', 'database_not_usable', 'alerts_firing'].includes(r.kind),
  );
  assert.deepEqual(kinds.map((r) => [r.kind, r.type]).sort(), [
    ['alerts_firing', 'health'],
    ['database_not_usable', 'health'],
    ['database_unreachable', 'health'],
  ]);

  // Infrastructure alerts firing: a live finding per incident, which the rule can turn off,
  // and which then also keeps firing alerts out of Issues.
  await s.ctx.db.query(`UPDATE bauta.alert_incidents SET resolved_at = now() WHERE resolved_at IS NULL`);
  await s.ctx.db.query(
    `INSERT INTO bauta.alert_incidents (rule_name, severity, message) VALUES ('Disk nearly full', 'critical', '95% used')`,
  );
  let health = (await admin('GET', '/admin/v1/advisors?type=health')).json();
  const firing = health.findings.find(
    (f: F & { resolved_at: string | null }) => f.kind === 'alerts_firing' && !f.resolved_at,
  );
  assert.ok(firing, JSON.stringify(health.findings.map((f: F) => f.kind)));
  assert.equal(firing.level, 'error');
  assert.match(firing.detail, /#\/observability\/~alerts/);
  let issues = (await admin('GET', '/admin/v1/issues')).json();
  assert.ok(issues.open.some((i: { title: string }) => i.title === 'Alert: Disk nearly full'));
  // Listed once (as the alert), not again as its advisor finding.
  assert.ok(!issues.open.some((i: { id: string }) => i.id.startsWith('advisor:alerts_firing')));
  assert.equal((await admin('PUT', '/admin/v1/advisors/rules/alerts_firing', { enabled: false })).statusCode, 200);
  issues = (await admin('GET', '/admin/v1/issues')).json();
  assert.ok(!issues.open.some((i: { title: string }) => i.title === 'Alert: Disk nearly full'));
  health = (await admin('GET', '/admin/v1/advisors?type=health')).json();
  assert.ok(
    !health.findings.some((f: F & { resolved_at: string | null }) => f.kind === 'alerts_firing' && !f.resolved_at),
  );
  await admin('PUT', '/admin/v1/advisors/rules/alerts_firing', { enabled: true });
  await s.ctx.db.query(`UPDATE bauta.alert_incidents SET resolved_at = now() WHERE resolved_at IS NULL`);

  // Database not usable: a connection with default_transaction_read_only on still stores the finding.
  const url = s.ctx.cfg.databaseUrl;
  const ro = new Database(url, 2, { default_transaction_read_only: 'on' });
  try {
    const a = new Advisor(ro, { intervalMs: 0, autoAnalyze: false, cfg: s.ctx.cfg });
    const r = await a.runLive();
    assert.ok(r && r.findings >= 1, JSON.stringify(r));
    const row = (
      await s.ctx.db.query(
        `SELECT level, title, resolved_at FROM bauta.advisor_findings WHERE key = 'database_not_usable:database'`,
      )
    ).rows[0];
    assert.equal(row.level, 'error');
    assert.match(row.title, /read-only/);
    assert.equal(row.resolved_at, null);
    issues = (await admin('GET', '/admin/v1/issues')).json();
    assert.ok(issues.open.some((i: { id: string }) => i.id === 'advisor:database_not_usable:database'));
  } finally {
    await ro.close();
  }
  // Writable again: the next live run resolves it.
  await s.advisor.runLive();
  assert.ok(
    (await s.ctx.db.query(`SELECT resolved_at FROM bauta.advisor_findings WHERE key = 'database_not_usable:database'`))
      .rows[0].resolved_at,
  );
  // Close to transaction ID wraparound (the age is not something a test can reach for real).
  const found: { kind: string; level: string; title: string }[] = [];
  await batch9Lints(
    (async (sql: string) =>
      sql.includes('pg_is_in_recovery') ? [{ recovery: false, ro: false, xid_age: '1700000000' }] : []) as never,
    (f) => found.push(f),
    async (name, fn) => (name === 'database usable' ? fn() : undefined),
  );
  assert.deepEqual(
    found.map((f) => [f.kind, f.level]),
    [['database_not_usable', 'error']],
  );
  assert.match(found[0].title, /79% of the way to wraparound/);

  // Database process down: nothing answers, so the advisor keeps the outage, Issues shows it from
  // memory, and it is stored as a resolved finding once the database is back.
  const gone = new Database('postgres://postgres@127.0.0.1:1/postgres', 1);
  const a = new Advisor(gone, { intervalMs: 0, autoAnalyze: false, cfg: s.ctx.cfg });
  await assert.rejects(a.runLive());
  const o = a.outage();
  assert.equal(o?.kind, 'database_unreachable');
  assert.match(o!.detail!, /ECONNREFUSED|connect/);
  const { default: Fastify } = await import('fastify');
  const { advisorRoutes } = await import('../../src/schema/advisor-routes.js');
  const app = Fastify();
  advisorRoutes(app, { ...s.ctx, db: gone } as typeof s.ctx, a);
  try {
    const down = await app.inject({ method: 'GET', url: '/admin/v1/issues', headers: { apikey: service } });
    assert.equal(down.statusCode, 200, down.body);
    assert.equal(down.json().database_unreachable, true);
    assert.equal(down.json().open[0].id, 'advisor:database_unreachable:database');
    assert.equal(down.json().open[0].severity, 'critical');
  } finally {
    await app.close();
    await gone.close();
  }
  (a as unknown as { db: unknown }).db = s.ctx.db;
  await a.runLive();
  assert.equal(a.outage(), undefined);
  const rec = (
    await s.ctx.db.query(
      `SELECT title, resolved_at FROM bauta.advisor_findings WHERE kind = 'database_unreachable' ORDER BY first_seen DESC`,
    )
  ).rows;
  assert.equal(rec.length, 1);
  assert.match(rec[0].title, /did not answer for about 1 minute/);
  assert.ok(rec[0].resolved_at);
  issues = (await admin('GET', '/admin/v1/issues?category=health')).json();
  assert.ok(issues.resolved.some((i: { id: string }) => i.id.startsWith('advisor:database_unreachable:')));
  // Turned off, an outage is not shown.
  await admin('PUT', '/admin/v1/advisors/rules/database_unreachable', { enabled: false });
  const b = new Advisor(s.ctx.db, { intervalMs: 0, autoAnalyze: false, cfg: s.ctx.cfg });
  await b.runLive();
  b.noteUnreachable(new Error('down'));
  assert.equal(b.outage(), undefined);
  await admin('PUT', '/admin/v1/advisors/rules/database_unreachable', { enabled: true });
});
