import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type Server as HttpServer } from 'node:http';
import type { Server } from '../../src/server.js';
import { freshServer } from './helpers.js';

// M3.3: alert rules for queue backlog, workflow failure rate and failing CDN purges; silences.
let s: Server;
let key: string;
let sink: HttpServer;
let sinkUrl: string;
let hits: { type?: string; text?: string }[] = [];

before(async () => {
  sink = createServer((req, res) => {
    let b = '';
    req.on('data', (d) => (b += d));
    req.on('end', () => {
      try {
        hits.push(JSON.parse(b));
      } catch {
        hits.push({ text: b });
      }
      res.end('ok');
    });
  });
  await new Promise<void>((r) => sink.listen(0, '127.0.0.1', () => r()));
  sinkUrl = `http://127.0.0.1:${(sink.address() as { port: number }).port}`;
  s = await freshServer('bauta_test_alert_silences', { WEBHOOK_ALLOW_PRIVATE_NETWORKS: 'true' });
  key = await s.ctx.jwt.serviceKey;
});
after(async () => {
  await s.close();
  sink.close();
  delete process.env.WEBHOOK_ALLOW_PRIVATE_NETWORKS;
});

const call = (method: 'GET' | 'POST' | 'PUT' | 'DELETE', url: string, payload?: unknown) =>
  s.app.inject({ method, url, headers: { apikey: key }, payload: payload as object });

async function rule(body: Record<string, unknown>) {
  const r = await call('POST', '/admin/v1/alerts/rules', { window_min: 5, ...body });
  assert.equal(r.statusCode, 200, r.body);
  return r.json();
}
const measure = async (id: string) => {
  await s.alerts.evaluateAll();
  return (await call('GET', '/admin/v1/alerts/rules')).json().find((r: { id: string }) => r.id === id).last_value;
};

test('queue backlog and oldest message age come from the queue samples', async () => {
  const db = s.ctx.db;
  await db.query(
    `INSERT INTO bauta.queue_samples (queue_name, at, depth, oldest_age_secs) VALUES
       ('emails', now() - interval '3 minutes', 5000, 900), ('emails', now() - interval '1 minute', 1200, 300),
       ('jobs', now() - interval '1 minute', 40, 20), ('old', now() - interval '2 hours', 99999, 99999)`,
  );
  const deepest = await rule({ name: 'backlog', kind: 'queue_backlog', threshold: 1000 });
  const jobs = await rule({ name: 'jobs backlog', kind: 'queue_backlog', threshold: 100, params: { queue: 'jobs' } });
  const age = await rule({ name: 'oldest', kind: 'queue_oldest_age_seconds', threshold: 600 });
  // The latest sample per queue counts; one outside the window does not.
  assert.equal(await measure(deepest.id), 1200);
  assert.equal(await measure(jobs.id), 40);
  assert.equal(await measure(age.id), 300);
});

test('workflow failure rate is the share of finished runs that failed, once enough have finished', async () => {
  const db = s.ctx.db;
  const wf = (
    await db.query(
      `INSERT INTO bauta.workflows (name, trigger, steps) VALUES ('nightly', '{"type":"manual"}', '[]') RETURNING id`,
    )
  ).rows[0].id;
  const r = await rule({
    name: 'nightly failing',
    kind: 'workflow_failure_rate',
    threshold: 20,
    params: { workflow: 'nightly' },
  });
  const run = (status: string, n: number) =>
    db.query(
      `INSERT INTO bauta.workflow_runs (workflow_id, trigger, status, finished_at)
       SELECT $1, 'manual', $2, now() - interval '1 minute' FROM generate_series(1, $3)`,
      [wf, status, n],
    );
  await run('failed', 2);
  assert.equal(await measure(r.id), 0, 'fewer than min_runs finished: not judged yet');
  await run('succeeded', 6);
  await run('running', 3); // not finished: not counted
  assert.equal(await measure(r.id), 25);
  const open = (await call('GET', '/admin/v1/alerts/incidents?open=true')).json();
  assert.ok(open.some((i: { rule_name: string }) => i.rule_name === 'nightly failing'));
});

test('failing CDN purges are counted until they go through', async () => {
  const db = s.ctx.db;
  const r = await rule({ name: 'cdn', kind: 'cdn_purges_failing', threshold: 0 });
  await db.query(`INSERT INTO storage.cdn_purges (urls, tags) VALUES ('{/a}', '{}')`);
  assert.equal(await measure(r.id), 0, 'waiting for its first attempt is not failing');
  await db.query(`UPDATE storage.cdn_purges SET attempts = 2, last_error = 'HTTP 503'`);
  assert.equal(await measure(r.id), 1);
  await db.query(`DELETE FROM storage.cdn_purges`);
  assert.equal(await measure(r.id), 0);
});

test('a silence keeps channels quiet; if the rule still fires when it ends, they are told then', async () => {
  const ch = await call('POST', '/admin/v1/alerts/channels', { name: 'ops', kind: 'webhook', target: `${sinkUrl}/a` });
  assert.equal(ch.statusCode, 200, ch.body);
  const db = s.ctx.db;
  await db.query(`DELETE FROM storage.cdn_purges`);
  const r = await rule({
    name: 'cdn paging',
    kind: 'cdn_purges_failing',
    threshold: 0,
    severity: 'critical',
    channels: [ch.json().id],
  });

  // Validation.
  for (const [body, re] of [
    [{ duration_minutes: 30 }, /reason/],
    [{ reason: 'x' }, /ends_at|duration_minutes/],
    [{ reason: 'x', duration_minutes: 60 * 24 * 31 }, /30 days/],
    [{ reason: 'x', duration_minutes: 10, severity: 'loud' }, /severity/],
    [{ reason: 'x', duration_minutes: 10, rule_id: '00000000-0000-4000-8000-000000000000' }, /No such alert rule/],
  ] as const) {
    const bad = await call('POST', '/admin/v1/alerts/silences', body);
    assert.ok([400, 404].includes(bad.statusCode), bad.body);
    assert.match(bad.json().message, re);
  }

  // Silence every critical rule for an hour, then make it fire.
  const sil = await call('POST', '/admin/v1/alerts/silences', {
    severity: 'critical',
    duration_minutes: 60,
    reason: 'CDN provider maintenance',
  });
  assert.equal(sil.statusCode, 201, sil.body);
  assert.equal((await call('GET', '/admin/v1/alerts/silences')).json()[0].active, true);
  hits = [];
  await db.query(`INSERT INTO storage.cdn_purges (urls, tags, attempts) VALUES ('{/b}', '{}', 1)`);
  await s.alerts.evaluateAll();
  let inc = (await call('GET', '/admin/v1/alerts/incidents?open=true'))
    .json()
    .find((i: { rule_name: string }) => i.rule_name === 'cdn paging');
  assert.ok(inc, 'the incident is recorded');
  assert.equal(inc.silenced, true);
  assert.equal(hits.length, 0, 'nobody was told');
  await s.alerts.evaluateAll();
  assert.equal(hits.length, 0, 'still quiet while silenced');

  // End the silence: the next check tells the channel it is firing.
  assert.equal((await call('DELETE', `/admin/v1/alerts/silences/${sil.json().id}`)).statusCode, 204);
  assert.equal((await call('GET', '/admin/v1/alerts/silences')).json().length, 0);
  await s.alerts.evaluateAll();
  assert.equal(hits.length, 1, JSON.stringify(hits));
  assert.equal(hits[0].type, 'alert.firing');
  inc = (await call('GET', `/admin/v1/alerts/incidents/${inc.id}`)).json();
  assert.equal(inc.silenced, false);

  // It resolves: told, since it was told it fired.
  await db.query(`DELETE FROM storage.cdn_purges`);
  await s.alerts.evaluateAll();
  assert.equal(hits.length, 2);
  assert.equal(hits[1].type, 'alert.resolved');

  // Silenced from start to end: neither firing nor resolution is sent.
  await call('POST', '/admin/v1/alerts/silences', { rule_id: r.id, duration_minutes: 10, reason: 'quiet' });
  await db.query(`INSERT INTO storage.cdn_purges (urls, tags, attempts) VALUES ('{/c}', '{}', 1)`);
  await s.alerts.evaluateAll();
  await db.query(`DELETE FROM storage.cdn_purges`);
  await s.alerts.evaluateAll();
  assert.equal(hits.length, 2, JSON.stringify(hits));
  const logged = await db.query(
    `SELECT count(*)::int AS n FROM bauta.audit_log WHERE action IN ('alert.silence', 'alert.unsilence')`,
  );
  assert.equal(logged.rows[0].n, 3);
});
