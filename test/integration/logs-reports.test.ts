import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile, appendFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Server } from '../../src/server.js';
import { bindRange, LOG_TEMPLATES } from '../../src/observability/log-sql.js';
import { classify, parseChunk, PgLogCollector } from '../../src/observability/pglogs.js';
import { freshServer } from './helpers.js';

/**
 * Logs and reports (gap batch 5): PostgreSQL's server log read into the explorer, SQL over logs
 * as a restricted role with templates and saved queries, top values, longer time presets,
 * custom reports, realtime authorization timing and the new alert kinds.
 */

let s: Server;
let service: string;
let dir: string;

before(async () => {
  dir = await mkdtemp(join(tmpdir(), 'bauta-pglogs-'));
  s = await freshServer('bauta_test_logs_reports', {
    POSTGRES_LOG_SOURCE: 'off',
    ADVISOR_INTERVAL_MINUTES: '0',
  });
  service = await s.ctx.jwt.serviceKey;
  await s.ctx.db.query(`
    INSERT INTO bauta.logs (at, service, level, event, method, path, status, duration_ms, bytes_out, ip, message)
    SELECT now() - (i || ' seconds')::interval, 'api', CASE WHEN i % 10 = 0 THEN 'error' ELSE 'info' END, 'http',
           'GET', CASE WHEN i % 3 = 0 THEN '/rest/v1/posts' ELSE '/rest/v1/users' END,
           CASE WHEN i % 10 = 0 THEN 500 ELSE 200 END, i, 1000, '203.0.113.' || (i % 4), 'request'
      FROM generate_series(1, 60) i;
  `);
});

after(async () => {
  await s?.close();
  await rm(dir, { recursive: true, force: true });
});

const call = async (method: string, url: string, payload?: unknown) => {
  const r = await s.app.inject({
    method: method as 'GET',
    url,
    payload: payload as object,
    headers: { authorization: `Bearer ${service}` },
  });
  return { status: r.statusCode, body: r.body ? r.json() : null };
};

test('postgres log parsing: jsonlog, csvlog and stderr, with events and partial records left for later', () => {
  assert.equal(classify('LOG', 'duration: 1532.4 ms  statement: select 1').event, 'postgres.slow_query');
  assert.equal(classify('LOG', 'duration: 1532.4 ms  statement: select 1').duration_ms, 1532.4);
  assert.equal(classify('FATAL', 'password authentication failed for user "x"').event, 'postgres.error');
  assert.equal(classify('LOG', 'connection authorized: user=app database=app').event, 'postgres.connection');
  assert.equal(classify('LOG', 'checkpoint complete: wrote 3 buffers').event, 'postgres.checkpoint');
  assert.equal(classify('LOG', 'automatic vacuum of table "app.public.t"').event, 'postgres.autovacuum');

  const json = Buffer.from(
    `${JSON.stringify({ timestamp: '2026-12-17 10:00:00.123 UTC', user: 'app', dbname: 'app', pid: 42, remote_host: '10.0.0.5', error_severity: 'ERROR', state_code: '23505', message: 'duplicate key value violates unique constraint "u"', statement: 'insert into t values (1)' })}\n{"timestamp":"2026-12-17 10:00`,
  );
  const j = parseChunk('postgresql.json', json);
  assert.equal(j.records.length, 1);
  assert.equal(j.records[0].level, 'error');
  assert.equal(j.records[0].event, 'postgres.error');
  assert.equal(j.records[0].ip, '10.0.0.5');
  assert.equal(j.records[0].data.sqlstate, '23505');
  assert.equal(j.records[0].at.toISOString(), '2026-12-17T10:00:00.123Z');
  assert.ok(j.used < json.length, 'the incomplete second line is left');

  const csv = Buffer.from(
    `2026-12-17 10:00:01.000 UTC,"app","app",43,"10.0.0.6:5000",abc.1,1,"SELECT",2026-12-17 09:00:00 UTC,3/1,0,LOG,00000,"duration: 2001.0 ms  statement: select pg_sleep(2)
-- a comment on a second line",,,,,,,,"psql","client backend",,0\n2026-12-17 10:00:02`,
  );
  const c = parseChunk('postgresql.csv', csv);
  assert.equal(c.records.length, 1);
  assert.equal(c.records[0].event, 'postgres.slow_query');
  assert.equal(c.records[0].duration_ms, 2001);
  assert.match(c.records[0].message, /second line/);
  assert.equal(c.records[0].ip, '10.0.0.6');

  const stderr = Buffer.from(
    '2026-12-17 10:00:03.000 UTC [44] app@app ERROR:  relation "nope" does not exist at character 15\n' +
      '2026-12-17 10:00:03.000 UTC [44] app@app STATEMENT:  select * from nope\n' +
      '2026-12-17 10:00:04.000 UTC [12] LOG:  checkpoint starting: time\n',
  );
  const e = parseChunk('postgresql.log', stderr);
  assert.equal(e.records.length, 2);
  assert.equal(e.records[0].role, 'app');
  assert.equal(e.records[0].data.statement, 'select * from nope');
  assert.equal(e.records[1].event, 'postgres.checkpoint');
});

test('the collector reads new lines once, remembers where it stopped, and tells where logs come from', async () => {
  const file = join(dir, 'postgresql-2026-12-17.log');
  await writeFile(
    file,
    '2026-12-17 10:00:00.000 UTC [50] app@app FATAL:  password authentication failed for user "app"\n',
  );
  const collector = new PgLogCollector(s.ctx.db, { source: 'dir', dir });
  assert.equal(await collector.tick(), 1);
  assert.equal(await collector.tick(), 0, 'nothing new: nothing stored twice');
  await appendFile(file, '2026-12-17 10:00:05.000 UTC [51] LOG:  duration: 1200.000 ms  statement: select 1\n');
  assert.equal(await collector.tick(), 1);
  const rows = (
    await s.ctx.db.query(`SELECT event, level, duration_ms FROM bauta.logs WHERE service = 'postgres' ORDER BY at`)
  ).rows;
  assert.deepEqual(
    rows.map((r) => r.event),
    ['postgres.error', 'postgres.slow_query'],
  );
  const explorer = await call('GET', '/admin/v1/logs?service=postgres&since=2026-01-01');
  assert.equal(explorer.body.length, 2);
  const src = await call('GET', '/admin/v1/logs/sources');
  assert.equal(src.status, 200);
  assert.ok(src.body.views.includes('postgres_logs'));
  // The server's own collector is off in this test.
  assert.equal(src.body.postgres.mode, 'off');
});

test('SQL over logs: as the log reader, :since and :until bound, one SELECT only', async () => {
  const b = bindRange('select :since, :until, :since, x::text', new Date(0), new Date(1));
  assert.equal(b.text, 'select $1::timestamptz, $2::timestamptz, $1::timestamptz, x::text');
  assert.equal(b.values.length, 2);

  const r = await call('POST', '/admin/v1/logs/sql', {
    sql: 'select path, count(*)::int as n from api_logs where at between :since and :until group by 1 order by 2 desc',
    range: '1h',
  });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.restricted, true);
  assert.deepEqual(
    r.body.rows.map((x: { path: string; n: number }) => [x.path, x.n]),
    [
      ['/rest/v1/users', 40],
      ['/rest/v1/posts', 20],
    ],
  );
  // The reader sees the log views and nothing else of BautaBase's.
  const secret = await call('POST', '/admin/v1/logs/sql', { sql: 'select * from bauta.functions' });
  assert.equal(secret.status, 400);
  assert.match(secret.body.message, /permission denied/);
  const users = await call('POST', '/admin/v1/logs/sql', { sql: 'select * from auth.users' });
  assert.equal(users.status, 400);
  // Writes and several statements are refused.
  assert.equal((await call('POST', '/admin/v1/logs/sql', { sql: 'delete from logs' })).status, 400);
  assert.equal((await call('POST', '/admin/v1/logs/sql', { sql: 'select 1; select 2' })).status, 400);
  // Every template runs.
  for (const t of LOG_TEMPLATES) {
    const res = await call('POST', '/admin/v1/logs/sql', { sql: t.sql, range: '24h' });
    assert.equal(res.status, 200, `${t.id}: ${JSON.stringify(res.body)}`);
  }
  const tpl = await call('GET', '/admin/v1/logs/templates');
  assert.ok(tpl.body.templates.length >= 16);
});

test('templates: REST requests counts only /rest/v1 Data API traffic; 5xx responses only server errors', async () => {
  // Traffic the two templates must leave out: another API path, another service, a 4xx.
  await s.ctx.db.query(`
    INSERT INTO bauta.logs (at, service, level, event, method, path, status, duration_ms, message) VALUES
      (now() - interval '5 seconds', 'api', 'info', 'http', 'POST', '/graphql/v1', 200, 3, 'gql'),
      (now() - interval '5 seconds', 'storage', 'error', 'http', 'GET', '/storage/v1/object/a/b', 503, 9, 'down'),
      (now() - interval '5 seconds', 'auth', 'warn', 'http', 'POST', '/auth/v1/token', 401, 2, 'bad')`);
  try {
    const run = async (id: string) => {
      const t = LOG_TEMPLATES.find((x) => x.id === id);
      assert.ok(t, id);
      const r = await call('POST', '/admin/v1/logs/sql', { sql: t.sql, range: '1h' });
      assert.equal(r.status, 200, JSON.stringify(r.body));
      return r.body.rows as Record<string, unknown>[];
    };
    const rest = await run('rest-requests');
    assert.deepEqual(
      rest.map((x) => [x.method, x.resource, Number(x.requests), Number(x.errors)]),
      [
        ['GET', 'users', 40, 4],
        ['GET', 'posts', 20, 2],
      ],
    );
    const errors = await run('server-errors');
    assert.deepEqual(
      errors.map((x) => [x.service, x.status, x.path, Number(x.requests)]),
      [
        ['api', 500, '/rest/v1/users', 4],
        ['api', 500, '/rest/v1/posts', 2],
        ['storage', 503, '/storage/v1/object/a/b', 1],
      ],
    );
  } finally {
    await s.ctx.db.query(`DELETE FROM bauta.logs WHERE message IN ('gql', 'down', 'bad')`);
  }
});

test('saved log queries and top values', async () => {
  const saved = await call('POST', '/admin/v1/logs/queries', {
    name: 'Errors',
    sql: "select * from logs where level = 'error'",
  });
  assert.equal(saved.status, 201);
  assert.equal((await call('POST', '/admin/v1/logs/queries', { name: 'Errors', sql: 'select 1' })).status, 409);
  const list = await call('GET', '/admin/v1/logs/queries');
  assert.equal(list.body.length, 1);
  assert.equal(
    (await call('PUT', `/admin/v1/logs/queries/${saved.body.id}`, { name: 'All errors', sql: 'select 1' })).status,
    200,
  );
  assert.equal((await call('DELETE', `/admin/v1/logs/queries/${saved.body.id}`)).status, 204);

  const top = await call('GET', '/admin/v1/logs/top?by=path&range=1h&service=api');
  assert.equal(top.status, 200);
  assert.equal(top.body.rows[0].value, '/rest/v1/users');
  assert.equal(top.body.rows[0].count, 40);
  const ips = await call('GET', '/admin/v1/logs/top?by=ip&range=1h');
  assert.equal(ips.body.rows.length, 4);
  assert.equal((await call('GET', '/admin/v1/logs/top?by=password')).status, 400);
  // Slowest first, at least 50 ms.
  const slow = await call('GET', '/admin/v1/logs?service=api&min_duration_ms=50&sort=duration&since=2026-01-01');
  assert.equal(slow.body[0].duration_ms, 60);
  assert.ok(slow.body.every((x: { duration_ms: number }) => x.duration_ms >= 50));
  // New presets.
  for (const range of ['10m', '30m', '3h', '14d', '28d'])
    assert.equal((await call('GET', `/admin/v1/logs/histogram?range=${range}`)).status, 200, range);
});

test('custom reports: blocks validated, data per block, a broken block does not break the report', async () => {
  assert.equal(
    (await call('POST', '/admin/v1/reports', { name: 'x', blocks: [{ title: 't', kind: 'nope' }] })).status,
    400,
  );
  await s.ctx.db.query(
    `INSERT INTO bauta.request_stats (minute, service, route, method, status_class, count, bytes_out, duration_sum, buckets)
     VALUES (date_trunc('minute', now()) - interval '2 minutes', 'api', '/rest/v1/posts', 'GET', 2, 90, 9000, 900, '{0}'),
            (date_trunc('minute', now()) - interval '2 minutes', 'api', '/rest/v1/posts', 'GET', 5, 10, 0, 100, '{0}')`,
  );
  const created = await call('POST', '/admin/v1/reports', {
    name: 'API health',
    blocks: [
      { title: 'Requests', kind: 'requests', measure: 'requests', service: 'api' },
      { title: 'Error rate', kind: 'requests', measure: 'error_rate' },
      {
        title: 'Errors by path',
        kind: 'sql',
        sql: "select path, count(*) from logs where level = 'error' and at > :since group by 1",
      },
      { title: 'Broken', kind: 'sql', sql: 'select * from nowhere' },
    ],
  });
  assert.equal(created.status, 201, JSON.stringify(created.body));
  const data = await call('GET', `/admin/v1/reports/${created.body.id}/data?range=1h`);
  assert.equal(data.status, 200);
  const [req, rate, errs, broken] = data.body.blocks;
  assert.equal(
    req.points.reduce((a: number, p: { value: number }) => a + p.value, 0),
    100,
  );
  assert.equal(rate.points.find((p: { value: number }) => p.value > 0).value, 10);
  assert.equal(errs.points.length, 2);
  assert.match(broken.error, /does not exist/);
  const edited = await call('PUT', `/admin/v1/reports/${created.body.id}`, { blocks: [] });
  assert.equal(edited.status, 200);
  assert.equal((await call('GET', '/admin/v1/reports')).body[0].blocks, 0);
  assert.equal((await call('DELETE', `/admin/v1/reports/${created.body.id}`)).status, 204);
});

test('alert kinds: database usable, cron failures, realtime authorization; health checks the database', async () => {
  const kinds = await call('GET', '/admin/v1/alerts/kinds');
  const names = JSON.stringify(kinds.body);
  for (const k of ['realtime_authz_p95', 'realtime_connections_percent', 'database_unavailable', 'cron_failures'])
    assert.ok(names.includes(k), k);
  const rule = await call('POST', '/admin/v1/alerts/rules', {
    name: 'DB usable',
    kind: 'database_unavailable',
    threshold: 0,
    window_min: 5,
    severity: 'critical',
  });
  assert.equal(rule.status, 200, JSON.stringify(rule.body));
  const ev = await call('POST', '/admin/v1/alerts/evaluate');
  assert.equal(ev.status, 200);
  assert.ok(!ev.body.opened?.includes(rule.body.id));
  const health = await call('GET', '/admin/v1/health');
  const db = health.body.checks.find((c: { id: string }) => c.id === 'database');
  assert.equal(db.status, 'ok');
  assert.equal(db.link, '#/observability/~logs?service=postgres');
});
