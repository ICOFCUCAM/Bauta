import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import type { Server } from '../../src/server.js';
import { dayPartitions, dropOldPartitions, ensureDayPartitions } from '../../src/observability/partitions.js';
import { freshServer } from './helpers.js';

// M3.1: SLOs measured from request counts, error budgets, burn-rate alerts, incident handling.
// M3.7: the SLO samples table is split by day; retention drops whole days.
let s: Server;
let key: string;

before(async () => {
  s = await freshServer('bauta_test_slos');
  key = await s.ctx.jwt.serviceKey;
});
after(() => s.close());

const call = (method: 'GET' | 'POST' | 'PATCH' | 'DELETE', url: string, payload?: unknown) =>
  s.app.inject({ method, url, headers: { apikey: key }, payload: payload as object });

/** Request counts for a made-up service, `minutesAgo` back: `ok` 2xx answered fast, `slow` 2xx at 1 s, `err` 5xx. */
async function traffic(minutesAgo: number, ok: number, slow: number, err: number) {
  // Bucket 7 (index 6) is ≤ 100 ms; index 9 is ≤ 1000 ms.
  const fast = Array(15).fill(0);
  fast[6] = ok;
  const slowB = Array(15).fill(0);
  slowB[9] = slow;
  const errB = Array(15).fill(0);
  errB[6] = err;
  for (const [cls, n, b] of [
    [2, ok + slow, fast.map((v, i) => v + slowB[i])],
    [5, err, errB],
  ] as const) {
    if (!n) continue;
    await s.ctx.db.query(
      `INSERT INTO bauta.request_stats (minute, service, route, method, status_class, count, bytes_in, bytes_out, duration_sum, buckets)
       VALUES (date_trunc('minute', now()) - make_interval(mins => $1), 'slotest', '/slotest/v1/things', 'GET', $2, $3, 0, 0, 0, $4)
       ON CONFLICT DO NOTHING`,
      [minutesAgo, cls, n, b],
    );
  }
}

test('an availability SLO measures the share of non-5xx requests, its error budget and burn rates', async () => {
  // Over the last 3 days: 10,000 requests, 5 server errors (0.05%, half a 99.9% budget). In the
  // last hour, 100 requests with 2 errors (2% bad: 20× the budget's rate).
  await traffic(3000, 9895, 0, 3);
  await traffic(30, 98, 0, 2);
  const r = await call('POST', '/admin/v1/slos', {
    name: 'slotest availability',
    service: 'slotest',
    kind: 'availability',
    objective: 99.9,
    window_days: 7,
    runbook_url: 'https://runbooks.example/slotest',
  });
  assert.equal(r.statusCode, 201, r.body);
  const slo = r.json();
  assert.equal(slo.status.total, 9998);
  assert.equal(slo.status.good, 9993);
  assert.equal(slo.status.met, true);
  // 5 bad of a 9.998-request budget: about half left.
  assert.ok(Math.abs(slo.status.budget_remaining - (1 - 5 / 9.998)) < 0.001, String(slo.status.budget_remaining));
  assert.equal(slo.status.budget_requests_left, 4);
  assert.equal(slo.status.burn['1h'], 20);
  assert.ok(slo.status.burn['3d'] < 1);

  // Validation: a bound that is not a histogram bucket, a window past metric retention, a bad URL.
  for (const [body, re] of [
    [{ name: 'x', kind: 'latency', objective: 99, latency_ms: 300 }, /latency_ms must be one of/],
    [{ name: 'x', kind: 'availability', objective: 99, window_days: 365 }, /window_days must be 1 to 90/],
    [{ name: 'x', kind: 'availability', objective: 100 }, /objective/],
    [{ name: 'x', kind: 'availability', objective: 99, runbook_url: 'javascript:alert(1)' }, /runbook_url/],
  ] as const) {
    const bad = await call('POST', '/admin/v1/slos', body);
    assert.equal(bad.statusCode, 400);
    assert.match(bad.json().message, re);
  }
  assert.equal(
    (await call('POST', '/admin/v1/slos', { name: 'slotest availability', kind: 'availability', objective: 99 }))
      .statusCode,
    409,
  );
});

test('a latency SLO counts requests answered within its bound', async () => {
  await traffic(20, 0, 50, 0); // 50 requests at about 1 s
  const r = await call('POST', '/admin/v1/slos', {
    name: 'slotest latency',
    service: 'slotest',
    kind: 'latency',
    objective: 99,
    latency_ms: 500,
    window_days: 7,
  });
  assert.equal(r.statusCode, 201, r.body);
  const st = r.json().status;
  // The 5xx were fast too, so only the 50 slow ones are bad for latency.
  assert.equal(st.total, 10048);
  assert.equal(st.good, 9998);
  // A 250 ms bound includes fewer buckets; 1000 ms includes the slow ones.
  const loose = await call('PATCH', '/admin/v1/slos/slotest latency', { latency_ms: 1000 });
  assert.equal(loose.json().status.good, 10048);
});

test('burn-rate alerts open an incident that can be acknowledged, assigned, noted and resolved', async () => {
  const add = await call('POST', '/admin/v1/slos/slotest availability/burn-alerts', {});
  assert.equal(add.statusCode, 201);
  const rules = add.json();
  assert.deepEqual(
    rules.map((x: { name: string; threshold: number; window_min: number }) => [x.name, x.threshold, x.window_min]),
    [
      ['slotest availability: fast burn', 14.4, 60],
      ['slotest availability: slow burn', 6, 360],
    ],
  );
  // Asking again adds nothing.
  assert.equal((await call('POST', '/admin/v1/slos/slotest availability/burn-alerts', {})).json().length, 0);

  // Fast burn over 1 h: 20× in the hour and 20× in its last 5 minutes? The 5-minute window has no
  // traffic, so the multiwindow rule does not fire on an hour-old spike that has stopped.
  await s.alerts.evaluateAll();
  const quiet = (await call('GET', '/admin/v1/alerts/incidents?open=true')).json();
  assert.equal(quiet.filter((i: { rule_name: string }) => i.rule_name.startsWith('slotest')).length, 0);

  // Errors now: the short window burns too, and the fast-burn rule fires.
  await traffic(1, 10, 0, 10);
  await s.alerts.evaluateAll();
  const open = (await call('GET', '/admin/v1/alerts/incidents?open=true'))
    .json()
    .filter((i: { rule_name: string }) => i.rule_name === 'slotest availability: fast burn');
  assert.equal(open.length, 1, JSON.stringify(open));
  const id = open[0].id;
  assert.equal(open[0].runbook_url, 'https://runbooks.example/slotest');
  assert.equal(open[0].severity, 'critical');

  const ack = await call('POST', `/admin/v1/alerts/incidents/${id}/acknowledge`);
  assert.equal(ack.statusCode, 200);
  assert.ok(ack.json().acknowledged_at);
  assert.equal(ack.json().assignee, ack.json().acknowledged_by);
  const asg = await call('PATCH', `/admin/v1/alerts/incidents/${id}`, { assignee: 'kari@example.com' });
  assert.equal(asg.json().assignee, 'kari@example.com');
  const note = await call('POST', `/admin/v1/alerts/incidents/${id}/notes`, { text: 'Rolled back the deploy.' });
  assert.equal(note.statusCode, 201);
  assert.equal(note.json().notes[0].text, 'Rolled back the deploy.');
  const one = (await call('GET', `/admin/v1/alerts/incidents/${id}`)).json();
  assert.equal(one.rule.kind, 'slo_burn_rate');
  assert.equal(one.notes.length, 1);
  assert.equal((await call('POST', `/admin/v1/alerts/incidents/${id}/resolve`)).statusCode, 200);
  assert.equal((await call('POST', `/admin/v1/alerts/incidents/${id}/resolve`)).statusCode, 409);
  assert.equal((await call('GET', '/admin/v1/alerts/incidents/abc')).statusCode, 400);

  // Every change is audited.
  const actions = (
    await s.ctx.db.query(
      `SELECT action FROM bauta.audit_log WHERE action LIKE 'incident.%' OR action LIKE 'slo.%' ORDER BY id`,
    )
  ).rows.map((r) => r.action);
  for (const a of [
    'slo.create',
    'slo.update',
    'slo.burn_alerts',
    'incident.acknowledge',
    'incident.update',
    'incident.note',
    'incident.resolve',
  ])
    assert.ok(actions.includes(a), a);
});

test('SLO samples are kept hourly in day partitions, and old days are dropped whole', async () => {
  const db = s.ctx.db;
  const now = new Date();
  await ensureDayPartitions(db, 'slo_samples', 3, now);
  const days = await dayPartitions(db, 'slo_samples');
  assert.ok(days.length >= 4, JSON.stringify(days));

  await s.slos.tick(now);
  await s.slos.tick(now); // the same hour: no second sample
  const slo = (await call('GET', '/admin/v1/slos/slotest availability')).json();
  assert.equal(slo.samples.length, 1);
  // The live status counts requests made since the sample (other tests run alongside): never fewer.
  const sampled = Number(slo.samples[0].total);
  assert.ok(sampled > 0 && sampled <= slo.status.total, `${sampled} sampled, ${slo.status.total} now`);
  // The sample landed in today's partition, not the default.
  const where = await db.query(`SELECT tableoid::regclass::text AS t FROM bauta.slo_samples LIMIT 1`);
  assert.match(where.rows[0].t, new RegExp(`slo_samples_p${now.toISOString().slice(0, 10).replace(/-/g, '')}`));

  // An old day with its own partition, and one without (its row lands in the default partition).
  const tag = (d: Date) => d.toISOString().slice(0, 10).replace(/-/g, '');
  const old = new Date(now.getTime() - 100 * 86_400_000);
  const gap = new Date(now.getTime() - 95 * 86_400_000);
  await ensureDayPartitions(db, 'slo_samples', 0, old);
  for (const at of [old, gap])
    await db.query(`INSERT INTO bauta.slo_samples (at, slo_id, good, total) VALUES ($1, $2, 1, 1)`, [at, slo.id]);
  const inDefault = await db.query(`SELECT count(*)::int AS n FROM bauta.slo_samples_default`);
  assert.equal(inDefault.rows[0].n, 1);
  const dropped = await dropOldPartitions(db, 'slo_samples', 90, now);
  assert.deepEqual(dropped, [`slo_samples_p${tag(old)}`]);
  const left = await db.query(`SELECT count(*)::int AS n FROM bauta.slo_samples WHERE at < now() - interval '90 days'`);
  assert.equal(left.rows[0].n, 0);
  // Today's sample is kept.
  assert.equal((await call('GET', '/admin/v1/slos/slotest availability')).json().samples.length, 1);

  // Deleting an SLO deletes its history.
  assert.equal((await call('DELETE', '/admin/v1/slos/slotest latency')).statusCode, 204);
  assert.equal((await call('GET', '/admin/v1/slos/slotest latency')).statusCode, 404);
});
