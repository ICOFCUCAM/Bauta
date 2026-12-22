import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import pg from 'pg';
import type { Server } from '../../src/server.js';
import { freshServer, newIp } from './helpers.js';

const DB = 'bauta_test_pooler';
let s: Server;
let tx: number;
let session: number;
let service: string;

before(async () => {
  s = await freshServer(DB, { POOLER_DEFAULT_POOL_SIZE: '2', POOLER_QUERY_WAIT_TIMEOUT: '2' });
  service = await s.ctx.jwt.serviceKey;
  const ports = await s.pooler.start({ port: 0, sessionPort: 0, host: '127.0.0.1' });
  tx = ports.transaction!;
  session = ports.session!;
  await s.ctx.db.query(`
    DO $$ BEGIN
      IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'bauta_pool_app') THEN CREATE ROLE bauta_pool_app LOGIN; END IF;
      IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'bauta_pool_scram') THEN CREATE ROLE bauta_pool_scram LOGIN; END IF;
      IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'bauta_pool_md5') THEN CREATE ROLE bauta_pool_md5 LOGIN; END IF;
      IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'bauta_pool_nologin') THEN CREATE ROLE bauta_pool_nologin NOLOGIN; END IF;
    END $$;
    SET password_encryption = 'scram-sha-256';
    ALTER ROLE bauta_pool_app PASSWORD 'app-pass-1';
    ALTER ROLE bauta_pool_scram PASSWORD 'scram-pass-1';
    ALTER ROLE bauta_pool_nologin PASSWORD 'nologin-pass-1';
    SET password_encryption = 'md5';
    ALTER ROLE bauta_pool_md5 PASSWORD 'md5-pass-1';
    RESET password_encryption;
    CREATE TABLE IF NOT EXISTS public.pool_items (id serial PRIMARY KEY, body text);
    GRANT ALL ON public.pool_items, public.pool_items_id_seq TO bauta_pool_app, bauta_pool_scram;
  `);
});

after(async () => {
  await s.close();
  delete process.env.POOLER_DEFAULT_POOL_SIZE;
  delete process.env.POOLER_QUERY_WAIT_TIMEOUT;
});

const opts = (port: number, extra: Partial<pg.ClientConfig> = {}): pg.ClientConfig => ({
  host: '127.0.0.1',
  port,
  database: DB,
  user: 'bauta_pool_app',
  password: 'app-pass-1',
  ...extra,
});

async function connect(port: number, extra: Partial<pg.ClientConfig> = {}) {
  const c = new pg.Client(opts(port, extra));
  c.on('error', () => {});
  await c.connect();
  return c;
}

test('transaction mode shares a few server connections between many clients', async () => {
  const clients = await Promise.all(Array.from({ length: 8 }, () => connect(tx)));
  const pids = new Set<number>();
  await Promise.all(
    clients.flatMap((c) =>
      Array.from({ length: 5 }, async () => {
        const r = await c.query('SELECT pg_backend_pid() AS pid, current_user AS u');
        assert.equal(r.rows[0].u, 'bauta_pool_app');
        pids.add(r.rows[0].pid);
      }),
    ),
  );
  assert.ok(pids.size >= 1 && pids.size <= 2, `server connections used: ${pids.size}`);
  const stats = s.pooler.stats();
  const pool = stats.pools.find((p) => p.user === 'bauta_pool_app' && p.mode === 'transaction')!;
  assert.ok(pool.servers.total <= 2);
  assert.equal(pool.clients.total, 8);
  assert.ok(pool.transactions >= 40);
  await Promise.all(clients.map((c) => c.end()));
});

test('named prepared statements work across server connections', async () => {
  const clients = await Promise.all(Array.from({ length: 4 }, () => connect(tx)));
  await Promise.all(
    clients.map(async (c, i) => {
      for (let n = 0; n < 25; n++) {
        const r = await c.query({ name: 'add', text: 'SELECT $1::int + $2::int AS v', values: [n, i] });
        assert.equal(r.rows[0].v, n + i);
        // The same name for a different query in another client is independent.
        const t = await c.query({ name: `text_${i}`, text: `SELECT $1::text || '-${i}' AS v`, values: [String(n)] });
        assert.equal(t.rows[0].v, `${n}-${i}`);
      }
    }),
  );
  // A statement that fails to prepare reports its error; the client carries on.
  const c = clients[0];
  await assert.rejects(c.query({ name: 'bad', text: 'SELEC 1', values: [] }), /syntax error/);
  assert.equal((await c.query({ name: 'good', text: 'SELECT 41 + 1 AS v', values: [] })).rows[0].v, 42);
  // An error in the middle of a pipeline leaves later statements usable.
  await assert.rejects(c.query({ name: 'div', text: 'SELECT 1 / $1::int AS v', values: [0] }), /division by zero/);
  assert.equal((await c.query({ name: 'div', text: 'SELECT 1 / $1::int AS v', values: [1] })).rows[0].v, 1);
  await Promise.all(clients.map((x) => x.end()));
});

test('a transaction keeps its server connection until it ends', async () => {
  const a = await connect(tx);
  const b = await connect(tx);
  await a.query('BEGIN');
  const pid = (await a.query('SELECT pg_backend_pid() AS pid')).rows[0].pid;
  await a.query(`INSERT INTO public.pool_items (body) VALUES ('in-tx')`);
  assert.equal((await b.query(`SELECT count(*)::int AS n FROM public.pool_items WHERE body = 'in-tx'`)).rows[0].n, 0);
  assert.equal((await a.query('SELECT pg_backend_pid() AS pid')).rows[0].pid, pid);
  await a.query('COMMIT');
  assert.equal((await b.query(`SELECT count(*)::int AS n FROM public.pool_items WHERE body = 'in-tx'`)).rows[0].n, 1);
  // Rolled back work leaves nothing behind, and the connection goes back clean.
  await a.query('BEGIN');
  await assert.rejects(a.query('SELECT * FROM no_such_table'), /does not exist/);
  await a.query('ROLLBACK');
  assert.equal((await a.query('SELECT 1 AS one')).rows[0].one, 1);
  await a.end();
  await b.end();
});

test('when every server connection is busy, clients wait, then time out', async () => {
  const a = await connect(tx);
  const b = await connect(tx);
  const c = await connect(tx);
  await a.query('BEGIN');
  await b.query('BEGIN');
  const started = Date.now();
  const waiting = c.query('SELECT 7 AS v');
  setTimeout(() => void a.query('COMMIT'), 500);
  assert.equal((await waiting).rows[0].v, 7);
  assert.ok(Date.now() - started >= 400);
  await a.query('BEGIN');
  await assert.rejects(c.query('SELECT 8'), /Timed out waiting for a database connection/);
  await a.query('ROLLBACK').catch(() => {});
  await b.query('ROLLBACK').catch(() => {});
  await Promise.all([a.end(), b.end(), c.end().catch(() => {})]);
  const pool = s.pooler.stats().pools.find((p) => p.user === 'bauta_pool_app' && p.mode === 'transaction')!;
  assert.ok(pool.timeouts >= 1);
  assert.ok(pool.waits >= 1);
});

test('each client keeps its own settings on shared server connections', async () => {
  const tokyo = await connect(tx, { application_name: 'tokyo-app', options: undefined } as never);
  await tokyo.query(`SET TimeZone = 'Asia/Tokyo'`);
  const utc = await connect(tx, { application_name: 'utc-app' });
  await utc.query(`SET TimeZone = 'UTC'`);
  for (let i = 0; i < 6; i++) {
    const [t, u] = await Promise.all([
      tokyo.query('SELECT current_setting($1) AS tz, current_setting($2) AS app', ['TimeZone', 'application_name']),
      utc.query('SELECT current_setting($1) AS tz, current_setting($2) AS app', ['TimeZone', 'application_name']),
    ]);
    assert.deepEqual(t.rows[0], { tz: 'Asia/Tokyo', app: 'tokyo-app' });
    assert.deepEqual(u.rows[0], { tz: 'UTC', app: 'utc-app' });
  }
  await tokyo.end();
  await utc.end();
});

test('session mode gives each client one server connection, reset when it leaves', async () => {
  const a = await connect(session);
  const pid = (await a.query('SELECT pg_backend_pid() AS pid')).rows[0].pid;
  await a.query('CREATE TEMP TABLE scratch (x int)');
  await a.query('INSERT INTO scratch VALUES (1)');
  await a.query({ name: 'sess', text: 'SELECT count(*)::int AS n FROM scratch', values: [] });
  assert.equal((await a.query('SELECT pg_backend_pid() AS pid')).rows[0].pid, pid);
  assert.equal(
    (await a.query({ name: 'sess', text: 'SELECT count(*)::int AS n FROM scratch', values: [] })).rows[0].n,
    1,
  );
  await a.end();
  await new Promise((r) => setTimeout(r, 100));
  const b = await connect(session);
  assert.equal((await b.query('SELECT pg_backend_pid() AS pid')).rows[0].pid, pid);
  assert.equal((await b.query(`SELECT to_regclass('pg_temp.scratch') IS NULL AS gone`)).rows[0].gone, true);
  // Prepared statements went with the reset too.
  assert.equal((await b.query({ name: 'sess', text: 'SELECT 5 AS n', values: [] })).rows[0].n, 5);
  await b.end();
});

test('logins: wrong passwords, unknown roles, md5 passwords and NOLOGIN roles get the same answer', async () => {
  for (const [user, password] of [
    ['bauta_pool_app', 'wrong'],
    ['no_such_role_here', 'x'],
    ['bauta_pool_md5', 'md5-pass-1'],
    ['bauta_pool_nologin', 'nologin-pass-1'],
  ]) {
    const c = new pg.Client(opts(tx, { user, password }));
    c.on('error', () => {});
    await assert.rejects(c.connect(), (e: { code?: string; message: string }) => {
      assert.equal(e.code, '28P01');
      assert.equal(e.message, `password authentication failed for user "${user}"`);
      return true;
    });
  }
  assert.ok(s.pooler.stats().auth_failures >= 4);
});

test('the pooler logs in to a database that requires SCRAM with the client key', async () => {
  const c = await connect(tx, { user: 'bauta_pool_scram', password: 'scram-pass-1' });
  assert.equal((await c.query('SELECT current_user AS u')).rows[0].u, 'bauta_pool_scram');
  await c.end();
  const d = await connect(session, { user: 'bauta_pool_scram', password: 'scram-pass-1' });
  assert.equal((await d.query('SELECT 1 AS one')).rows[0].one, 1);
  await d.end();
});

test('cancel requests reach the query running for the client', async () => {
  const c = await connect(tx);
  const running = c.query('SELECT pg_sleep(10)');
  await new Promise((r) => setTimeout(r, 300));
  const k = c as unknown as { processID: number; secretKey: number };
  await new Promise<void>((resolve) => {
    const sock = net.connect(tx, '127.0.0.1', () => {
      const b = Buffer.alloc(16);
      b.writeInt32BE(16, 0);
      b.writeInt32BE(80877102, 4);
      b.writeInt32BE(k.processID, 8);
      b.writeInt32BE(k.secretKey, 12);
      sock.end(b);
    });
    sock.on('close', () => resolve());
  });
  const started = Date.now();
  await assert.rejects(running, /canceling statement/);
  assert.ok(Date.now() - started < 5000);
  assert.equal((await c.query('SELECT 2 AS two')).rows[0].two, 2);
  await c.end();
});

test('network restrictions apply to the pooler too', async () => {
  const before = s.ctx.cfg.networkAllowlist.slice();
  s.ctx.cfg.networkAllowlist.splice(0, before.length, '10.0.0.0/8');
  try {
    const c = new pg.Client(opts(tx));
    c.on('error', () => {});
    await assert.rejects(c.connect(), /not allowed to reach this project/);
  } finally {
    s.ctx.cfg.networkAllowlist.splice(0, s.ctx.cfg.networkAllowlist.length, ...before);
  }
});

test('Studio sees the pools, and the Connect page offers both pooler modes', async () => {
  const c = await connect(tx);
  await c.query('SELECT 1');
  const r = await s.app.inject({
    url: '/admin/v1/database/pooler',
    headers: { authorization: `Bearer ${service}` },
    remoteAddress: newIp(),
  });
  assert.equal(r.statusCode, 200, r.body);
  const body = r.json();
  assert.equal(body.enabled, true);
  assert.deepEqual(body.ports, { transaction: tx, session });
  const pool = body.pools.find(
    (p: { user: string; mode: string }) => p.user === 'bauta_pool_app' && p.mode === 'transaction',
  );
  assert.ok(pool.clients.total >= 1);
  const rc = await s.app.inject({
    method: 'POST',
    url: `/admin/v1/database/pooler/pools/${pool.id}/reconnect`,
    headers: { authorization: `Bearer ${service}` },
    remoteAddress: newIp(),
  });
  assert.equal(rc.statusCode, 200, rc.body);
  assert.equal((await c.query('SELECT 3 AS three')).rows[0].three, 3);
  await c.end();
  const conn = await s.app.inject({
    url: '/admin/v1/connect',
    headers: { authorization: `Bearer ${service}` },
    remoteAddress: newIp(),
  });
  const methods = conn.json().database.methods.map((m: { id: string; url: string }) => [m.id, new URL(m.url).port]);
  assert.deepEqual(methods.slice(1), [
    ['transaction', String(tx)],
    ['session', String(session)],
  ]);
  assert.equal(conn.json().database.pooler.builtin, true);
  // Without POOLER_TLS_CERT the pooler refuses TLS: its URLs must not ask for it (libpq would refuse).
  for (const m of conn.json().database.methods.slice(1)) assert.doesNotMatch(m.url, /sslmode=require/, m.id);
});

test('TLS: clients can encrypt, and POOLER_REQUIRE_TLS refuses those that do not', async (t) => {
  const { execFileSync } = await import('node:child_process');
  const { mkdtempSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const path = await import('node:path');
  const { Pooler } = await import('../../src/pooler/index.js');
  const dir = mkdtempSync(path.join(tmpdir(), 'bauta-pooler-tls-'));
  try {
    execFileSync(
      'openssl',
      [
        'req',
        '-x509',
        '-newkey',
        'rsa:2048',
        '-nodes',
        '-days',
        '1',
        '-subj',
        '/CN=localhost',
        '-keyout',
        path.join(dir, 'key.pem'),
        '-out',
        path.join(dir, 'cert.pem'),
      ],
      { stdio: 'ignore' },
    );
  } catch {
    t.skip('openssl is not available');
    return;
  }
  const cfg = {
    ...s.ctx.cfg,
    pooler: {
      ...s.ctx.cfg.pooler,
      tlsCert: path.join(dir, 'cert.pem'),
      tlsKey: path.join(dir, 'key.pem'),
      requireTls: true,
    },
  };
  const p = new Pooler(cfg, s.ctx.db);
  const { transaction } = await p.start({ port: 0, sessionPort: null, host: '127.0.0.1' });
  try {
    const c = await connect(transaction!, { ssl: { rejectUnauthorized: false } });
    assert.equal((await c.query('SELECT 9 AS v')).rows[0].v, 9);
    await c.end();
    const plain = new pg.Client(opts(transaction!));
    plain.on('error', () => {});
    await assert.rejects(plain.connect(), /requires TLS/);
    assert.equal(p.stats().tls, true);
  } finally {
    await p.stop();
  }
});

test('Banned IPs: 20 failed logins ban the address, Studio lists it, and an unban lets it back in', async () => {
  for (let i = 0; i < 20; i++) {
    const c = new pg.Client(opts(tx, { password: 'wrong' }));
    c.on('error', () => {});
    await c.connect().catch(() => {});
  }
  const list = await s.app.inject({
    method: 'GET',
    url: '/admin/v1/database/pooler/bans',
    headers: { apikey: service },
  });
  const ban = list.json().bans.find((b: { ip: string }) => b.ip === '127.0.0.1');
  assert.ok(ban?.banned_until, list.body);
  assert.ok(ban.failures >= 20);
  // Banned: even the right password is refused.
  const c = new pg.Client(opts(tx));
  c.on('error', () => {});
  await assert.rejects(c.connect(), /Too many failed logins/);

  const un = await s.app.inject({
    method: 'DELETE',
    url: '/admin/v1/database/pooler/bans/127.0.0.1',
    headers: { apikey: service },
  });
  assert.equal(un.statusCode, 200, un.body);
  const again = await connect(tx);
  assert.equal((await again.query('SELECT 1 AS one')).rows[0].one, 1);
  await again.end();
  const gone = await s.app.inject({
    method: 'DELETE',
    url: '/admin/v1/database/pooler/bans/127.0.0.1',
    headers: { apikey: service },
  });
  assert.equal(gone.statusCode, 404);

  // The pooler's connection lifecycle and refusals are in the logs, readable with SQL (pooler_logs).
  await new Promise((r) => setTimeout(r, 100));
  await s.ctx.telemetry!.flush();
  const r = await s.app.inject({
    method: 'POST',
    url: '/admin/v1/logs/sql',
    headers: { apikey: service },
    payload: { sql: `select event, count(*)::int as n from pooler_logs group by 1`, range: '1h' },
  });
  assert.equal(r.statusCode, 200, r.body);
  const events = Object.fromEntries((r.json().rows as { event: string; n: number }[]).map((x) => [x.event, x.n]));
  for (const e of ['pooler.client_connected', 'pooler.client_disconnected', 'pooler.auth_failed', 'pooler.refused'])
    assert.ok(events[e] > 0, `${e}: ${JSON.stringify(events)}`);
});

test('metrics: pooler clients and transactions, and database connections by role and application', async () => {
  // The project sample runs once per 50 seconds across servers: clear earlier ones.
  await s.ctx.db.query(`DELETE FROM bauta.metric_points WHERE node = 'project'`);
  await s.sampler.sample(); // the first sample sets the baseline for per-minute rates
  const c = await connect(tx, { application_name: 'metrics-app' });
  try {
    for (let i = 0; i < 3; i++) await c.query('SELECT 1');
    await s.ctx.db.query(`DELETE FROM bauta.metric_points WHERE node = 'project'`);
    const points = await s.sampler.sample();
    const get = (n: string) => points.filter((p) => p.name === n);
    assert.ok(get('pooler_clients')[0].value >= 1, 'a pooler client');
    assert.ok(get('pooler_server_connections')[0].value >= 1);
    assert.ok(get('pooler_transactions_per_min')[0].value > 0);
    const byClient = get('db_connections_by_client');
    assert.ok(byClient.length > 0, 'connections by role and application');
    assert.ok(
      byClient.some((p) => p.labels.role === 'bauta_pool_app'),
      JSON.stringify(byClient.map((p) => p.labels)),
    );
    const dash = (
      await s.app.inject({
        method: 'GET',
        url: '/admin/v1/observability/database?range=1h',
        headers: { apikey: service },
      })
    ).json();
    assert.ok(dash.series.db_connections_by_client.length > 0);
    assert.ok(dash.series.pooler_clients.length > 0);
  } finally {
    await c.end();
  }
});
