import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import type { Server } from '../../src/server.js';
import { findDeno } from '../../src/functions/runtime.js';
import { freshServer } from './helpers.js';

/** Edge Function operations (design 12): lockfiles, previews, tests, versioned and scoped secrets. */

let s: Server;
let base: string;
let service: string;
let anon: string;
const deno = findDeno();
const hasDeno = !!deno && spawnSync(deno, ['--version']).status === 0;
const skip = !hasDeno && 'Deno is not installed';

before(async () => {
  s = await freshServer('bauta_test_function_ops', { FUNCTIONS_DIR: '/tmp/bauta-test-function-ops' });
  await s.app.listen({ port: 0, host: '127.0.0.1' });
  base = `http://127.0.0.1:${(s.app.server.address() as { port: number }).port}`;
  s.ctx.cfg.auth.externalUrl = base;
  service = await s.ctx.jwt.serviceKey;
  anon = await s.ctx.jwt.anonKey;
});

after(async () => {
  await s.close();
  delete process.env.FUNCTIONS_DIR;
});

const admin = async (method: string, path: string, body?: unknown) => {
  const r = await fetch(`${base}${path}`, {
    method,
    headers: { apikey: service, ...(body !== undefined && { 'content-type': 'application/json' }) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await r.text();
  let json: any = null;
  try {
    json = JSON.parse(text);
  } catch {
    /* not JSON */
  }
  return { status: r.status, json, text };
};
const call = (name: string, headers: Record<string, string> = {}) =>
  fetch(`${base}/functions/v1/${name}`, { headers: { apikey: anon, ...headers } });

const WITH_DEP = `import { z } from "npm:zod@3.23.8";
Deno.serve(() => Response.json({ ok: z.string().safeParse("x").success }));`;

test(
  'dependencies are locked at deploy with integrity hashes, and a mismatching lockfile fails the deploy',
  { skip },
  async () => {
    const d = await admin('PUT', '/admin/v1/functions/locked', { source: WITH_DEP });
    assert.equal(d.status, 200, d.text);
    assert.equal(d.json.dependencies, 1);
    const deps = await admin('GET', '/admin/v1/functions/locked/dependencies');
    assert.deepEqual(
      deps.json.dependencies.map((x: { registry: string; name: string; version: string }) => [
        x.registry,
        x.name,
        x.version,
      ]),
      [['npm', 'zod', '3.23.8']],
    );
    assert.match(deps.json.dependencies[0].integrity, /^sha512-/);
    assert.deepEqual(await (await call('locked')).json(), { ok: true });

    // The version history keeps the lockfile, so a rollback resolves exactly the same packages.
    const v = await s.ctx.db.query(`SELECT lockfile FROM bauta.function_versions WHERE function = 'locked'`);
    assert.match(v.rows[0].lockfile, /zod@3\.23\.8/);

    // A lockfile whose hash doesn't match what the registry serves is refused (supply-chain check).
    const lock = (await admin('GET', '/admin/v1/functions/locked/lockfile')).json;
    lock.npm['zod@3.23.8'].integrity = 'sha512-' + Buffer.alloc(64, 1).toString('base64');
    const tampered = await admin('PUT', '/admin/v1/functions/locked-tampered', {
      source: WITH_DEP,
      lockfile: JSON.stringify(lock),
    });
    assert.equal(tampered.status, 422, tampered.text);
    assert.equal(tampered.json.code, 'function_integrity_mismatch');
  },
);

test(
  'a function runs the versions its lockfile pins, whatever other functions put in the shared cache',
  { skip },
  async () => {
    // A lockfile that resolves `npm:ms` (any version) to 2.1.2, with the registry's own integrity.
    const meta = (await (await fetch('https://registry.npmjs.org/ms/2.1.2')).json()) as { dist: { integrity: string } };
    const lockfile = JSON.stringify({
      version: '5',
      specifiers: { 'npm:ms@*': '2.1.2' },
      npm: { 'ms@2.1.2': { integrity: meta.dist.integrity } },
    });
    const src = `import ms from "npm:ms";
Deno.serve(() => Response.json({ at: import.meta.resolve("npm:ms"), s: ms(1000) }));`;
    const d = await admin('PUT', '/admin/v1/functions/pinned', { source: src, lockfile });
    assert.equal(d.status, 200, d.text);
    // Another function brings a newer version into the same cache.
    const n = await admin('PUT', '/admin/v1/functions/newer', {
      source: `import ms from "npm:ms@2.1.3"; Deno.serve(() => new Response(ms(1000)));`,
    });
    assert.equal(n.status, 200, n.text);
    const r = await (await call('pinned')).json();
    assert.equal(r.s, '1s');
    // Before, functions ran with --no-lock and picked the newest cached version here.
    assert.match(r.at, /\/ms\/2\.1\.2\//, r.at);
  },
);

test('previews run beside production until promoted; promotion runs the saved tests first', { skip }, async () => {
  const v1 = `Deno.serve(() => Response.json({ greeting: "hello" }));`;
  assert.equal((await admin('PUT', '/admin/v1/functions/greeter', { source: v1, verify_jwt: false })).status, 200);
  const saved = await admin('PUT', '/admin/v1/functions/greeter/tests', {
    cases: [{ name: 'greets', expect: { status: 200, json: { greeting: 'hello' } } }],
  });
  assert.equal(saved.status, 200, saved.text);
  const run = await admin('POST', '/admin/v1/functions/greeter/tests/run', {});
  assert.equal(run.json.passed, 1, run.text);

  // A preview that breaks the saved test.
  const bad = await admin('POST', '/admin/v1/functions/greeter/previews', {
    source: `Deno.serve(() => Response.json({ greeting: "hi" }));`,
  });
  assert.equal(bad.status, 200, bad.text);
  assert.deepEqual(await (await call('greeter')).json(), { greeting: 'hello' }, 'production is untouched');
  const viaHeader = await call('greeter', bad.json.header);
  assert.deepEqual(await viaHeader.json(), { greeting: 'hi' });
  assert.equal(viaHeader.headers.get('x-bauta-function-version'), 'preview');
  const refused = await admin('POST', `/admin/v1/functions/greeter/previews/${bad.json.id}/promote`, {});
  assert.equal(refused.status, 409);
  assert.equal(refused.json.code, 'tests_failed');
  assert.match(refused.json.tests.cases[0].problems[0], /JSON does not contain/);

  // A preview that keeps the contract and adds a field is promoted.
  const good = await admin('POST', '/admin/v1/functions/greeter/previews', {
    source: `Deno.serve(() => Response.json({ greeting: "hello", lang: "en" }));`,
  });
  const ranOnPreview = await admin('POST', '/admin/v1/functions/greeter/tests/run', { preview: good.json.id });
  assert.equal(ranOnPreview.json.target, `preview ${good.json.id}`);
  assert.equal(ranOnPreview.json.failed, 0);
  const promoted = await admin('POST', `/admin/v1/functions/greeter/previews/${good.json.id}/promote`, {});
  assert.equal(promoted.status, 200, promoted.text);
  assert.equal(promoted.json.version, 2);
  assert.deepEqual(promoted.json.tests.failed, 0);
  assert.deepEqual(await (await call('greeter')).json(), { greeting: 'hello', lang: 'en' });
  assert.equal((await call('greeter', good.json.header)).status, 404, 'a promoted preview is gone');

  const list = await admin('GET', '/admin/v1/functions/greeter/previews');
  assert.deepEqual(
    list.json.map((p: { id: string }) => p.id),
    [bad.json.id],
  );
  assert.equal((await admin('DELETE', `/admin/v1/functions/greeter/previews/${bad.json.id}`)).status, 204);
  assert.equal((await call('greeter', { 'x-bauta-preview': 'made-up' })).status, 404);
});

test(
  'secrets: versions with rollback, limited to chosen functions, last use recorded; values never returned',
  { skip },
  async () => {
    const src = `Deno.serve(() => Response.json({ key: Deno.env.get("PAYMENT_KEY") ?? null }));`;
    await admin('PUT', '/admin/v1/functions/payments', { source: src, verify_jwt: false });
    await admin('PUT', '/admin/v1/functions/other', { source: src, verify_jwt: false });

    await admin('PUT', '/admin/v1/function-secrets/PAYMENT_KEY', {
      value: 'key-one',
      description: 'Payment provider API key',
      functions: ['payments'],
    });
    assert.deepEqual(await (await call('payments')).json(), { key: 'key-one' });
    assert.deepEqual(await (await call('other')).json(), { key: null }, 'not visible outside its scope');

    await admin('PUT', '/admin/v1/function-secrets/PAYMENT_KEY', { value: 'key-two' });
    assert.deepEqual(await (await call('payments')).json(), { key: 'key-two' });
    let list = (await admin('GET', '/admin/v1/function-secrets')).json;
    let sec = list.find((x: { name: string }) => x.name === 'PAYMENT_KEY');
    assert.equal(sec.version, 2);
    assert.deepEqual(sec.previous_versions, [1]);
    assert.deepEqual(sec.functions, ['payments'], 'scope kept when only the value changes');
    assert.ok(sec.last_used_at);
    assert.ok(!JSON.stringify(list).includes('key-two') && !JSON.stringify(list).includes('key-one'));

    const rb = await admin('POST', '/admin/v1/function-secrets/PAYMENT_KEY/rollback', { version: 1 });
    assert.deepEqual(rb.json, { name: 'PAYMENT_KEY', version: 3, restored: 1 });
    assert.deepEqual(await (await call('payments')).json(), { key: 'key-one' });

    await admin('PUT', '/admin/v1/function-secrets/PAYMENT_KEY', { functions: null });
    assert.deepEqual(await (await call('other')).json(), { key: 'key-one' }, 'scope removed: every function sees it');
    list = (await admin('GET', '/admin/v1/function-secrets')).json;
    sec = list.find((x: { name: string }) => x.name === 'PAYMENT_KEY');
    assert.equal(sec.version, 3, 'changing the scope is not a new value');
    assert.equal(
      (await admin('PUT', '/admin/v1/function-secrets/PAYMENT_KEY', { functions: ['Not A Name'] })).status,
      400,
    );
  },
);

test('test cases are validated', async () => {
  await s.ctx.db.query(
    `INSERT INTO bauta.functions (name, source, hash) VALUES ('plain', 'Deno.serve(() => new Response("x"))', 'h') ON CONFLICT DO NOTHING`,
  );
  const r = await admin('PUT', '/admin/v1/functions/plain/tests', { cases: [{ name: 'x', path: 'nope', expect: {} }] });
  assert.equal(r.status, 400);
  assert.match(r.json.message, /path must start with/);
  assert.equal((await admin('PUT', '/admin/v1/functions/plain/tests', { cases: [] })).status, 400);
});

test(
  'plain variables: shown in clear, limited to chosen functions, never sharing a name with a secret (M6.12)',
  { skip },
  async () => {
    const src = `Deno.serve(() => Response.json({ region: Deno.env.get("APP_REGION") ?? null, flag: Deno.env.get("NEW_CHECKOUT") ?? null }));`;
    await admin('PUT', '/admin/v1/functions/vars-a', { source: src, verify_jwt: false });
    await admin('PUT', '/admin/v1/functions/vars-b', { source: src, verify_jwt: false });

    const set = await admin('PUT', '/admin/v1/function-variables/APP_REGION', {
      value: 'eu-north',
      description: 'Where we run',
    });
    assert.equal(set.status, 200);
    assert.equal(set.json.value, 'eu-north', 'the value is returned, unlike a secret');
    await admin('PUT', '/admin/v1/function-variables/NEW_CHECKOUT', { value: 'on', functions: ['vars-a'] });
    assert.deepEqual(await (await call('vars-a')).json(), { region: 'eu-north', flag: 'on' });
    assert.deepEqual(
      await (await call('vars-b')).json(),
      { region: 'eu-north', flag: null },
      'not given outside its scope',
    );

    // A change reaches the next call (warm instances are keyed on their environment).
    await admin('PUT', '/admin/v1/function-variables/APP_REGION', { value: 'us-east' });
    assert.equal((await (await call('vars-b')).json()).region, 'us-east');
    const list = (await admin('GET', '/admin/v1/function-variables')).json;
    assert.deepEqual(
      list.map((v: { name: string; value: string }) => [v.name, v.value]),
      [
        ['APP_REGION', 'us-east'],
        ['NEW_CHECKOUT', 'on'],
      ],
    );

    // One name, one kind; reserved prefixes and bad values are refused.
    await admin('PUT', '/admin/v1/function-secrets/VARS_TOKEN', { value: 's3cret' });
    const clash = await admin('PUT', '/admin/v1/function-variables/VARS_TOKEN', { value: 'x' });
    assert.equal(clash.status, 409);
    assert.equal(clash.json.error, 'name_taken');
    assert.equal((await admin('PUT', '/admin/v1/function-secrets/APP_REGION', { value: 'x' })).status, 409);
    assert.equal((await admin('PUT', '/admin/v1/function-variables/BAUTA_X', { value: 'x' })).status, 400);
    assert.equal((await admin('PUT', '/admin/v1/function-variables/lower', { value: 'x' })).status, 400);
    assert.equal((await admin('PUT', '/admin/v1/function-variables/EMPTY', {})).status, 400);

    assert.equal((await admin('DELETE', '/admin/v1/function-variables/NEW_CHECKOUT')).status, 204);
    assert.equal((await (await call('vars-a')).json()).flag, null);
    assert.equal((await admin('DELETE', '/admin/v1/function-variables/NEW_CHECKOUT')).status, 404);
    await admin('DELETE', '/admin/v1/function-variables/APP_REGION');
    await admin('DELETE', '/admin/v1/function-secrets/VARS_TOKEN');
  },
);
