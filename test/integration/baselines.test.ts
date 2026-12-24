import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import type { Server } from '../../src/server.js';
import { detectAnomalies } from '../../src/observability/baselines.js';
import { freshServer, newIp } from './helpers.js';

/** Behavioural baselines (transformation plan, phase C2): norms learned from stored traffic. */
let s: Server;
let service: string;

before(async () => {
  s = await freshServer('bauta_test_baselines');
  service = await s.ctx.jwt.serviceKey;
  // Two days of steady traffic on one route and by one credential, then a burst in the last minutes.
  await s.ctx.db.query(`
    INSERT INTO bauta.request_stats (minute, service, route, method, status_class, count, bytes_in, bytes_out, duration_sum, buckets)
    SELECT date_trunc('minute', now()) - g * interval '1 minute', 'api', '/rest/v1/:table', 'GET', 2, 10, 0, 0, 50, '{}'
      FROM generate_series(20, 2 * 24 * 60) g;
    INSERT INTO bauta.request_stats (minute, service, route, method, status_class, count, bytes_in, bytes_out, duration_sum, buckets)
    SELECT date_trunc('minute', now()) - g * interval '1 minute', 'api', '/rest/v1/:table', 'GET', 2, 200, 0, 0, 50, '{}'
      FROM generate_series(1, 5) g;
    INSERT INTO bauta.credential_stats (minute, credential, requests, errors)
    SELECT date_trunc('minute', now()) - g * interval '1 minute', 'role:anon', 10, 0 FROM generate_series(20, 2 * 24 * 60) g;
    INSERT INTO bauta.credential_stats (minute, credential, requests, errors)
    SELECT date_trunc('minute', now()) - g * interval '1 minute', 'role:anon', 20, 15 FROM generate_series(1, 5) g;`);
});

after(async () => {
  await s?.close();
});

const call = (url: string, key: string) =>
  s.app.inject({ method: 'GET', url, headers: { apikey: key }, remoteAddress: newIp() });

test('the report shows each norm and what is unusual now', async () => {
  const r = await call('/sentinel/v1/baselines', service);
  assert.equal(r.statusCode, 200, r.body);
  const body = JSON.parse(r.body);
  const route = body.norms.find((n: { key: string }) => n.key === 'GET /rest/v1/:table');
  assert.equal(route.state, 'unusual');
  assert.ok(Math.abs(route.mean - 150) < 5, `mean ${route.mean}`);
  assert.equal(route.anomalies[0].metric, 'requests');
  const anon = body.norms.find((n: { key: string }) => n.key === 'role:anon');
  assert.equal(anon.label, 'Anonymous users');
  assert.ok(anon.anomalies.some((a: { metric: string }) => a.metric === 'errors'));
  assert.equal((await call('/sentinel/v1/baselines', await s.ctx.jwt.anonKey)).statusCode, 403);
});

test('detection records each deviation once an hour and logs it', async () => {
  const logged: string[] = [];
  const first = await detectAnomalies(s.ctx.db, (_l, m) => logged.push(m));
  assert.ok(first.length >= 2);
  assert.ok(logged.some((m) => /Unusual traffic on GET \/rest\/v1\/:table/.test(m)));
  assert.equal((await detectAnomalies(s.ctx.db, () => undefined)).length, 0);
  const report = JSON.parse((await call('/sentinel/v1/baselines', service)).body);
  assert.ok(report.recent.length >= 2);
});

test('requests are counted per credential', async () => {
  await s.app.inject({ method: 'GET', url: '/admin/v1/me', headers: { apikey: service }, remoteAddress: newIp() });
  await s.ctx.telemetry!.flushRollups();
  const r = await s.ctx.db.query(
    `SELECT sum(requests)::int AS n FROM bauta.credential_stats WHERE credential = 'service_role'`,
  );
  assert.ok(r.rows[0].n >= 1);
});
