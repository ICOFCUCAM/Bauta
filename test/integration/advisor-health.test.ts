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
