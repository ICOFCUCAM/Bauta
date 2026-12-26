import { test, before, after, describe } from 'node:test';
import assert from 'node:assert/strict';
import { loadConfig } from '../../src/config.js';
import { createServer, type Server } from '../../src/server.js';
import { freshServer } from './helpers.js';

/**
 * Several servers of one project (design 03): shared counters, instant blocks, rules and
 * revocations. Runs against PostgreSQL, and against Redis when TEST_REDIS_URL is set.
 */
const SETTINGS = {
  SENTINEL_SYNC_MS: '150',
  SENTINEL_RATE_LIMIT_PER_MIN: '40',
  SENTINEL_BRUTE_FORCE_THRESHOLD: '4',
};
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const SYNC = 450; // three sync intervals

async function until(what: string, fn: () => Promise<boolean>, ms = 3000) {
  const end = Date.now() + ms;
  while (!(await fn())) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await sleep(25);
  }
}

function suite(store: 'postgres' | 'redis', redisUrl?: string) {
  describe(`two servers sharing Sentinel through ${store}`, () => {
    let a: Server;
    let b: Server;
    let service: string;
    const db = `bauta_test_coord_${store}`;
    let ipSeq = 1;
    const newIp = () => `198.51.100.${ipSeq++}`;

    before(async () => {
      if (redisUrl) {
        // Counters outlive the test database in Redis: start clean.
        const { createClient } = await import('redis');
        const r = createClient({ url: redisUrl });
        await r.connect();
        const keys = await r.keys(`bauta:${db}:*`);
        if (keys.length) await r.del(keys);
        await r.close();
      }
      a = await freshServer(db, { ...SETTINGS, SENTINEL_STORE: store, ...(redisUrl && { REDIS_URL: redisUrl }) });
      // A second server on the same database, as behind a load balancer.
      b = await createServer(loadConfig(), { logger: false });
      service = await a.ctx.jwt.serviceKey;
    });

    after(async () => {
      await b?.close();
      await a?.close();
      for (const k of [...Object.keys(SETTINGS), 'SENTINEL_STORE', 'REDIS_URL']) delete process.env[k];
    });

    const get = (s: Server, ip: string, url = '/health/live') =>
      s.app.inject({ method: 'GET', url, remoteAddress: ip });

    test('a rate limit counts requests on every server', async () => {
      // Counts are kept per minute: a test that ran across a minute boundary would see B start afresh.
      const left = 60_000 - (Date.now() % 60_000);
      if (left < 10_000) await sleep(left + 100);
      const ip = newIp();
      for (let i = 0; i < 25; i++) assert.equal((await get(a, ip)).statusCode, 200);
      await sleep(SYNC);
      // Server B's first request from this IP; within a sync it knows the shared total.
      assert.equal((await get(b, ip)).statusCode, 200);
      await sleep(SYNC);
      let first429 = 0;
      for (let i = 2; i <= 25; i++) {
        if ((await get(b, ip)).statusCode === 429) {
          first429 = i;
          break;
        }
      }
      assert.ok(first429 > 0 && first429 <= 16, `server B refused request ${first429} (limit 40 in total)`);
      const r = await get(b, newIp());
      assert.equal(r.headers['ratelimit-limit'], '40');
    });

    test('password guesses count across servers: the account locks after 4 in total', async () => {
      const ip = newIp();
      const anon = await a.ctx.jwt.anonKey;
      const tryOn = (s: Server) =>
        s.app.inject({
          method: 'POST',
          url: '/auth/v1/token?grant_type=password',
          payload: { email: 'victim@example.com', password: 'wrong-password-1' },
          headers: { apikey: anon },
          remoteAddress: ip,
        });
      assert.equal((await tryOn(a)).statusCode, 400);
      assert.equal((await tryOn(a)).statusCode, 400);
      await sleep(SYNC);
      assert.equal((await tryOn(b)).statusCode, 400);
      assert.equal((await tryOn(b)).statusCode, 400);
      await sleep(SYNC);
      const locked = await tryOn(a);
      assert.equal(locked.statusCode, 429, locked.body);
      assert.equal(JSON.parse(locked.body).error, 'too_many_attempts');
    });

    test('a block on one server applies on the others at once', async () => {
      const ip = newIp();
      assert.equal((await get(b, ip)).statusCode, 200);
      const started = Date.now();
      await a.ctx.sentinel.block(ip, 'test block', 60);
      await until('server B to see the block', async () => (await get(b, ip)).statusCode === 403, 2000);
      assert.ok(Date.now() - started < 2000, 'well before the 30-second sync');
      await a.ctx.sentinel.unblock(ip);
      await until('server B to see the unblock', async () => (await get(b, ip)).statusCode === 200, 2000);
    });

    test('a custom rule added on one server is enforced by the others', async () => {
      const add = await a.app.inject({
        method: 'POST',
        url: '/sentinel/v1/rules',
        headers: { apikey: service },
        payload: {
          id: `custom-coord-${store}`,
          category: 'custom',
          severity: 5,
          targets: ['path'],
          pattern: 'forbidden-probe-path',
          description: 'test rule',
        },
        remoteAddress: newIp(),
      });
      assert.ok(add.statusCode < 300, add.body);
      await until(
        'server B to load the rule',
        async () => (await get(b, newIp(), '/rest/v1/forbidden-probe-path')).statusCode === 403,
      );
    });

    test('a revoked access token stops on every server at once', async () => {
      const t = await a.app.inject({
        method: 'POST',
        url: '/admin/v1/tokens',
        headers: { apikey: service },
        payload: { name: 'coord', scopes: ['project:read'] },
        remoteAddress: newIp(),
      });
      const { id, token } = JSON.parse(t.body);
      const use = () => b.app.inject({ url: '/admin/v1/me', headers: { apikey: token }, remoteAddress: newIp() });
      assert.equal((await use()).statusCode, 200, 'cached on server B');
      await a.app.inject({ method: 'DELETE', url: `/admin/v1/tokens/${id}`, headers: { apikey: service } });
      await until('server B to forget the token', async () => (await use()).statusCode === 401, 2000);
    });

    test('the threat report lists both servers and the shared store', async () => {
      await a.ctx.auditor.coordination!.coordinator.heartbeat();
      await b.ctx.auditor.coordination!.coordinator.heartbeat();
      const r = await a.app.inject({
        url: '/sentinel/v1/report',
        headers: { apikey: service },
        remoteAddress: newIp(),
      });
      const c = JSON.parse(r.body).coordination;
      assert.equal(c.store, store);
      assert.equal(c.servers.length, 2);
      assert.equal(c.servers.filter((n: { current: boolean }) => n.current).length, 1);
      assert.equal(c.listener_connected, true);
      assert.equal(c.sync_error, null);
      const metrics = await a.app.inject({ url: '/metrics', headers: { apikey: service }, remoteAddress: newIp() });
      assert.match(metrics.body, /bauta_sentinel_servers 2/);
    });
  });
}

suite('postgres');
if (process.env.TEST_REDIS_URL) suite('redis', process.env.TEST_REDIS_URL);

test('per-server counters with several servers running are flagged', async () => {
  const s = await freshServer('bauta_test_coord_memory', { SENTINEL_STORE: 'memory' });
  let closed = false;
  try {
    const co = s.ctx.auditor.coordination!;
    await s.ctx.db.query(
      `INSERT INTO sentinel.nodes (id, hostname, version, store) VALUES ('other-server', 'other', 'x', 'memory')`,
    );
    await co.coordinator.heartbeat();
    assert.equal(co.coordinator.servers, 2);
    const finding = (await s.ctx.auditor.audit()).find((f) => f.id === 'sentinel-counters-not-shared');
    assert.equal(finding?.level, 'critical');
    // The deployment gate fails, not warns: the shared store is required with several servers.
    const service = await s.ctx.jwt.serviceKey;
    const gates = (await s.app.inject({ url: '/admin/v1/gates', headers: { apikey: service } })).json();
    const g = gates.gates.find((x: { id: string }) => x.id === 'sentinel');
    assert.equal(g.status, 'fail', g.evidence.join(' '));
    assert.match(g.fix, /SENTINEL_STORE/);
    // SENTINEL_REQUIRE_SHARED_STORE=true: another server with per-server counters refuses to start.
    process.env.SENTINEL_REQUIRE_SHARED_STORE = 'true';
    await assert.rejects(createServer(loadConfig(), { logger: false }), /SENTINEL_REQUIRE_SHARED_STORE/);
    // Alone (the other server gone), it starts.
    await s.ctx.db.query(`DELETE FROM sentinel.nodes WHERE id = 'other-server'`);
    closed = true;
    await s.close();
    const alone = await createServer(loadConfig(), { logger: false });
    await alone.close();
  } finally {
    if (!closed) await s.close();
    delete process.env.SENTINEL_STORE;
    delete process.env.SENTINEL_REQUIRE_SHARED_STORE;
  }
});

test('an unreachable REDIS_URL stops the server from starting, with a clear error', async () => {
  process.env.SENTINEL_STORE = 'redis';
  process.env.REDIS_URL = 'redis://127.0.0.1:1';
  try {
    await assert.rejects(createServer(loadConfig(), { logger: false }), /REDIS_URL|ECONNREFUSED/);
  } finally {
    delete process.env.SENTINEL_STORE;
    delete process.env.REDIS_URL;
  }
});

test('a schema change reaches every server: at once through BautaBase, within the check interval otherwise', async () => {
  const a = await freshServer('bauta_test_coord_schema', { SCHEMA_CHECK_INTERVAL: '1' });
  const b = await createServer(loadConfig(), { logger: false });
  try {
    const service = await a.ctx.jwt.serviceKey;
    const headers = { apikey: service, authorization: `Bearer ${service}` };
    await a.ctx.db.query(`CREATE TABLE public.notes (id int PRIMARY KEY); INSERT INTO public.notes VALUES (1)`);
    await until('both servers know the table', async () => {
      const r = await Promise.all([a, b].map((s) => s.app.inject({ method: 'GET', url: '/rest/v1/notes', headers })));
      return r.every((x) => x.statusCode === 200);
    });
    const column = async (s: Server, name: string) =>
      (await s.app.inject({ method: 'GET', url: `/rest/v1/notes?select=id,${name}`, headers })).statusCode === 200;

    // Through server a's SQL editor: b hears about it at once, with its own checks stopped.
    b.ctx.schema.stopWatching();
    const sql = await a.app.inject({
      method: 'POST',
      url: '/admin/v1/sql',
      headers,
      payload: { query: `ALTER TABLE public.notes ADD COLUMN title text` },
    });
    assert.equal(sql.statusCode, 200, sql.body);
    await until('server b sees the column from the message', () => column(b, 'title'), 2000);

    // Outside BautaBase (psql, a migration tool): each server's check finds it.
    b.ctx.schema.watch(1000, () => {});
    a.ctx.schema.onChange = undefined; // no message this time
    await a.ctx.db.query(`ALTER TABLE public.notes ADD COLUMN body text`);
    await until('server a sees the column', () => column(a, 'body'), 4000);
    await until('server b sees the column', () => column(b, 'body'), 4000);
  } finally {
    await b.close();
    await a.close();
    delete process.env.SCHEMA_CHECK_INTERVAL;
  }
});
