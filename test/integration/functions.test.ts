import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createServer as createHttp, type Server as HttpServer } from 'node:http';
import type { Server } from '../../src/server.js';
import { freshServer, newIp } from './helpers.js';
import { createClient } from '../../packages/client/src/index.js';

let s: Server;
let base: string;
let service: string;
let anon: string;

before(async () => {
  s = await freshServer('bauta_test_functions', { FUNCTIONS_DIR: '/tmp/bauta-test-functions' });
  await s.app.listen({ port: 0, host: '127.0.0.1' });
  base = `http://127.0.0.1:${(s.app.server.address() as { port: number }).port}`;
  process.env.API_EXTERNAL_URL = base;
  s.ctx.cfg.auth.externalUrl = base; // so functions can call this API via BAUTA_URL
  service = await s.ctx.jwt.serviceKey;
  anon = await s.ctx.jwt.anonKey;
  await s.ctx.db
    .query(`CREATE TABLE public.notes (id serial PRIMARY KEY, body text); GRANT SELECT ON public.notes TO anon;
                        INSERT INTO public.notes (body) VALUES ('from the database');`);
  await s.ctx.schema.load();
});

after(async () => {
  await s.close();
  delete process.env.FUNCTIONS_DIR;
  delete process.env.API_EXTERNAL_URL;
});

async function deploy(name: string, source: string, opts: Record<string, unknown> = {}) {
  const r = await fetch(`${base}/admin/v1/functions/${name}`, {
    method: 'PUT',
    headers: { apikey: service, 'content-type': 'application/json' },
    body: JSON.stringify({ source, ...opts }),
  });
  return { status: r.status, json: await r.json() };
}
const call = (name: string, init: RequestInit & { path?: string } = {}) =>
  fetch(`${base}/functions/v1/${name}${init.path ?? ''}`, { ...init, headers: { apikey: anon, ...init.headers } });

/** Logs are written when the function's process exits, just after the response ends. */
async function logsFor(name: string, min = 1): Promise<any[]> {
  for (let i = 0; ; i++) {
    const rows = await (
      await fetch(`${base}/admin/v1/functions/${name}/logs`, { headers: { apikey: service } })
    ).json();
    if (rows.length >= min || i > 50) return rows;
    await new Promise((r) => setTimeout(r, 100));
  }
}
const admin = (method: string, path: string, body?: unknown) =>
  fetch(`${base}${path}`, {
    method,
    headers: { apikey: service, ...(body !== undefined && { 'content-type': 'application/json' }) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });

test('deploy and invoke a Supabase-style function: method, query, body, headers, logs', async () => {
  const d = await deploy(
    'hello',
    `Deno.serve(async (req) => {
       const url = new URL(req.url);
       const body = req.method === 'POST' ? await req.json() : null;
       console.log('hello called', { path: url.pathname });
       return Response.json({ method: req.method, path: url.pathname, q: url.searchParams.get('q'), body }, { headers: { 'x-custom': 'yes' } });
     });`,
  );
  assert.equal(d.status, 200, JSON.stringify(d.json));
  assert.equal(d.json.version, 1);

  const r = await call('hello', {
    method: 'POST',
    path: '/sub/path?q=42',
    body: JSON.stringify({ a: 1 }),
    headers: { 'content-type': 'application/json' },
  });
  assert.equal(r.status, 200);
  assert.equal(r.headers.get('x-custom'), 'yes');
  assert.deepEqual(await r.json(), { method: 'POST', path: '/functions/v1/hello/sub/path', q: '42', body: { a: 1 } });

  const logs = await logsFor('hello');
  assert.equal(logs[0].status, 200);
  assert.match(logs[0].logs[0].msg, /hello called/);
});

test('Sentinel inspects text bodies sent to functions, not binary ones', async () => {
  // An attack in a JSON body is refused before it reaches the function, as on every other route.
  const attack = await call('hello', {
    method: 'POST',
    body: JSON.stringify({ q: '1 UNION SELECT password FROM auth.users --', note: '<script>alert(1)</script>' }),
    headers: { 'content-type': 'application/json' },
  });
  assert.equal(attack.status, 403);
  assert.equal((await attack.json()).error, 'waf_blocked');
  // Binary payloads aren't text, so they aren't scanned (and a byte pattern can't be a false positive).
  const bin = await call('hello', {
    method: 'POST',
    body: Buffer.from('1 UNION SELECT password FROM auth.users --'),
    headers: { 'content-type': 'application/octet-stream' },
  });
  assert.notEqual(bin.status, 403);
});

test('the client invokes functions with the user token', async () => {
  await deploy(
    'whoami',
    `Deno.serve(async (req) => {
       const token = (req.headers.get('authorization') ?? '').replace('Bearer ', '');
       const claims = token ? JSON.parse(atob(token.split('.')[1].replace(/-/g, '+').replace(/_/g, '/'))) : {};
       return Response.json({ role: claims.role, body: await req.json() });
     });`,
  );
  const c = createClient(base, anon);
  await c.auth.signUp({ email: 'fn.user@example.com', password: 'functions passphrase' });
  const r = await c.functions.invoke<{ role: string; body: unknown }>('whoami', { body: { x: 1 } });
  assert.equal(r.error, null);
  assert.deepEqual(r.data, { role: 'authenticated', body: { x: 1 } });
  const missing = await c.functions.invoke('does-not-exist');
  assert.equal(missing.error?.status, 404);
});

test('verify_jwt: a key is required unless the function opts out', async () => {
  assert.equal((await fetch(`${base}/functions/v1/hello`)).status, 401);
  await deploy('public-hook', `export default { fetch: () => new Response('ok') }`, { verify_jwt: false });
  const r = await fetch(`${base}/functions/v1/public-hook`);
  assert.equal(await r.text(), 'ok');
});

test('the sandbox blocks escape attempts', async () => {
  const d = await deploy(
    'escape',
    `Deno.serve(async () => {
       const out = {};
       const t = async (name, fn) => { try { await fn(); out[name] = 'ALLOWED'; } catch (e) { out[name] = 'blocked'; } };
       await t('read file', () => Deno.readTextFile('/etc/passwd'));
       await t('read own source dir', async () => { for await (const _ of Deno.readDir('.')) break; });
       await t('write file', () => Deno.writeTextFile('/tmp/pwned', 'x'));
       await t('env HOME', () => { if (Deno.env.get('HOME') === undefined) throw new Error(); });
       await t('env DATABASE_URL', () => { if (Deno.env.get('DATABASE_URL') === undefined) throw new Error(); });
       await t('service key without opt-in', () => { if (!Deno.env.get('BAUTA_SERVICE_ROLE_KEY')) throw new Error(); });
       await t('tcp to postgres', () => Deno.connect({ hostname: '127.0.0.1', port: 5432 }));
       await t('run shell', () => new Deno.Command('sh', { args: ['-c', 'id'] }).output());
       await t('ffi', () => Deno.dlopen('libc.so.6', {}));
       await t('listen', () => Deno.listen({ port: 0 }));
       await t('fetch cloud metadata', () => fetch('http://169.254.169.254/latest/meta-data/'));
       await t('fetch loopback postgres', () => fetch('http://127.0.0.1:5432/'));
       await t('fetch localhost', () => fetch('http://localhost:8080/'));
       await t('fetch decimal-ip loopback', () => fetch('http://2130706433/'));
       // A computed URL can't be pre-fetched at deploy time, so it must fail at runtime.
       await t('remote import at runtime', () => import(['https://deno.land/std@0.223.0/fmt', 'colors.ts'].join('/')));
       // Try to forge a result: the nonce is unknown, so this is ignored.
       console.log = () => {};
       Deno.stdout.writeSync(new TextEncoder().encode('\\n@@bauta-result-0000@@{"status":200,"headers":[],"body":"cHduZWQ="}\\n'));
       return Response.json(out);
     });`,
  );
  assert.equal(d.status, 200, JSON.stringify(d.json));
  const r = await call('escape');
  assert.equal(r.status, 200);
  const out = await r.json();
  for (const [attempt, result] of Object.entries(out)) assert.equal(result, 'blocked', `${attempt} must be blocked`);
  assert.equal(Object.keys(out).length, 15);

  // Blocked egress is recorded by the gateway and reported to Sentinel.
  const logs = await logsFor('escape');
  assert.ok(logs[0].egress.some((e: { url: string; error?: string }) => e.url.includes('169.254.169.254') && e.error));
  await s.ctx.sentinel.flush();
  const events = await s.ctx.db.query(
    `SELECT count(*)::int AS n FROM sentinel.events WHERE kind = 'function_egress_blocked'`,
  );
  assert.ok(events.rows[0].n >= 3);
});

test('outbound request bodies count against the egress budget and are refused past it', async () => {
  const d = await deploy(
    'bigpost',
    `Deno.serve(async () => {
       const body = new Uint8Array(25 * 1024 * 1024); // past the 20 MB per-invocation budget
       try {
         const r = await fetch(Deno.env.get('BAUTA_URL') + '/rest/v1/', { method: 'POST', body });
         return Response.json({ status: r.status });
       } catch (e) {
         return Response.json({ error: String(e) });
       }
     });`,
  );
  assert.equal(d.status, 200, JSON.stringify(d.json));
  const r = await call('bigpost');
  assert.equal(r.status, 200);
  const out = await r.json();
  assert.ok(out.error || out.status === 599, JSON.stringify(out));
  const logs = await logsFor('bigpost');
  assert.ok(
    logs[0].egress.some((e: { error?: string }) => e.error === 'request size limit exceeded'),
    JSON.stringify(logs[0].egress),
  );
});

test('functions can call this BautaBase API with the injected URL and anon key', async () => {
  await deploy(
    'notes',
    `Deno.serve(async () => {
       const r = await fetch(Deno.env.get('BAUTA_URL') + '/rest/v1/notes?select=body', { headers: { apikey: Deno.env.get('BAUTA_ANON_KEY') } });
       return new Response(await r.text(), { status: r.status, headers: { 'content-type': 'application/json' } });
     });`,
  );
  const r = await call('notes');
  assert.deepEqual(await r.json(), [{ body: 'from the database' }]);
});

test('the service key is injected only when the function opts in', async () => {
  const src = `Deno.serve(() => new Response(Deno.env.get('BAUTA_SERVICE_ROLE_KEY') ? 'has key' : 'no key'))`;
  await deploy('privileged', src);
  assert.equal(await (await call('privileged')).text(), 'no key');
  await deploy('privileged', src, { service_key: true });
  assert.equal(await (await call('privileged')).text(), 'has key');
  const log = await s.ctx.db.query(
    `SELECT detail FROM bauta.audit_log WHERE action = 'function.update' AND target = 'privileged'`,
  );
  assert.equal(log.rows[0].detail.service_key, true);
});

test('secrets are encrypted at rest, never listed with values, and available as env vars', async () => {
  const put = await fetch(`${base}/admin/v1/function-secrets/API_TOKEN`, {
    method: 'PUT',
    headers: { apikey: service, 'content-type': 'application/json' },
    body: JSON.stringify({ value: 'sk_live_supersecret' }),
  });
  assert.equal(put.status, 200);
  const list = await (await fetch(`${base}/admin/v1/function-secrets`, { headers: { apikey: service } })).json();
  assert.deepEqual(Object.keys(list[0]).sort(), [
    'created_at',
    'description',
    'functions',
    'last_used_at',
    'name',
    'previous_versions',
    'updated_at',
    'version',
  ]);
  const raw = await s.ctx.db.query(`SELECT value_enc FROM bauta.function_secrets`);
  assert.ok(!raw.rows[0].value_enc.includes('supersecret'));
  await deploy('uses-secret', `Deno.serve(() => new Response(Deno.env.get('API_TOKEN')))`);
  assert.equal(await (await call('uses-secret')).text(), 'sk_live_supersecret');
  const reserved = await fetch(`${base}/admin/v1/function-secrets/BAUTA_URL`, {
    method: 'PUT',
    headers: { apikey: service, 'content-type': 'application/json' },
    body: JSON.stringify({ value: 'x' }),
  });
  assert.equal(reserved.status, 400);
});

test('timeouts, memory limits, crashes and exits are contained', async () => {
  await deploy('spin', `Deno.serve(() => { while (true) {} })`, { timeout_ms: 1000 });
  const t0 = Date.now();
  const spin = await call('spin');
  assert.equal(spin.status, 504);
  assert.ok(Date.now() - t0 < 5000);

  await deploy('hog', `Deno.serve(() => { const a = []; while (true) a.push(new Array(1e6).fill(1)); })`, {
    memory_mb: 64,
    timeout_ms: 20000,
  });
  assert.ok([500, 502].includes((await call('hog')).status));

  await deploy('throws', `Deno.serve(() => { throw new Error('boom') })`);
  const thrown = await call('throws');
  assert.equal(thrown.status, 500);
  assert.match((await thrown.json()).message, /boom/);

  await deploy('exits', `Deno.serve(() => Deno.exit(3))`);
  assert.equal((await call('exits')).status, 502);

  // The server is fine afterwards.
  assert.equal((await call('hello')).status, 200);
});

test('deploys fail on syntax errors and on imports from non-allowed hosts', async () => {
  const syntax = await deploy('broken', `Deno.serve(() => new Response('x')`);
  assert.equal(syntax.status, 422);
  const internal = await deploy(
    'internal-import',
    `import 'http://169.254.169.254/evil.ts';\nDeno.serve(() => new Response('x'))`,
  );
  assert.equal(internal.status, 422);
  assert.match(internal.json.message, /import access|169\.254/);
  assert.equal((await call('broken')).status, 404);
});

test('management requires the service key; unknown functions are 404', async () => {
  const r = await fetch(`${base}/admin/v1/functions/x`, {
    method: 'PUT',
    headers: { apikey: anon, 'content-type': 'application/json' },
    body: JSON.stringify({ source: 'x' }),
  });
  assert.equal(r.status, 403);
  assert.equal((await call('nope')).status, 404);
  const del = await fetch(`${base}/admin/v1/functions/public-hook`, { method: 'DELETE', headers: { apikey: service } });
  assert.equal(del.status, 204);
  assert.equal((await fetch(`${base}/functions/v1/public-hook`)).status, 404);
});

test('egress to public hosts works through the gateway and honours allowed_hosts', async () => {
  // A second server that may reach private addresses, to stand in for a public API.
  let upstream: HttpServer | undefined;
  let s2: Server | undefined;
  try {
    upstream = createHttp((req, res) => {
      if (req.url === '/redirect') {
        res.writeHead(302, { location: '/data' });
        return res.end();
      }
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ upstream: true, auth: req.headers.authorization ?? null }));
    });
    await new Promise<void>((r) => upstream!.listen(0, '127.0.0.1', () => r()));
    const up = `http://127.0.0.1:${(upstream.address() as { port: number }).port}`;
    s2 = await freshServer('bauta_test_functions_egress', {
      FUNCTIONS_DIR: '/tmp/bauta-test-functions-2',
      WEBHOOK_ALLOW_PRIVATE_NETWORKS: 'true',
    });
    const key = await s2.ctx.jwt.serviceKey;
    const src = `Deno.serve(async () => {
      const r = await fetch('${up}/redirect', { headers: { authorization: 'Bearer abc' } });
      return new Response(await r.text(), { status: r.status });
    })`;
    const dep = await s2.app.inject({
      method: 'PUT',
      url: '/admin/v1/functions/egress',
      headers: { apikey: key },
      payload: { source: src },
    });
    assert.equal(dep.statusCode, 200, dep.body);
    await s2.app.listen({ port: 0, host: '127.0.0.1' });
    const r = await s2.app.inject({ url: '/functions/v1/egress', remoteAddress: newIp(), headers: { apikey: key } });
    assert.deepEqual(r.json(), { upstream: true, auth: 'Bearer abc' }); // same-origin redirect keeps credentials
    // An allow-list that doesn't include the host blocks it.
    await s2.app.inject({
      method: 'PUT',
      url: '/admin/v1/functions/egress',
      headers: { apikey: key },
      payload: { source: src, allowed_hosts: ['api.example.com'] },
    });
    const blocked = await s2.app.inject({
      url: '/functions/v1/egress',
      remoteAddress: newIp(),
      headers: { apikey: key },
    });
    assert.equal(blocked.statusCode, 500);
    assert.match(blocked.json().message, /not in this function's allowed_hosts/);
  } finally {
    await s2?.close();
    upstream?.close();
    delete process.env.WEBHOOK_ALLOW_PRIVATE_NETWORKS;
  }
});

test('warm instances: faster starts, but every request still gets a fresh process', async () => {
  const src = `
    // Module state: if a process were reused, the counter would keep growing.
    let count = 0;
    const loadedAt = crypto.randomUUID(); // unique per process
    Deno.serve(() => Response.json({ count: ++count, loadedAt }));`;
  assert.equal((await deploy('warm', src, { verify_jwt: false, warm_instances: 2 })).status, 200);

  const first = await (await call('warm')).json(); // cold; starts the standbys
  assert.equal(first.count, 1);
  const waitWarm = async () => {
    for (let i = 0; i < 100 && (s.functions.warmStats().warm ?? 0) < 2; i++)
      await new Promise((r) => setTimeout(r, 50));
    assert.equal(s.functions.warmStats().warm, 2);
  };
  await waitWarm();
  await new Promise((r) => setTimeout(r, 300)); // let them finish loading

  const seen = new Set<string>();
  for (let i = 0; i < 4; i++) {
    const r = await call('warm');
    const out = await r.json();
    assert.equal(out.count, 1, 'no state may carry over between requests');
    seen.add(out.loadedAt);
  }
  assert.equal(seen.size, 4, 'each request ran in a different process');

  const logs = await logsFor('warm', 5);
  assert.ok(logs.every((l) => l.status === 200 && l.trigger === 'http'));

  const listed = await (await admin('GET', '/admin/v1/functions')).json();
  assert.equal(listed.functions.find((f: any) => f.name === 'warm').warm_instances, 2);

  // A redeploy discards processes that hold the old code.
  await waitWarm();
  assert.equal((await deploy('warm', src.replace('count: ++count', 'v: 2, count: ++count'))).status, 200);
  assert.equal(s.functions.warmStats().warm ?? 0, 0);
  assert.equal((await (await call('warm')).json()).v, 2);
});

test('warm processes cannot be used to read the next request', async () => {
  // Top-level code runs before any request exists; it must not be able to see it.
  const src = `
    let leaked = 'nothing';
    setTimeout(async () => {
      try {
        const buf = new Uint8Array(4096);
        const n = await Deno.stdin.read(buf);
        leaked = n ? 'stole stdin' : 'eof';
      } catch (e) { leaked = 'blocked: ' + e.name; }
    }, 0);
    Deno.serve(async (req) => { await new Promise((r) => setTimeout(r, 20)); return Response.json({ leaked, secret: req.headers.get('x-secret') }); });`;
  assert.equal((await deploy('nosy', src, { verify_jwt: false, warm_instances: 1 })).status, 200);
  await call('nosy');
  for (let i = 0; i < 50 && !s.functions.warmStats().nosy; i++) await new Promise((r) => setTimeout(r, 50));
  await new Promise((r) => setTimeout(r, 300));
  const r = await call('nosy', { headers: { 'x-secret': 'abc' } });
  // Either the harness got the request (and the read raced harmlessly), or the function failed;
  // it never serves a response built from a request it stole.
  if (r.status === 200) {
    const out = await r.json();
    assert.equal(out.secret, 'abc');
    assert.notEqual(out.leaked, 'stole stdin');
  } else {
    assert.ok([500, 502].includes(r.status));
  }
});

test('responses stream: chunks reach the client while the function is still running', async () => {
  const src = `
    Deno.serve(() => {
      const enc = new TextEncoder();
      const body = new ReadableStream({
        async start(c) {
          for (let i = 1; i <= 3; i++) {
            c.enqueue(enc.encode('data: tick ' + i + '\\n\\n'));
            await new Promise((r) => setTimeout(r, 300));
          }
          c.close();
        },
      });
      return new Response(body, { headers: { 'content-type': 'text/event-stream' } });
    });`;
  assert.equal((await deploy('sse', src, { verify_jwt: false })).status, 200);
  const started = Date.now();
  const r = await call('sse');
  assert.equal(r.status, 200);
  assert.equal(r.headers.get('content-type'), 'text/event-stream');
  const reader = r.body!.getReader();
  const dec = new TextDecoder();
  const arrivals: { at: number; text: string }[] = [];
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    arrivals.push({ at: Date.now() - started, text: dec.decode(value) });
  }
  const all = arrivals.map((a) => a.text).join('');
  assert.equal(all, 'data: tick 1\n\ndata: tick 2\n\ndata: tick 3\n\n');
  // The first event arrived well before the last one was produced.
  const firstAt = arrivals.find((a) => a.text.includes('tick 1'))!.at;
  const lastAt = arrivals.find((a) => a.text.includes('tick 3'))!.at;
  assert.ok(lastAt - firstAt >= 400, `streamed, not buffered (${firstAt} ms vs ${lastAt} ms)`);

  // Large binary bodies survive the trip intact.
  const big = `Deno.serve(() => new Response(new Uint8Array(300000).map((_, i) => i % 251)));`;
  assert.equal((await deploy('bigbody', big, { verify_jwt: false })).status, 200);
  const bytes = new Uint8Array(await (await call('bigbody')).arrayBuffer());
  assert.equal(bytes.length, 300000);
  assert.ok(bytes.every((b, i) => b === i % 251));
});

test('a stream that outlives its timeout is cut off and logged', async () => {
  const src = `
    Deno.serve(() => new Response(new ReadableStream({
      async start(c) { c.enqueue(new TextEncoder().encode('partial')); await new Promise((r) => setTimeout(r, 60000)); },
    })));`;
  assert.equal((await deploy('stall', src, { verify_jwt: false, timeout_ms: 800 })).status, 200);
  const r = await call('stall');
  assert.equal(r.status, 200);
  assert.equal(await r.text(), 'partial');
  const logs = await logsFor('stall');
  assert.match(logs[0].error, /Timed out after 800 ms/);
});

test('scheduled runs: cron validation, run now, and exactly one run per occurrence across servers', async () => {
  const src = `
    Deno.serve(async (req) => {
      const body = req.method === 'POST' ? await req.json() : null;
      console.log('run', req.headers.get('x-bauta-schedule'), JSON.stringify(body));
      return new Response('ok');
    });`;
  assert.equal((await deploy('nightly', src)).status, 200); // verify_jwt on: schedules still run

  const bad = await admin('POST', '/admin/v1/functions/nightly/schedules', { name: 'bad', cron: '61 * * * *' });
  assert.equal(bad.status, 400);
  assert.equal(
    (await admin('POST', '/admin/v1/functions/missing/schedules', { name: 'x', cron: '@daily' })).status,
    404,
  );

  const created = await admin('POST', '/admin/v1/functions/nightly/schedules', {
    name: 'report',
    cron: '0 2 * * *',
    body: { kind: 'daily' },
  });
  assert.equal(created.status, 201);
  const sched = await created.json();
  assert.equal(new Date(sched.next_run_at).getUTCHours(), 2);
  assert.equal(
    (await admin('POST', '/admin/v1/functions/nightly/schedules', { name: 'report', cron: '@hourly' })).status,
    409,
  );

  // Run now.
  const now = await (await admin('POST', `/admin/v1/function-schedules/${sched.id}/run`)).json();
  assert.equal(now.status, 200);
  let logs = await logsFor('nightly');
  assert.equal(logs[0].trigger, 'schedule');
  assert.match(logs[0].logs[0].msg, /run report \{"kind":"daily"\}/);

  // Callers can't pretend to be the scheduler.
  const forged = await call('nightly', { method: 'POST', body: '{}', headers: { 'x-bauta-schedule': 'report' } });
  assert.equal(forged.status, 200);
  logs = await logsFor('nightly', 2);
  assert.match(logs[0].logs[0].msg, /^run null/);

  // Make it due, then let two schedulers (as if two servers) race for it.
  await s.ctx.db.query(`UPDATE bauta.function_schedules SET next_run_at = now() - interval '1 minute' WHERE id = $1`, [
    sched.id,
  ]);
  const { FunctionScheduler } = await import('../../src/functions/scheduler.js');
  let runs = 0;
  const other = new FunctionScheduler(s.ctx, async () => {
    runs++;
    return { status: 200 };
  });
  const before = logs.length;
  const started = await Promise.all([s.scheduler.tick(), other.tick(), s.scheduler.tick(), other.tick()]);
  assert.equal(
    started.reduce((a, b) => a + b, 0),
    1,
    'claimed exactly once',
  );
  await Promise.all([s.scheduler.stop(), other.stop()]);
  const after = await logsFor('nightly', before + 1 - runs);
  assert.equal(after.length + runs, before + 1);

  const row = (await s.ctx.db.query(`SELECT * FROM bauta.function_schedules WHERE id = $1`, [sched.id])).rows[0];
  assert.ok(row.next_run_at > new Date(), 'moved to the next occurrence');
  assert.equal(row.last_status, 200);

  // Not due anymore: nothing runs.
  assert.equal(await s.scheduler.tick(), 0);

  // Update, disable, delete.
  const patched = await (
    await admin('PATCH', `/admin/v1/function-schedules/${sched.id}`, { cron: '*/5 * * * *', enabled: false })
  ).json();
  assert.equal(patched.enabled, false);
  assert.equal(new Date(patched.next_run_at).getUTCMinutes() % 5, 0);
  assert.equal((await admin('PATCH', `/admin/v1/function-schedules/${sched.id}`, { cron: 'nope' })).status, 400);
  const list = await (await admin('GET', '/admin/v1/functions/nightly/schedules')).json();
  assert.equal(list.length, 1);
  assert.equal((await admin('DELETE', `/admin/v1/function-schedules/${sched.id}`)).status, 204);
  assert.equal((await admin('DELETE', `/admin/v1/function-schedules/${sched.id}`)).status, 404);

  const audit = await s.ctx.db.query(
    `SELECT action FROM bauta.audit_log WHERE action LIKE 'function.schedule.%' ORDER BY id`,
  );
  // The rejected update (invalid cron) changed nothing and isn't audited.
  assert.deepEqual(
    audit.rows.map((r) => r.action),
    ['function.schedule.create', 'function.schedule.run', 'function.schedule.update', 'function.schedule.delete'],
  );
});

test('shutting down lets in-flight invocations finish', async () => {
  const s3 = await freshServer('bauta_test_functions_shutdown', {
    FUNCTIONS_DIR: '/tmp/bauta-test-functions-shutdown',
  });
  let closed = false;
  try {
    const key = await s3.ctx.jwt.serviceKey;
    const dep = await s3.app.inject({
      method: 'PUT',
      url: '/admin/v1/functions/slow',
      headers: { apikey: key },
      payload: {
        source: `Deno.serve(async () => { await new Promise((r) => setTimeout(r, 1500)); return new Response('done'); })`,
      },
    });
    assert.equal(dep.statusCode, 200, dep.body);
    const url = await s3.app.listen({ port: 0, host: '127.0.0.1' });
    const call = fetch(`${url}/functions/v1/slow`, { headers: { apikey: key } });
    await new Promise((r) => setTimeout(r, 300));
    const closing = s3.close(); // as on SIGTERM
    closed = true;
    const r = await call;
    assert.equal(r.status, 200);
    assert.equal(await r.text(), 'done');
    await closing;
  } finally {
    if (!closed) await s3.close();
  }
});

test('a failed scheduled run is tried again with backoff and the same idempotency key (M2.7)', async () => {
  // Fails on its first attempt, succeeds on the second; logs what the scheduler sent.
  const src = `
    Deno.serve((req) => {
      const attempt = Number(req.headers.get('x-bauta-attempt'));
      console.log('attempt', attempt, req.headers.get('idempotency-key'));
      return new Response(attempt < 2 ? 'not yet' : 'ok', { status: attempt < 2 ? 503 : 200 });
    });`;
  assert.equal((await deploy('flaky-job', src)).status, 200);
  assert.equal(
    (await admin('POST', '/admin/v1/functions/flaky-job/schedules', { name: 'x', cron: '@daily', max_retries: -1 }))
      .status,
    400,
  );
  const created = await admin('POST', '/admin/v1/functions/flaky-job/schedules', {
    name: 'sync',
    cron: '@daily',
    max_retries: 2,
    retry_backoff_sec: 7,
  });
  assert.equal(created.status, 201);
  const sched = await created.json();
  assert.equal(sched.max_retries, 2);
  const row = async () =>
    (await s.ctx.db.query(`SELECT * FROM bauta.function_schedules WHERE id = $1`, [sched.id])).rows[0];
  const runsOf = async () =>
    (await s.ctx.db.query(`SELECT * FROM bauta.function_schedule_runs WHERE schedule_id = $1 ORDER BY id`, [sched.id]))
      .rows;
  const settled = async (n: number) => {
    for (let i = 0; i < 100; i++) {
      const r = await runsOf();
      if (r.length >= n && r.every((x) => x.finished_at)) return r;
      await new Promise((res) => setTimeout(res, 100));
    }
    throw new Error('the scheduled run did not finish');
  };

  await s.ctx.db.query(`UPDATE bauta.function_schedules SET next_run_at = now() - interval '1 minute' WHERE id = $1`, [
    sched.id,
  ]);
  assert.equal(await s.scheduler.tick(), 1);
  await settled(1);
  for (let i = 0; i < 50 && !(await row()).retry_at; i++) await new Promise((res) => setTimeout(res, 50));
  let r = await row();
  assert.equal(r.retry_attempt, 2);
  const wait = (r.retry_at.getTime() - Date.now()) / 1000;
  assert.ok(wait > 5 && wait <= 7.5, `retry after ~7 s, got ${wait}`);
  const occurrence = r.occurrence_at as Date;

  await s.ctx.db.query(`UPDATE bauta.function_schedules SET retry_at = now() - interval '1 second' WHERE id = $1`, [
    sched.id,
  ]);
  assert.equal(await s.scheduler.tick(), 1);
  const runs = await settled(2);
  assert.deepEqual(
    runs.map((x) => [x.trigger, x.attempt, x.status]),
    [
      ['schedule', 1, 503],
      ['retry', 2, 200],
    ],
  );
  r = await row();
  assert.equal(r.retry_at, null);
  assert.equal(r.last_status, 200);
  const logs = await logsFor('flaky-job', 2);
  const lines = logs
    .flatMap((l: { logs: { msg: string }[] }) => l.logs.map((x) => x.msg))
    .filter((m: string) => m.startsWith('attempt'));
  const key = `${sched.id}:${occurrence.toISOString()}`;
  assert.deepEqual(lines.sort(), [`attempt 1 ${key}`, `attempt 2 ${key}`]);

  // The shared view shows it as a function schedule.
  const all = await (await admin('GET', '/admin/v1/schedules')).json();
  const v = all.schedules.find((x: { id: string }) => x.id === sched.id);
  assert.equal(v.kind, 'function');
  assert.equal(v.name, 'flaky-job/sync');
  assert.equal(v.last_status, 'succeeded');
  assert.equal(v.failures_24h, 1);
  await admin('DELETE', `/admin/v1/function-schedules/${sched.id}`);
});

test('schedules run once per occurrence even when this server’s clock is behind the database’s', async () => {
  await deploy('ticker', `Deno.serve(() => new Response('ok'))`);
  await s.ctx.db.query(
    `INSERT INTO bauta.function_schedules (function, name, cron, next_run_at)
     VALUES ('ticker', 'every-minute', '* * * * *', date_trunc('minute', now()))`,
  );
  const { FunctionScheduler } = await import('../../src/functions/scheduler.js');
  let runs = 0;
  const sched = new FunctionScheduler(s.ctx, async () => {
    runs++;
    return { status: 200 };
  });
  const { mock } = await import('node:test');
  // This server's clock is two minutes behind the database's.
  mock.timers.enable({ apis: ['Date'], now: Date.now() - 120_000 });
  try {
    await sched.tick();
    await sched.tick();
  } finally {
    mock.timers.reset();
    await sched.stop();
  }
  assert.equal(runs, 1);
});

test('WebSockets: Deno.upgradeWebSocket, text and binary both ways, refusals, keys in the query, logs', async () => {
  const { default: WebSocket } = await import('ws');
  const d = await deploy(
    'echo-ws',
    `Deno.serve((req) => {
       if (req.headers.get('upgrade') !== 'websocket') return new Response('expected a WebSocket', { status: 426 });
       if (new URL(req.url).searchParams.get('room') === 'closed') return new Response('no', { status: 403 });
       const { socket, response } = Deno.upgradeWebSocket(req);
       socket.binaryType = 'arraybuffer';
       socket.onopen = () => socket.send('hello');
       socket.onmessage = (e) => {
         if (typeof e.data !== 'string') return socket.send(new Uint8Array(e.data).reverse());
         if (e.data === 'bye') return socket.close(4000, 'asked to');
         socket.send('echo:' + e.data);
       };
       socket.onclose = (e) => console.log('closed', e.code);
       return response;
     });`,
  );
  assert.equal(d.status, 200, JSON.stringify(d.json));
  const url = `${base.replace('http', 'ws')}/functions/v1/echo-ws`;

  const open = (u: string, headers: Record<string, string> = { apikey: anon }) =>
    new Promise<{ ws: InstanceType<typeof WebSocket>; got: (string | Buffer)[] }>((resolve, reject) => {
      const ws = new WebSocket(u, { headers });
      const got: (string | Buffer)[] = [];
      ws.on('message', (m, binary) => got.push(binary ? (m as Buffer) : m.toString()));
      ws.on('open', () => resolve({ ws, got }));
      ws.on('unexpected-response', (_req, res) => reject(new Error(`HTTP ${res.statusCode}`)));
      ws.on('error', reject);
    });
  // Up to 20 s: a function's first start on a busy CI runner can take several seconds.
  const until = async (fn: () => boolean) => {
    for (let i = 0; i < 400 && !fn(); i++) await new Promise((r) => setTimeout(r, 50));
    assert.ok(fn());
  };

  const { ws, got } = await open(url);
  await until(() => got.length === 1);
  assert.equal(got[0], 'hello');
  ws.send('ping');
  ws.send(Buffer.from([1, 2, 3]));
  await until(() => got.length === 3);
  assert.equal(got[1], 'echo:ping');
  assert.deepEqual([...(got[2] as Buffer)], [3, 2, 1]);
  const closed = new Promise<number>((r) => ws.on('close', (code) => r(code)));
  ws.send('bye');
  assert.equal(await closed, 4000); // the function closed it

  // The function refuses with an ordinary response; a missing key is refused before it runs.
  await assert.rejects(open(`${url}?room=closed`), /HTTP 403/);
  await assert.rejects(open(url, {}), /HTTP 401/);
  // Browsers can't set headers: the key can go in the query.
  const q = await open(`${url}?apikey=${anon}`, {});
  await until(() => q.got.length === 1);
  const qClosed = new Promise<number>((r) => q.ws.on('close', (code) => r(code)));
  q.ws.close(1000);
  assert.equal(await qClosed, 1000);

  // A plain GET still works, and a function that doesn't accept never upgrades.
  assert.equal((await call('echo-ws')).status, 426);
  const logs = await logsFor('echo-ws', 4);
  const upgraded = logs.filter((l) => l.status === 101);
  assert.equal(upgraded.length, 2);
  assert.ok(upgraded.some((l) => l.logs.some((x: any) => x.msg === 'closed 1000')));
  assert.ok(upgraded.some((l) => l.logs.some((x: any) => x.msg === 'closed 4000')));
});

test('per-function stats: totals, a series with every step, status counts', async () => {
  const r = await admin('GET', '/admin/v1/functions/echo-ws/stats?range=1h');
  assert.equal(r.status, 200);
  const j = await r.json();
  assert.ok(j.totals.invocations >= 3);
  assert.equal(j.totals.websockets, 2);
  assert.ok(j.series.length >= 12 && j.series.length <= 100);
  assert.equal(
    j.series.reduce((n: number, p: any) => n + p.invocations, 0),
    j.totals.invocations,
  );
  assert.ok(j.statuses.some((x: any) => x.status === 426));
  assert.equal((await admin('GET', '/admin/v1/functions/nope/stats')).status, 404);
  assert.equal((await admin('GET', '/admin/v1/functions/echo-ws/stats?range=2y')).status, 400);
});
