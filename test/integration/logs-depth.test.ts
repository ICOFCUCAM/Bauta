import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Server } from '../../src/server.js';
import { classify, commandOf, parseChunk, PgLogCollector } from '../../src/observability/pglogs.js';
import { countryOf } from '../../src/observability/telemetry.js';
import { cacheOf } from '../../src/storage/logs.js';
import { freshServer, newIp } from './helpers.js';

/**
 * Logs depth (batch 9 theme 7): the SQL command of each logged statement (Commits, Commits by
 * user), the client's country from a CDN header (Requests by geography), storage cache status
 * (Storage top cache misses), and errors per user.
 */
let s: Server;
let service: string;
let dir: string;

before(async () => {
  dir = await mkdtemp(join(tmpdir(), 'bauta-logs-depth-'));
  s = await freshServer('bauta_test_logs_depth', {
    POSTGRES_LOG_SOURCE: 'off',
    ADVISOR_INTERVAL_MINUTES: '0',
    LOG_COUNTRY_HEADER: 'cf-ipcountry',
  });
  service = await s.ctx.jwt.serviceKey;
});

after(async () => {
  await s?.close();
  await rm(dir, { recursive: true, force: true });
});

const sql = async (text: string) => {
  const r = await s.app.inject({
    method: 'POST',
    url: '/admin/v1/logs/sql',
    payload: { sql: text, range: '24h' },
    headers: { apikey: service },
  });
  assert.equal(r.statusCode, 200, r.body);
  return r.json().rows as Record<string, unknown>[];
};
const template = async (id: string) => {
  const r = await s.app.inject({ method: 'GET', url: '/admin/v1/logs/templates', headers: { apikey: service } });
  const t = r.json().templates.find((x: { id: string }) => x.id === id);
  assert.ok(t, `template ${id}`);
  return sql(t.sql);
};

test('statement lines carry their SQL command; replication lines are classified', () => {
  assert.equal(commandOf('statement: COMMIT'), 'COMMIT');
  assert.equal(commandOf('statement: commit work'), 'COMMIT');
  assert.equal(commandOf('statement: END'), 'COMMIT');
  assert.equal(commandOf('statement: start transaction isolation level serializable'), 'BEGIN');
  assert.equal(commandOf('execute <unnamed>: INSERT INTO t VALUES ($1)'), 'INSERT');
  assert.equal(commandOf('statement: /* app */ create table x (id int)'), 'CREATE TABLE');
  assert.equal(commandOf('duration: 12.5 ms  statement: update t set a = 1'), 'UPDATE');
  assert.equal(commandOf('connection authorized: user=app'), null);
  assert.equal(commandOf('', 'SELECT'), 'SELECT');
  assert.equal(commandOf('', 'idle in transaction'), null);
  assert.equal(classify('LOG', 'statement: COMMIT').event, 'postgres.statement');
  assert.equal(classify('LOG', 'starting logical decoding for slot "bauta_pipe_x"').event, 'postgres.replication');
  assert.equal(
    classify('LOG', 'standby "eu-1" is now a synchronous standby with priority 1').event,
    'postgres.replication',
  );
  assert.equal(classify('ERROR', 'replication slot "x" does not exist').event, 'postgres.error');

  // csvlog: the command tag column is used for errors.
  const csv = Buffer.from(
    `2026-12-17 10:00:01.000 UTC,"app","app",43,"10.0.0.6:5000",abc.1,1,"INSERT",2026-12-17 09:00:00 UTC,3/1,0,ERROR,23505,"duplicate key value violates unique constraint ""u""",,,,,,"insert into t values (1)",,"psql","client backend",,0\n`,
  );
  const c = parseChunk('postgresql.csv', csv);
  assert.equal(c.records[0].data.command, 'INSERT');
});

test('Commits and Commits by user from statement logging', async () => {
  await writeFile(
    join(dir, 'postgresql-2026-12-18.log'),
    [
      'app@app LOG:  statement: BEGIN',
      'app@app LOG:  statement: insert into t values (1)',
      'app@app LOG:  statement: COMMIT',
      'app@app LOG:  statement: commit',
      'report@app LOG:  statement: END',
      'report@app LOG:  statement: select 1',
    ]
      .map(
        (l, i) =>
          `${new Date(Date.now() - 60_000 + i * 1000).toISOString().replace('T', ' ').replace('Z', ' UTC')} [6${i}] ${l}`,
      )
      .join('\n') + '\n',
  );
  const collector = new PgLogCollector(s.ctx.db, { source: 'dir', dir });
  assert.equal(await collector.tick(), 6);
  const commits = await template('commits');
  assert.equal(commits.length, 3);
  const byUser = await template('commits-by-user');
  assert.deepEqual(
    byUser.map((r) => [r.role, Number(r.commits)]),
    [
      ['app', 2],
      ['report', 1],
    ],
  );
  const byCommand = await template('statements-by-command');
  assert.deepEqual(Object.fromEntries(byCommand.map((r) => [r.command, Number(r.statements)])), {
    COMMIT: 3,
    BEGIN: 1,
    INSERT: 1,
    SELECT: 1,
  });
});

test('the client country from the CDN header, and Requests by geography', async () => {
  assert.deepEqual(countryOf({ headers: { 'cf-ipcountry': 'de' } }, 'cf-ipcountry'), { country: 'DE' });
  assert.deepEqual(countryOf({ headers: { 'cf-ipcountry': 'XX' } }, 'cf-ipcountry'), { country: 'XX' });
  assert.deepEqual(countryOf({ headers: { 'cf-ipcountry': 'Germany' } }, 'cf-ipcountry'), {});
  assert.deepEqual(countryOf({ headers: { 'cf-ipcountry': 'DE' } }, ''), {}, 'off unless a header is set');

  for (const [country, n] of [
    ['NG', 3],
    ['DE', 2],
  ] as const)
    for (let i = 0; i < n; i++)
      await s.app.inject({
        method: 'GET',
        url: '/rest/v1/',
        headers: { apikey: service, 'cf-ipcountry': country },
        remoteAddress: newIp(),
      });
  await s.ctx.telemetry!.flush();
  const rows = await template('requests-by-geography');
  const counts = Object.fromEntries(rows.map((r) => [r.country, Number(r.requests)]));
  assert.equal(counts.NG, 3);
  assert.equal(counts.DE, 2);

  // The setting changes at once.
  const patch = await s.app.inject({
    method: 'PATCH',
    url: '/admin/v1/settings',
    payload: { values: { LOG_COUNTRY_HEADER: 'Not a header!' } },
    headers: { apikey: service },
  });
  assert.equal(patch.statusCode, 422, patch.body);
  const set = (v: string | null) =>
    s.app.inject({
      method: 'PATCH',
      url: '/admin/v1/settings',
      payload: { values: { LOG_COUNTRY_HEADER: v } },
      headers: { apikey: service },
    });
  assert.equal((await set('X-Vercel-IP-Country')).statusCode, 200);
  assert.equal(s.ctx.cfg.observability.logCountryHeader, 'x-vercel-ip-country');
  // Cleared: back to the environment's value.
  assert.equal((await set(null)).statusCode, 200);
  assert.equal(s.ctx.cfg.observability.logCountryHeader, 'cf-ipcountry');
});

test('Error count by user', async () => {
  const user = '5f8f0f52-6f4d-4d6c-9a39-1f2e3d4c5b6a';
  await s.ctx.db.query(
    `INSERT INTO bauta.logs (service, level, event, method, path, status, user_id)
     SELECT 'api', 'warn', 'http', 'GET', '/rest/v1/secret', 403, $1 FROM generate_series(1, 4)`,
    [user],
  );
  const rows = await template('error-count-by-user');
  const mine = rows.find((r) => r.user_id === user);
  assert.equal(Number(mine?.errors), 4);
});

test('storage reads record their cache status: Storage top cache misses', async () => {
  assert.equal(cacheOf('render', 200, 'hit'), 'hit');
  assert.equal(cacheOf('download', 304), 'revalidated');
  assert.equal(cacheOf('download', 200), 'miss');
  assert.equal(cacheOf('s3:GetObject', 206), 'miss');
  assert.equal(cacheOf('upload', 200), null);
  assert.equal(cacheOf('download', 404), null);

  const h = { apikey: service, authorization: `Bearer ${service}` };
  assert.equal(
    (
      await s.app.inject({
        method: 'POST',
        url: '/storage/v1/bucket',
        headers: h,
        payload: { id: 'site', public: true },
      })
    ).statusCode,
    200,
  );
  const up = await s.app.inject({
    method: 'POST',
    url: '/storage/v1/object/site/hero.txt',
    headers: { ...h, 'content-type': 'text/plain' },
    payload: 'hello',
  });
  assert.equal(up.statusCode, 200, up.body);
  let etag = '';
  for (let i = 0; i < 3; i++) {
    const r = await s.app.inject({ method: 'GET', url: '/storage/v1/object/public/site/hero.txt' });
    assert.equal(r.statusCode, 200);
    etag = String(r.headers.etag);
  }
  const again = await s.app.inject({
    method: 'GET',
    url: '/storage/v1/object/public/site/hero.txt',
    headers: { 'if-none-match': etag },
  });
  assert.equal(again.statusCode, 304);
  await s.storageLog.flush();
  const rows = await template('storage-cache-misses');
  const hero = rows.find((r) => r.name === 'hero.txt');
  assert.equal(Number(hero?.misses), 3);
  const revalidated = await sql(
    `select count(*)::int as n from storage_access where name = 'hero.txt' and cache = 'revalidated'`,
  );
  assert.equal(revalidated[0].n, 1);
});
