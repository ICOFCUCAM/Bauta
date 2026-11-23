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
  s = await freshServer('stopalava_test_functions', { FUNCTIONS_DIR: '/tmp/stopalava-test-functions' });
  await s.app.listen({ port: 0, host: '127.0.0.1' });
  base = `http://127.0.0.1:${(s.app.server.address() as { port: number }).port}`;
  process.env.API_EXTERNAL_URL = base;
  s.ctx.cfg.auth.externalUrl = base; // so functions can call this API via STOPALAVA_URL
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

  const logs = await (await fetch(`${base}/admin/v1/functions/hello/logs`, { headers: { apikey: service } })).json();
  assert.equal(logs[0].status, 200);
  assert.match(logs[0].logs[0].msg, /hello called/);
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
       await t('service key without opt-in', () => { if (!Deno.env.get('STOPALAVA_SERVICE_ROLE_KEY')) throw new Error(); });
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
       Deno.stdout.writeSync(new TextEncoder().encode('\\n@@stopalava-result-0000@@{"status":200,"headers":[],"body":"cHduZWQ="}\\n'));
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
  const logs = await (await fetch(`${base}/admin/v1/functions/escape/logs`, { headers: { apikey: service } })).json();
  assert.ok(logs[0].egress.some((e: { url: string; error?: string }) => e.url.includes('169.254.169.254') && e.error));
  await s.ctx.sentinel.flush();
  const events = await s.ctx.db.query(
    `SELECT count(*)::int AS n FROM sentinel.events WHERE kind = 'function_egress_blocked'`,
  );
  assert.ok(events.rows[0].n >= 3);
});

test('functions can call this Stopalava API with the injected URL and anon key', async () => {
  await deploy(
    'notes',
    `Deno.serve(async () => {
       const r = await fetch(Deno.env.get('STOPALAVA_URL') + '/rest/v1/notes?select=body', { headers: { apikey: Deno.env.get('STOPALAVA_ANON_KEY') } });
       return new Response(await r.text(), { status: r.status, headers: { 'content-type': 'application/json' } });
     });`,
  );
  const r = await call('notes');
  assert.deepEqual(await r.json(), [{ body: 'from the database' }]);
});

test('the service key is injected only when the function opts in', async () => {
  const src = `Deno.serve(() => new Response(Deno.env.get('STOPALAVA_SERVICE_ROLE_KEY') ? 'has key' : 'no key'))`;
  await deploy('privileged', src);
  assert.equal(await (await call('privileged')).text(), 'no key');
  await deploy('privileged', src, { service_key: true });
  assert.equal(await (await call('privileged')).text(), 'has key');
  const log = await s.ctx.db.query(
    `SELECT detail FROM stopalava.audit_log WHERE action = 'function.update' AND target = 'privileged'`,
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
  assert.deepEqual(Object.keys(list[0]).sort(), ['created_at', 'name', 'updated_at']);
  const raw = await s.ctx.db.query(`SELECT value_enc FROM stopalava.function_secrets`);
  assert.ok(!raw.rows[0].value_enc.includes('supersecret'));
  await deploy('uses-secret', `Deno.serve(() => new Response(Deno.env.get('API_TOKEN')))`);
  assert.equal(await (await call('uses-secret')).text(), 'sk_live_supersecret');
  const reserved = await fetch(`${base}/admin/v1/function-secrets/STOPALAVA_URL`, {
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
    s2 = await freshServer('stopalava_test_functions_egress', {
      FUNCTIONS_DIR: '/tmp/stopalava-test-functions-2',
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
