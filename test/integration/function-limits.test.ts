import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createServer as createHttp, type Server as HttpServer } from 'node:http';
import type { Server } from '../../src/server.js';
import { freshServer, newIp } from './helpers.js';

// CPU limits per invocation and per minute, and the explicit outbound policy of each function.
let s: Server;
let key: string;
let upstream: HttpServer;
let up: string;

before(async () => {
  // A local server stands in for a public API (private addresses are allowed on this test server).
  upstream = createHttp((_req, res) => {
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({ upstream: true }));
  });
  await new Promise<void>((r) => upstream.listen(0, '127.0.0.1', () => r()));
  up = `http://127.0.0.1:${(upstream.address() as { port: number }).port}`;
  s = await freshServer('bauta_test_function_limits', {
    FUNCTIONS_DIR: '/tmp/bauta-test-function-limits',
    WEBHOOK_ALLOW_PRIVATE_NETWORKS: 'true',
    FUNCTIONS_DEFAULT_OUTBOUND: 'any',
  });
  await s.app.listen({ port: 0, host: '127.0.0.1' });
  s.ctx.cfg.auth.externalUrl = `http://127.0.0.1:${(s.app.server.address() as { port: number }).port}`;
  key = await s.ctx.jwt.serviceKey;
});

after(async () => {
  await s.close();
  upstream.close();
  delete process.env.FUNCTIONS_DIR;
  delete process.env.WEBHOOK_ALLOW_PRIVATE_NETWORKS;
  delete process.env.FUNCTIONS_DEFAULT_OUTBOUND;
});

const deploy = (name: string, payload: Record<string, unknown>) =>
  s.app.inject({ method: 'PUT', url: `/admin/v1/functions/${name}`, headers: { apikey: key }, payload });
const call = (name: string) =>
  s.app.inject({ method: 'POST', url: `/functions/v1/${name}`, remoteAddress: newIp(), headers: { apikey: key } });
const get = (url: string) => s.app.inject({ url, headers: { apikey: key } });

/** Logs are written when the function's process exits, just after the response ends. */
async function logsFor(name: string, min = 1): Promise<any[]> {
  for (let i = 0; ; i++) {
    const rows = (await get(`/admin/v1/functions/${name}/logs`)).json();
    if (rows.length >= min || i > 50) return rows;
    await new Promise((r) => setTimeout(r, 100));
  }
}

/** Busy for `ms` of wall-clock time: on an idle machine about as much CPU time. */
const busy = (ms: number) =>
  `Deno.serve(() => { const end = Date.now() + ${ms}; let n = 0; while (Date.now() < end) n++; return new Response(String(n)); });`;

test('a run over its CPU time limit is stopped with 546, logged with its CPU time, and raises a Sentinel event', async () => {
  const d = await deploy('spin', { source: busy(8000), cpu_ms: 200, timeout_ms: 20_000 });
  assert.equal(d.statusCode, 200, d.body);
  assert.equal(d.json().cpu_ms, 200);
  assert.equal(d.json().effective_cpu_ms, 200);

  const t0 = Date.now();
  const r = await call('spin');
  const took = Date.now() - t0;
  assert.equal(r.statusCode, 546, r.body);
  assert.equal(r.json().code, 'function_cpu_limit');
  assert.match(r.json().message, /CPU time limit exceeded: used \d+ ms of 200 ms/);
  assert.ok(took < 5000, `stopped by the CPU limit, not the 20 s timeout (took ${took} ms)`);

  const [log] = await logsFor('spin');
  assert.equal(log.status, 546);
  assert.ok(log.cpu_ms >= 200, `cpu_ms ${log.cpu_ms}`);
  assert.match(log.error, /CPU time limit exceeded/);

  await s.ctx.sentinel.flush();
  const ev = await s.ctx.db.query(
    `SELECT detail FROM sentinel.events WHERE kind = 'function_cpu_limit' AND detail->>'function' = 'spin'`,
  );
  assert.equal(ev.rows.length, 1);
  assert.equal(ev.rows[0].detail.limit, 'invocation');
  assert.equal(ev.rows[0].detail.cpu_limit_ms, 200);

  const stats = (await get('/admin/v1/functions/spin/stats?range=1h')).json();
  assert.ok(stats.totals.cpu_ms >= 200);
  assert.equal(stats.totals.cpu_limited, 1);
});

test('ordinary runs record their CPU time; the server default applies without cpu_ms', async () => {
  const d = await deploy('light', { source: `Deno.serve(() => new Response('ok'))` });
  assert.equal(d.statusCode, 200, d.body);
  assert.equal(d.json().cpu_ms, null);
  assert.equal(d.json().effective_cpu_ms, s.ctx.cfg.functions.cpuMs);
  assert.equal((await call('light')).statusCode, 200);
  const [log] = await logsFor('light');
  assert.equal(log.status, 200);
  assert.equal(typeof log.cpu_ms, 'number');
  assert.ok(log.cpu_ms < s.ctx.cfg.functions.cpuMs);
  // Limits outside the allowed range are refused.
  assert.equal((await deploy('light', { source: 'Deno.serve(() => new Response())', cpu_ms: 5 })).statusCode, 400);
  assert.equal(
    (await deploy('light', { source: 'Deno.serve(() => new Response())', cpu_ms_per_minute: -1 })).statusCode,
    400,
  );
});

test('each run records the peak memory of its processes; stats split cold from warm and report memory (M3.5)', async () => {
  // Holds 80 MB of touched memory for 600 ms: long enough for several CPU/memory readings.
  const src = `Deno.serve(async () => {
    const b = new Uint8Array(80 * 1024 * 1024); for (let i = 0; i < b.length; i += 4096) b[i] = 1;
    await new Promise((r) => setTimeout(r, 600));
    return new Response(String(b[4096]));
  });`;
  const d = await deploy('hog', { source: src, memory_mb: 256, timeout_ms: 20_000 });
  assert.equal(d.statusCode, 200, d.body);
  assert.equal((await call('hog')).statusCode, 200);
  const [log] = await logsFor('hog');
  assert.equal(log.status, 200);
  assert.equal(typeof log.memory_kb, 'number', JSON.stringify(log));
  // At least the 80 MB it touched (the runtime itself adds tens of MB).
  assert.ok(log.memory_kb >= 80 * 1024, `memory_kb ${log.memory_kb}`);
  assert.ok(log.memory_kb < 256 * 1024 * 2, `memory_kb ${log.memory_kb}`);
  const light = await logsFor('light');
  assert.ok(light[0].memory_kb > 0 && light[0].memory_kb < log.memory_kb, `light ${light[0].memory_kb}`);

  const st = (await get('/admin/v1/functions/hog/stats')).json();
  assert.equal(st.totals.invocations, 1);
  assert.equal(st.totals.max_memory_kb, log.memory_kb);
  assert.equal(st.totals.avg_memory_kb, log.memory_kb);
  // Without warm instances every run starts its process: cold, and no warm figure.
  assert.equal(log.cold_start, true);
  assert.equal(typeof st.totals.p95_cold_ms, 'number');
  assert.equal(st.totals.p95_warm_ms, null);
  assert.ok(st.series.some((x: { max_memory_kb: number | null }) => x.max_memory_kb === log.memory_kb));
});

test('a function over its per-minute CPU budget is stopped, then refused with 429 until the minute is over', async () => {
  const d = await deploy('budget', { source: busy(3000), cpu_ms: 10_000, cpu_ms_per_minute: 300, timeout_ms: 20_000 });
  assert.equal(d.statusCode, 200, d.body);
  const r = await call('budget');
  assert.equal(r.statusCode, 546, r.body);
  assert.match(r.json().message, /CPU budget exceeded: this function used 300 ms of CPU time this minute/);
  const again = await call('budget');
  assert.equal(again.statusCode, 429, again.body);
  assert.equal(again.json().code, 'function_cpu_quota_exceeded');
  const wait = Number(again.headers['retry-after']);
  assert.ok(wait >= 1 && wait <= 60, `retry-after ${again.headers['retry-after']}`);
  const fn = (await get('/admin/v1/functions/budget')).json();
  assert.ok(fn.cpu_used_this_minute_ms >= 300);
  // Other functions are unaffected.
  assert.equal((await call('light')).statusCode, 200);
});

// ------------------------------------------------------------------ outbound policy

const fetcher = (url: string) =>
  `Deno.serve(async () => {
     try { const r = await fetch('${url}'); return new Response(await r.text(), { status: r.status }); }
     catch (e) { return new Response(String(e), { status: 599 }); }
   });`;

test('egress "none": the function cannot reach any outside host, only this project\'s API', async () => {
  const d = await deploy('sealed', { source: fetcher(`${up}/data`), egress: 'none' });
  assert.equal(d.statusCode, 200, d.body);
  assert.equal(d.json().egress, 'none');
  assert.deepEqual(d.json().allowed_hosts, []);
  const r = await call('sealed');
  assert.equal(r.statusCode, 599, r.body);
  assert.match(r.body, /outbound policy is none/);
  const [log] = await logsFor('sealed');
  assert.match(log.egress[0].error, /outbound policy is none/);

  // Its own project's API is still reachable.
  const self = await deploy('sealed-self', {
    source: fetcher(`${s.ctx.cfg.auth.externalUrl}/rest/v1/`),
    egress: 'none',
  });
  assert.equal(self.statusCode, 200, self.body);
  const rs = await call('sealed-self');
  assert.notEqual(rs.statusCode, 599, rs.body);
});

test('a function cannot reach the management API or MCP, however the path is written, even with the service key', async () => {
  const base = s.ctx.cfg.auth.externalUrl;
  for (const [i, path] of [
    '/admin/v1/members',
    '/%61dmin/v1/tokens',
    '//admin/v1/sql',
    '/ADMIN/v1/keys',
    '/mcp',
  ].entries()) {
    const d = await deploy(`mgmt-${i}`, {
      source: `Deno.serve(async () => {
        try {
          const key = Deno.env.get('BAUTA_SERVICE_ROLE_KEY') ?? '';
          const r = await fetch('${base}${path}', { headers: { apikey: key, authorization: 'Bearer ' + key } });
          return new Response(await r.text(), { status: r.status });
        } catch (e) { return new Response(String(e), { status: 599 }); }
      });`,
      service_key: true,
    });
    assert.equal(d.statusCode, 200, d.body);
    const r = await call(`mgmt-${i}`);
    assert.equal(r.statusCode, 599, `${path}: ${r.body}`);
    assert.match(r.body, /management API/, path);
  }
});

test('egress "allow_list": listed hosts work, every other host is blocked', async () => {
  const ok = await deploy('listed', {
    source: fetcher(`${up}/data`),
    egress: 'allow_list',
    allowed_hosts: ['127.0.0.1'],
  });
  assert.equal(ok.statusCode, 200, ok.body);
  assert.equal(ok.json().egress, 'allow_list');
  const r = await call('listed');
  assert.equal(r.statusCode, 200, r.body);
  assert.deepEqual(r.json(), { upstream: true });

  // The same host under another name (localhost) isn't on the list.
  const other = await deploy('unlisted', {
    source: fetcher(up.replace('127.0.0.1', 'localhost') + '/data'),
    egress: 'allow_list',
    allowed_hosts: ['127.0.0.1', '*.example.com'],
  });
  assert.equal(other.statusCode, 200, other.body);
  const b = await call('unlisted');
  assert.equal(b.statusCode, 599, b.body);
  assert.match(b.body, /host localhost is not in this function's allowed_hosts/);

  // An allow-list needs hosts, and the other policies take none.
  for (const bad of [
    { egress: 'allow_list' },
    { egress: 'allow_list', allowed_hosts: [] },
    { egress: 'none', allowed_hosts: ['api.example.com'] },
    { egress: 'anywhere' },
  ]) {
    const x = await deploy('listed', { source: fetcher(`${up}/data`), ...bad });
    assert.equal(x.statusCode, 400, JSON.stringify(bad));
    assert.equal(x.json().code, 'invalid_egress');
  }
});

test('egress "default" follows FUNCTIONS_DEFAULT_OUTBOUND; versions record the policy and rollback restores it', async () => {
  const d = await deploy('policy', { source: fetcher(`${up}/data`), egress: 'default' });
  assert.equal(d.statusCode, 200, d.body);
  assert.equal(d.json().egress, 'default');
  assert.equal(d.json().allowed_hosts, null);
  assert.equal((await call('policy')).statusCode, 200); // FUNCTIONS_DEFAULT_OUTBOUND=any
  s.ctx.cfg.functions.defaultOutbound = 'none';
  try {
    const r = await call('policy');
    assert.equal(r.statusCode, 599);
    assert.match(r.body, /FUNCTIONS_DEFAULT_OUTBOUND=none/);
  } finally {
    s.ctx.cfg.functions.defaultOutbound = 'any';
  }

  // v2 denies everything, with CPU limits.
  const v2 = await deploy('policy', {
    source: fetcher(`${up}/data`),
    egress: 'none',
    cpu_ms: 500,
    cpu_ms_per_minute: 0,
  });
  assert.equal(v2.json().version, 2);
  assert.equal((await call('policy')).statusCode, 599);
  const versions = (await get('/admin/v1/functions/policy/versions')).json();
  assert.equal(versions[0].settings.egress, 'none');
  assert.deepEqual(versions[0].settings.allowed_hosts, []);
  assert.equal(versions[0].settings.cpu_ms, 500);
  assert.equal(versions[0].settings.cpu_ms_per_minute, 0);
  assert.equal(versions[1].settings.egress, 'default');
  assert.equal(versions[1].settings.cpu_ms, null);

  // Rolling back to v1 restores its policy and limits.
  const rb = await s.app.inject({
    method: 'POST',
    url: '/admin/v1/functions/policy/versions/1/rollback',
    headers: { apikey: key },
  });
  assert.equal(rb.statusCode, 200, rb.body);
  const fn = (await get('/admin/v1/functions/policy')).json();
  assert.equal(fn.egress, 'default');
  assert.equal(fn.cpu_ms, null);
  assert.equal((await call('policy')).statusCode, 200);
});
