import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import type { Server } from '../../src/server.js';
import { freshServer, newIp } from './helpers.js';

/** Security operations (design 12): rule stages, simulator, false positives, incidents, exports, history. */

let s: Server;
let service: string;

before(async () => {
  s = await freshServer('stopalava_test_sentinel_ops');
  service = await s.ctx.jwt.serviceKey;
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

const probe = (ip: string, url = '/wp-login.php') => s.app.inject({ method: 'GET', url, remoteAddress: ip });

test('rule stages: observe logs without blocking, enforce blocks, rollback restores the previous stage', async () => {
  const ip = newIp();
  assert.equal((await probe(ip)).statusCode, 403, 'probe-paths is enforced by default');

  const set = await admin('PUT', '/sentinel/v1/rules/probe-paths/mode', { mode: 'observe' });
  assert.equal(set.statusCode, 200, set.body);
  assert.deepEqual(set.json(), { rule_id: 'probe-paths', mode: 'observe', previous_mode: 'enforce' });
  const ip2 = newIp();
  assert.equal((await probe(ip2)).statusCode, 404, 'observed, not blocked');
  await s.ctx.sentinel.flush();
  const ev = (await admin('GET', `/sentinel/v1/events?ip=${ip2}`)).json();
  assert.equal(ev[0].kind, 'waf_observe');
  assert.equal(ev[0].rule_id, 'probe-paths');

  const rules = (await admin('GET', '/sentinel/v1/rules')).json().rules;
  const r = rules.find((x: { id: string }) => x.id === 'probe-paths');
  assert.equal(r.mode, 'observe');
  assert.equal(r.previous_mode, 'enforce');
  const tested = (await admin('POST', '/sentinel/v1/test', { path: '/wp-login.php' })).json();
  assert.equal(tested.matches[0].mode, 'observe');
  assert.equal(tested.score, 0, 'observed rules do not count toward the score');

  const back = await admin('POST', '/sentinel/v1/rules/probe-paths/rollback');
  assert.equal(back.json().mode, 'enforce');
  assert.equal((await probe(newIp())).statusCode, 403);

  await admin('PUT', '/sentinel/v1/rules/probe-paths/mode', { mode: 'off' });
  assert.equal((await probe(newIp())).statusCode, 404, 'a rule switched off is not evaluated');
  const cov = (await admin('GET', '/sentinel/v1/coverage')).json();
  assert.deepEqual(
    cov.missed.map((m: { expected_rule: string }) => m.expected_rule),
    ['probe-paths'],
  );
  const findings = (await admin('GET', '/sentinel/v1/audit')).json().findings;
  assert.ok(findings.some((f: { id: string }) => f.id === 'coverage-gap'));
  await admin('PUT', '/sentinel/v1/rules/probe-paths/mode', { mode: 'enforce' });
  assert.equal((await admin('GET', '/sentinel/v1/coverage')).json().detection_rate, 100);

  assert.equal((await admin('PUT', '/sentinel/v1/rules/nope/mode', { mode: 'off' })).statusCode, 404);
  assert.equal((await admin('PUT', '/sentinel/v1/rules/probe-paths/mode', { mode: 'loud' })).statusCode, 400);
});

test('simulator: a proposed rule is run over recorded requests before it is enforced', async () => {
  for (const q of ['legacy=1', 'legacy=2', 'page=3']) {
    await s.app.inject({ method: 'GET', url: `/rest/v1/missing_table?${q}`, remoteAddress: newIp() });
  }
  await s.telemetry.flush();
  const sim = await admin('POST', '/sentinel/v1/rules/simulate', {
    rule: {
      id: 'no-legacy',
      category: 'custom',
      severity: 5,
      targets: ['query', 'body'],
      pattern: '\\blegacy\\b',
      description: 'block the legacy flag',
    },
    hours: 1,
  });
  assert.equal(sim.statusCode, 200, sim.body);
  const r = sim.json();
  assert.equal(r.matched, 2);
  assert.equal(r.distinct_ips, 2);
  assert.ok(r.requests_checked >= 3);
  assert.equal(r.would_block_alone, true);
  assert.deepEqual(r.not_replayable, ['body']);
  assert.match(r.samples[0].path, /legacy=/);
  const bad = await admin('POST', '/sentinel/v1/rules/simulate', { rule: { id: 'x', pattern: '(a+)+' } });
  assert.equal(bad.statusCode, 400);
});

test('false positives: mark an event, add a narrow exception, lift the block; exceptions must be narrow', async () => {
  const ip = newIp();
  // A legitimate API whose query happens to contain a command-injection-looking value.
  const blocked = await s.app.inject({
    method: 'GET',
    url: '/rest/v1/docs?snippet=' + encodeURIComponent('cat /etc/passwd; ls'),
    remoteAddress: ip,
  });
  assert.equal(blocked.statusCode, 403);
  await s.ctx.sentinel.flush();
  const ev = (await admin('GET', `/sentinel/v1/events?ip=${ip}&kind=waf_block`)).json()[0];
  assert.ok(ev, 'the block was recorded');

  const tooBroad = await admin('POST', '/sentinel/v1/exceptions', { rule_id: ev.rule_id, note: 'x' });
  assert.equal(tooBroad.json().code, 'exception_too_broad');
  const noNote = await admin('POST', `/sentinel/v1/events/${ev.id}/false-positive`, {});
  assert.equal(noNote.statusCode, 400);

  const fp = await admin('POST', `/sentinel/v1/events/${ev.id}/false-positive`, {
    note: 'Documentation snippets contain shell examples',
    exception: 'path',
    expires_in_days: 30,
  });
  assert.equal(fp.statusCode, 200, fp.body);
  assert.equal(fp.json().exception.path_prefix, '/rest/v1/docs');
  assert.equal(fp.json().exception.rule_id, ev.rule_id);

  // The same request now passes for that path only; the rule still protects other paths.
  const again = await s.app.inject({
    method: 'GET',
    url: '/rest/v1/docs?snippet=' + encodeURIComponent('cat /etc/passwd'),
    remoteAddress: newIp(),
  });
  assert.notEqual(again.statusCode, 403);
  const elsewhere = await s.app.inject({
    method: 'GET',
    url: '/rest/v1/other?snippet=' + encodeURIComponent('cat /etc/passwd; ls'),
    remoteAddress: newIp(),
  });
  assert.equal(elsewhere.statusCode, 403);

  const rules = (await admin('GET', '/sentinel/v1/rules')).json().rules;
  const r = rules.find((x: { id: string }) => x.id === ev.rule_id);
  assert.equal(r.false_positives, 1);
  assert.equal(r.exceptions, 1);

  const list = (await admin('GET', '/sentinel/v1/exceptions')).json();
  assert.equal((await admin('DELETE', `/sentinel/v1/exceptions/${list[0].id}`)).statusCode, 204);
  const removed = await s.app.inject({
    method: 'GET',
    url: '/rest/v1/docs?snippet=' + encodeURIComponent('cat /etc/passwd; ls'),
    remoteAddress: newIp(),
  });
  assert.equal(removed.statusCode, 403, 'protection is back once the exception is removed');
});

test('incidents: open from an IP, notes, containment, status changes, export', async () => {
  const ip = newIp();
  await probe(ip);
  await probe(ip, '/.env');
  const created = await admin('POST', '/sentinel/v1/incidents', {
    title: 'Scanner probing admin paths',
    severity: 4,
    ip,
  });
  assert.equal(created.statusCode, 200, created.body);
  const id = created.json().id;
  assert.equal(
    (await admin('POST', `/sentinel/v1/incidents/${id}/notes`, { body: 'Looks automated' })).statusCode,
    200,
  );
  const act = await admin('POST', `/sentinel/v1/incidents/${id}/actions`, { action: 'block_ip', ip, seconds: 3600 });
  assert.equal(act.statusCode, 200, act.body);
  assert.equal((await probe(ip, '/rest/v1/anything')).statusCode, 403, 'blocked from the incident');
  await admin('PATCH', `/sentinel/v1/incidents/${id}`, { status: 'contained' });
  const res = await admin('PATCH', `/sentinel/v1/incidents/${id}`, { status: 'resolved', summary: 'Blocked' });
  assert.ok(res.json().resolved_at);

  const inc = (await admin('GET', `/sentinel/v1/incidents/${id}`)).json();
  assert.ok(inc.events.length >= 2, 'the IP’s events are copied into the incident');
  assert.ok(inc.events.every((e: { ip: string }) => e.ip === ip));
  assert.deepEqual(
    inc.notes.map((n: { kind: string; body: string }) => [n.kind, n.body]),
    [
      ['status', 'Opened with severity 4'],
      ['note', 'Looks automated'],
      ['action', `Blocked ${ip} for 3600 seconds`],
      ['status', 'Status open → contained'],
      ['status', 'Status contained → resolved'],
    ],
  );
  assert.equal((await admin('GET', '/sentinel/v1/incidents?status=resolved')).json().length, 1);
  const exp = await admin('GET', `/sentinel/v1/incidents/${id}/export`);
  assert.match(String(exp.headers['content-disposition']), /incident-\d+\.json/);
  assert.equal(exp.json().incident.id, id);
  await s.ctx.sentinel.unblock(ip);
});

test('event export as JSON lines and CSV, with spreadsheet formulas neutralised', async () => {
  const ip = newIp();
  await s.app.inject({ method: 'GET', url: '/wp-login.php?x==HYPERLINK("http://evil")', remoteAddress: ip });
  const jsonl = await admin('GET', `/sentinel/v1/events/export?ip=${ip}`);
  assert.equal(jsonl.statusCode, 200);
  assert.match(String(jsonl.headers['content-type']), /ndjson/);
  const lines = jsonl.body
    .trim()
    .split('\n')
    .map((l) => JSON.parse(l));
  assert.ok(lines.length >= 1 && lines.every((l) => l.ip === ip));

  const csv = await admin('GET', `/sentinel/v1/events/export?format=csv&ip=${ip}`);
  assert.match(String(csv.headers['content-type']), /text\/csv/);
  const [head] = csv.body.split('\n');
  assert.equal(head, 'id,at,ip,kind,rule_id,category,severity,method,path,false_positive,detail');
  const audit = await s.ctx.db.query(
    `SELECT count(*)::int AS n FROM stopalava.audit_log WHERE action = 'sentinel.events.export'`,
  );
  assert.equal(audit.rows[0].n, 2, 'exports are audited');
});

test('posture history: each recorded run keeps the score; changes between runs are listed', async () => {
  const first = (await admin('POST', '/sentinel/v1/audit/run')).json();
  assert.equal(typeof first.score, 'number');
  await admin('PUT', '/sentinel/v1/rules/scanner-ua/mode', { mode: 'off' });
  const second = (await admin('POST', '/sentinel/v1/audit/run')).json();
  assert.ok(second.score < first.score);
  const hist = (await admin('GET', '/sentinel/v1/audit/history')).json();
  assert.ok(hist.runs.length >= 2);
  assert.deepEqual(
    hist.changes.new.map((f: { id: string }) => f.id),
    ['coverage-gap'],
  );
  assert.equal(hist.changes.score_change, second.score - first.score);
  await admin('PUT', '/sentinel/v1/rules/scanner-ua/mode', { mode: 'enforce' });
});

test('rule feed health: not configured here, reported as such', async () => {
  const feed = (await admin('GET', '/sentinel/v1/feed')).json();
  assert.equal(feed.status, 'not_configured');
});

test('database TLS: status is reported, and DATABASE_REQUIRE_TLS refuses an unencrypted connection', async () => {
  const t = (await admin('GET', '/admin/v1/database/tls')).json();
  assert.equal(t.connection.local, true);
  assert.equal(t.connection.encrypted, false, 'the test database is local and unencrypted');
  assert.equal(typeof t.server.ssl, 'boolean');
  assert.ok(t.clients.some((c: { application: string }) => c.application === 'stopalava'));
  const findings = (await admin('GET', '/sentinel/v1/audit')).json().findings;
  assert.ok(!findings.some((f: { id: string }) => f.id === 'database-no-tls'), 'a local connection is not flagged');

  await assert.rejects(
    freshServer('stopalava_test_sentinel_ops_tls', { DATABASE_REQUIRE_TLS: 'true' }),
    /DATABASE_REQUIRE_TLS is on but the database connection is not encrypted/,
  );
  delete process.env.DATABASE_REQUIRE_TLS;
});
