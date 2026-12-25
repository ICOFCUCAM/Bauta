import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import type { Server } from '../../src/server.js';
import { dayPartitions } from '../../src/observability/partitions.js';
import { freshServer, newIp } from './helpers.js';

// M3.2: failed functions and unhandled server errors are grouped by cause, with first and last
// seen, linked traces, and regressions when a resolved group comes back.
let s: Server;
let key: string;

before(async () => {
  s = await freshServer('bauta_test_error_tracking', { FUNCTIONS_DIR: '/tmp/bauta-test-error-tracking' });
  key = await s.ctx.jwt.serviceKey;
});
after(async () => {
  await s.close();
  delete process.env.FUNCTIONS_DIR;
});

const call = (method: 'GET' | 'POST' | 'PATCH' | 'PUT', url: string, payload?: unknown) =>
  s.app.inject({ method, url, headers: { apikey: key }, payload: payload as object });

const SOURCE = `
function load(id: string) {
  const orders: Record<string, { lines: string[] }> = {};
  // Throws a TypeError naming the id: the message differs, the cause does not.
  return orders[id].lines.length;
}
Deno.serve((req) => {
  const id = new URL(req.url).searchParams.get('id') ?? '0';
  if (id === 'other') throw new RangeError('Something else entirely');
  return new Response(String(load(id)));
});`;

test('a function that throws with different ids forms one group, with its stack and traces', async () => {
  const dep = await call('PUT', '/admin/v1/functions/orders', { verify_jwt: false, source: SOURCE });
  assert.ok(dep.statusCode < 300, dep.body);
  const traces: string[] = [];
  for (const id of ['41', '1288', '7']) {
    const r = await s.app.inject({ method: 'GET', url: `/functions/v1/orders?id=${id}`, remoteAddress: newIp() });
    assert.equal(r.statusCode, 500, r.body);
    traces.push(String(r.headers.traceparent).split('-')[1]);
  }
  await s.app.inject({ method: 'GET', url: '/functions/v1/orders?id=other', remoteAddress: newIp() });
  // Logs are written after the response: wait for the function log rows, then for the groups.
  let groups: { fingerprint: string; title: string; count: number; source: string; culprit: string }[] = [];
  for (let i = 0; i < 50; i++) {
    groups = (await call('GET', '/admin/v1/errors?source=function')).json();
    if (groups.reduce((n, g) => n + g.count, 0) >= 4) break;
    await new Promise((r) => setTimeout(r, 100));
  }
  assert.equal(groups.length, 2, JSON.stringify(groups));
  const g = groups.find((x) => x.title.startsWith('TypeError'))!;
  assert.equal(g.count, 3);
  assert.match(g.culprit, /load .*orders/);
  const other = groups.find((x) => x.title.startsWith('RangeError'))!;
  assert.equal(other.count, 1);

  const one = (await call('GET', `/admin/v1/errors/${g.fingerprint}`)).json();
  assert.equal(one.status, 'open');
  assert.ok(new Date(one.first_seen) <= new Date(one.last_seen));
  assert.equal(one.events.length, 3);
  // Each occurrence links to its request's trace.
  assert.deepEqual(new Set(one.events.map((e: { trace_id: string }) => e.trace_id)), new Set(traces));
  assert.equal(one.last_trace_id, traces[2]);
  assert.match(one.events[0].stack, /at load/);
  assert.equal(one.events[0].service, 'orders');
  assert.deepEqual(
    one.releases.map((r: { release: string; n: number }) => [r.release, r.n]),
    [['v1', 3]],
  );
  // Occurrences are kept in a day partition.
  assert.ok((await dayPartitions(s.ctx.db, 'error_events')).length >= 4);
});

test('a resolved group that happens again is a regression, and an alert rule sees it', async () => {
  const g = (await call('GET', '/admin/v1/errors?q=TypeError')).json()[0];
  const res = await call('PATCH', `/admin/v1/errors/${g.fingerprint}`, { status: 'resolved' });
  assert.equal(res.statusCode, 200, res.body);
  assert.equal(res.json().status, 'resolved');
  assert.equal((await call('PATCH', `/admin/v1/errors/${g.fingerprint}`, { status: 'gone' })).statusCode, 400);
  assert.equal((await call('GET', '/admin/v1/errors/not-a-fingerprint')).statusCode, 400);

  const rule = await call('POST', '/admin/v1/alerts/rules', {
    name: 'new or regressed function errors',
    kind: 'error_groups_new',
    params: { source: 'function' },
    threshold: 0,
    window_min: 5,
  });
  assert.equal(rule.statusCode, 200, rule.body);

  // A redeploy (version 2) that still has the bug.
  await call('PUT', '/admin/v1/functions/orders', { verify_jwt: false, source: SOURCE + '\n// v2' });
  await s.app.inject({ method: 'GET', url: '/functions/v1/orders?id=99', remoteAddress: newIp() });
  let again:
    { status: string; regressions: number; regressed_at: string | null; releases: { release: string }[] } | undefined;
  for (let i = 0; i < 50; i++) {
    again = (await call('GET', `/admin/v1/errors/${g.fingerprint}`)).json();
    if (again!.status === 'open') break;
    await new Promise((r) => setTimeout(r, 100));
  }
  assert.equal(again!.status, 'open');
  assert.equal(again!.regressions, 1);
  assert.ok(again!.regressed_at);
  assert.deepEqual(
    again!.releases.map((r) => r.release),
    ['v1', 'v2'],
  );
  await s.telemetry.flush();
  const logged = await s.ctx.db.query(`SELECT 1 FROM bauta.logs WHERE event = 'error.regressed'`);
  assert.equal(logged.rowCount, 1);

  await s.alerts.evaluateAll();
  const open = (await call('GET', '/admin/v1/alerts/incidents?open=true'))
    .json()
    .filter((i: { rule_name: string }) => i.rule_name === 'new or regressed function errors');
  assert.equal(open.length, 1);

  const audit = await s.ctx.db.query(
    `SELECT 1 FROM bauta.audit_log WHERE action = 'error_group.resolved' AND target = $1`,
    [g.fingerprint],
  );
  assert.equal(audit.rowCount, 1);
});

test('an unhandled server error is captured with its stack and request trace, never shown to the caller', async () => {
  // The server's error handler makes this same call for an unmapped error behind a 500 (no route
  // here fails that way on purpose), so the capture is made directly.
  s.ctx.errors!.capture({
    source: 'server',
    message: 'Error: connection to secret postgres://bauta:hunter2@db/x lost',
    stack: new Error('x').stack,
    service: 'rest',
    route: 'GET /rest/v1/:table',
    trace_id: 'a'.repeat(32),
    request_id: 'req-1',
  });
  await s.ctx.errors!.flush();
  const groups = (await call('GET', '/admin/v1/errors?source=server')).json();
  assert.equal(groups.length, 1);
  assert.ok(!groups[0].title.includes('hunter2'), groups[0].title);
  const one = (await call('GET', `/admin/v1/errors/${groups[0].fingerprint}`)).json();
  assert.equal(one.events[0].trace_id, 'a'.repeat(32));
  assert.ok(!JSON.stringify(one).includes('hunter2'));

  // Reading error groups needs logs:read: an anonymous caller is refused.
  const anon = await s.app.inject({ method: 'GET', url: '/admin/v1/errors' });
  assert.ok([401, 403].includes(anon.statusCode));
});
