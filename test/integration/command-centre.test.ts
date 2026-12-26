import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import type { Server } from '../../src/server.js';
import { freshServer, newIp } from './helpers.js';

/** The command centre (transformation plan, phase A): topology map and capacity forecasts. */
const DB = 'bauta_test_command_centre';
let s: Server;
let anon: string;
let service: string;

before(async () => {
  s = await freshServer(DB);
  anon = await s.ctx.jwt.anonKey;
  service = await s.ctx.jwt.serviceKey;
});

after(async () => {
  await s.close();
});

const get = (url: string, key = service) =>
  s.app.inject({ method: 'GET', url, headers: { apikey: key }, remoteAddress: newIp() });

type Node = {
  id: string;
  layer: unknown;
  status: string;
  detail: string;
  metrics: { label: string; value: unknown }[];
};

test('the topology map shows each part with its measured status and the traffic between them', async () => {
  // Some traffic to Auth; Edge Functions get none, so they must show as idle rather than healthy.
  for (let i = 0; i < 5; i++)
    await s.app.inject({ method: 'GET', url: '/auth/v1/settings', headers: { apikey: anon } });
  await s.telemetry.flush();
  await s.telemetry.flushRollups();
  await s.sampler.sample();

  const r = await get('/admin/v1/topology');
  assert.equal(r.statusCode, 200, r.body);
  const t = r.json() as {
    status: string;
    nodes: Node[];
    edges: { from: string; to: string; per_min?: number }[];
    window_minutes: number;
  };
  const node = (id: string) => t.nodes.find((n) => n.id === id);
  assert.equal(t.window_minutes, 15);

  const auth = node('auth')!;
  assert.equal(auth.status, 'ok', auth.detail);
  assert.match(auth.detail, /^\d+ requests, 0 server errors/);
  assert.equal(node('functions')!.status, 'idle', 'no traffic is idle, not healthy');
  assert.equal(node('gateway')!.layer, 0);

  const db = node('database')!;
  assert.equal(db.status, 'ok');
  assert.match(db.detail, /^PostgreSQL \d+/);
  assert.ok(db.metrics.find((m) => m.label === 'Size' && Number(m.value) > 0));

  // Backups are off in tests: a warning, not a green light.
  assert.equal(node('backups')!.status, 'warn');
  assert.equal(node('opalava')!.status, 'off');
  assert.equal(node('sentinel')!.layer, 'security');
  assert.ok(
    t.nodes.some((n) => n.layer === 'servers'),
    'this server, from its heartbeat',
  );
  // The object store on local disk, measured by the sampler.
  assert.notEqual(node('objects')!.status, 'unknown');

  const toAuth = t.edges.find((e) => e.from === 'gateway' && e.to === 'auth')!;
  assert.ok(toAuth.per_min! > 0);
  assert.ok(t.edges.some((e) => e.from === 'database' && e.to === 'backups'));
  assert.ok(['ok', 'warn', 'fail', 'idle'].includes(t.status));
});

test('the topology map adds jobs, external services and client applications only where they exist', async () => {
  const nodes = async () =>
    (await get('/admin/v1/topology')).json() as { nodes: Node[]; edges: { from: string; to: string }[] };
  const before = await nodes();
  for (const id of ['schedules', 'workflows', 'oauth-apps', 'access-tokens', 'github', 'stripe', 'pipelines'])
    assert.equal(
      before.nodes.find((n) => n.id === id),
      undefined,
      `${id} is not shown when there is none`,
    );
  // Mail goes to the log in tests: shown as off, with what it is set to instead.
  const smtp = before.nodes.find((n) => n.id === 'smtp')!;
  assert.equal(smtp.status, 'off');
  assert.equal(smtp.layer, 'external');

  await s.ctx.db.query(`
    INSERT INTO bauta.cron_jobs (name, schedule, command, last_status, last_run_at)
      VALUES ('topo-nightly', '0 3 * * *', 'SELECT 1', 'failed', now());
    INSERT INTO bauta.workflows (name, trigger, steps) VALUES ('topo-flow', '{"type":"manual"}', '[]');
    INSERT INTO bauta.workflow_runs (workflow_id, trigger, status)
      SELECT id, 'manual', 'failed' FROM bauta.workflows WHERE name = 'topo-flow';
    INSERT INTO auth.oauth_clients (client_id, client_type, name, redirect_uris)
      VALUES ('topo-app', 'public', 'Topology app', ARRAY['https://app.example.com/cb']);
    INSERT INTO bauta.access_tokens (name, prefix, token_hash, scopes, created_by, expires_at, last_used_at)
      VALUES ('topo-ci', 'stp_pat_abcd', 'topo-hash', ARRAY['project:read'], 'test', now() + interval '1 day', now());
  `);
  const after = await nodes();
  const node = (id: string) => after.nodes.find((n) => n.id === id)!;
  assert.equal(node('schedules').status, 'warn');
  assert.equal(node('schedules').layer, 'jobs');
  assert.match(node('schedules').detail, /1 failed/);
  assert.equal(node('workflows').status, 'warn');
  assert.ok(node('workflows').metrics.find((m) => m.label === 'Failed (24 h)' && m.value === 1));
  assert.equal(node('oauth-apps').status, 'idle', 'registered but nobody signed in through it');
  assert.equal(node('oauth-apps').layer, 'clients');
  assert.equal(node('access-tokens').status, 'ok');
  // Client applications feed the gateway.
  assert.ok(after.edges.some((e) => e.from === 'access-tokens' && e.to === 'gateway'));
  // Nothing secret is in the map: no token hash, no SMTP credentials.
  assert.doesNotMatch(JSON.stringify(after), /topo-hash/);
});

test('capacity forecasts fit the stored history and say when a limit is reached', async () => {
  // 48 hours of disk samples: 10 GB free now, losing 1 GB a day: about 10 days left.
  const node = 'forecast-node';
  await s.ctx.db.query(
    `INSERT INTO bauta.metric_points (at, node, name, labels, value)
     SELECT now() - make_interval(hours => h), $1, 'disk_free_bytes', '{"dir":"storage"}', 10e9 + (1e9 / 24) * h
       FROM generate_series(0, 47) h`,
    [node],
  );
  // Connections: 40 of 100, growing 2 a day: 30 days.
  await s.ctx.db.query(
    `INSERT INTO bauta.metric_points (at, node, name, value)
     SELECT now() - make_interval(hours => h), 'project', n, v
       FROM generate_series(0, 47) h,
            LATERAL (VALUES ('db_connections_total', 40 - (2.0 / 24) * h), ('db_connections_max', 100)) x(n, v)`,
  );

  const r = await get('/admin/v1/capacity');
  assert.equal(r.statusCode, 200, r.body);
  const c = r.json() as {
    method: string;
    items: {
      id: string;
      status: string;
      days_left: number | null;
      per_day: number | null;
      limit: number | null;
      series: unknown[];
    }[];
  };
  assert.match(c.method, /least squares/);
  const disk = c.items.find((i) => i.id === `disk:${node}:storage`)!;
  assert.ok(disk, JSON.stringify(c.items.map((i) => i.id)));
  assert.ok(Math.abs(disk.days_left! - 10) < 0.5, `disk days ${disk.days_left}`);
  assert.equal(disk.status, 'warn');
  assert.equal(disk.series.length, 48);

  const conns = c.items.find((i) => i.id === 'db_connections')!;
  assert.equal(conns.limit, 100);
  assert.ok(Math.abs(conns.days_left! - 30) < 1.5, `connections days ${conns.days_left}`);

  // Without enough history there is no line, and the status says unknown rather than ok.
  const users = c.items.find((i) => i.id === 'users')!;
  assert.equal(users.per_day, null);
  assert.equal(users.status, 'unknown');
});

test('both need metrics:read', async () => {
  assert.equal((await get('/admin/v1/topology', anon)).statusCode, 403);
  assert.equal((await get('/admin/v1/capacity', anon)).statusCode, 403);
});

test('a server replaced by a newer one (a deploy) is not counted as failing; one that died is', async () => {
  const db = s.ctx.db;
  // The running server's own row is fresh. Add an old copy that stopped five minutes ago, two
  // minutes after this one started: what a deploy leaves behind.
  await db.query(`UPDATE sentinel.nodes SET started_at = now() - interval '7 minutes', last_seen = now()`);
  await db.query(
    `INSERT INTO sentinel.nodes (id, hostname, version, store, started_at, last_seen)
     VALUES ('old-copy', 'old-container', '0.25.0', 'memory', now() - interval '3 days', now() - interval '5 minutes')`,
  );
  let t = (await get('/admin/v1/topology')).json();
  let old = t.nodes.find((n: Node) => n.id === 'server:old-copy') as Node;
  assert.equal(old.status, 'off');
  assert.match(old.detail, /Replaced by a newer server/);
  assert.notEqual(t.status, 'fail', 'the deploy must not turn the command centre red');
  let h = (await get('/admin/v1/health')).json();
  assert.ok(!h.checks.some((c: { id: string }) => c.id === 'servers'), 'no "stopped reporting" item');

  // A server that stopped while the others kept running (no newer one took over) still fails.
  await db.query(`UPDATE sentinel.nodes SET started_at = now() - interval '3 hours' WHERE id <> 'old-copy'`);
  t = (await get('/admin/v1/topology')).json();
  old = t.nodes.find((n: Node) => n.id === 'server:old-copy') as Node;
  assert.equal(old.status, 'fail');
  assert.match(old.detail, /Stopped reporting 5 min ago/);
  assert.equal(t.status, 'fail');
  h = (await get('/admin/v1/health')).json();
  assert.ok(
    h.checks.some((c: { id: string; title: string }) => c.id === 'servers' && /1 server stopped/.test(c.title)),
  );
  await db.query(`DELETE FROM sentinel.nodes WHERE id = 'old-copy'`);
});
