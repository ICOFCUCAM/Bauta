import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import type { Server } from '../../src/server.js';
import type { Sandbox } from '../../src/functions/sandbox.js';
import { freshServer, newIp } from './helpers.js';

// Two projects on one server (two BautaBase servers, each with its own database, function and storage
// directories): a function of one must not reach the other's code, files, secrets, database or API,
// neither through Deno (its permissions) nor below it (the OS sandbox, tested with a shell in
// exactly the sandbox a function gets).

const hasBwrap = (() => {
  try {
    execFileSync('bwrap', ['--version']);
    return true;
  } catch {
    return false;
  }
})();
const skip = !hasBwrap && 'bubblewrap is not installed here';

interface Project {
  s: Server;
  base: string;
  key: string;
  fnDir: string;
  storageDir: string;
}
let a: Project;
let b: Project;

async function project(name: string): Promise<Project> {
  const fnDir = `/tmp/bauta-test-tenant-${name}-functions`;
  const s = await freshServer(`bauta_test_tenant_${name}`, { FUNCTIONS_DIR: fnDir, FUNCTIONS_SANDBOX: 'bubblewrap' });
  await s.app.listen({ port: 0, host: '127.0.0.1' });
  const base = `http://127.0.0.1:${(s.app.server.address() as { port: number }).port}`;
  s.ctx.cfg.auth.externalUrl = base;
  return { s, base, key: await s.ctx.jwt.serviceKey, fnDir, storageDir: path.resolve(s.ctx.cfg.storageDir) };
}

before(async () => {
  if (skip) return;
  a = await project('a');
  b = await project('b');
  // Project B's secret, a function of its own and a stored file: everything A must not reach.
  const put = await fetch(`${b.base}/admin/v1/function-secrets/B_SECRET`, {
    method: 'PUT',
    headers: { apikey: b.key, 'content-type': 'application/json' },
    body: JSON.stringify({ value: 'b-only-secret' }),
  });
  assert.equal(put.status, 200);
  await deploy(b, 'private', `Deno.serve(() => new Response(Deno.env.get('B_SECRET') ?? 'unset'));`);
  mkdirSync(path.join(b.storageDir, 'b-bucket'), { recursive: true });
  writeFileSync(path.join(b.storageDir, 'b-bucket', 'b-file.txt'), 'b-only-file');
});

after(async () => {
  for (const p of [a, b]) await p?.s.close();
  delete process.env.FUNCTIONS_DIR;
  delete process.env.FUNCTIONS_SANDBOX;
});

async function deploy(p: Project, name: string, source: string) {
  const r = await fetch(`${p.base}/admin/v1/functions/${name}`, {
    method: 'PUT',
    headers: { apikey: p.key, 'content-type': 'application/json' },
    body: JSON.stringify({ verify_jwt: false, source }),
  });
  assert.ok(r.status < 300, await r.text());
}

async function call(p: Project, name: string) {
  const r = await p.s.app.inject({ method: 'POST', url: `/functions/v1/${name}`, remoteAddress: newIp() });
  return { status: r.statusCode, body: r.body };
}

test('both projects run their functions in the OS sandbox', { skip }, () => {
  assert.equal(a.s.functions.sandbox.state.active, true, a.s.functions.sandbox.state.reason ?? '');
  assert.equal(b.s.functions.sandbox.state.active, true, b.s.functions.sandbox.state.reason ?? '');
});

test("a function cannot read the other project's code, files, secrets or database", { skip }, async () => {
  const bCode = path.join(b.fnDir, 'code');
  const bDb = new URL(b.s.ctx.cfg.databaseUrl);
  await deploy(
    a,
    'probe',
    `
    const tries = {
      b_code: () => Deno.readDir(${JSON.stringify(bCode)})[Symbol.asyncIterator]().next(),
      b_file: () => Deno.readTextFile(${JSON.stringify(path.join(b.storageDir, 'b-bucket', 'b-file.txt'))}),
      b_secret: async () => { const v = Deno.env.get('B_SECRET'); if (v) return v; throw new Error('unset'); },
      b_database: () => Deno.connect({ hostname: ${JSON.stringify(bDb.hostname)}, port: ${Number(bDb.port || 5432)} }),
      b_api: () => fetch(${JSON.stringify(`${b.base}/functions/v1/private`)}).then((r) => r.text()),
      own_env: async () => { const e = Deno.env.toObject(); if (Object.keys(e).some((k) => /DATABASE|JWT/.test(k))) return 'leak'; throw new Error('none'); },
    };
    Deno.serve(async () => {
      const out = {};
      for (const [k, f] of Object.entries(tries)) {
        try { out[k] = 'LEAK:' + String(await f()).slice(0, 40); } catch (e) { out[k] = e?.name ?? 'Error'; }
      }
      return Response.json(out);
    });`,
  );
  const r = await call(a, 'probe');
  assert.equal(r.status, 200, r.body);
  const out = JSON.parse(r.body) as Record<string, string>;
  for (const [k, v] of Object.entries(out)) assert.doesNotMatch(v, /^LEAK/, `${k}: ${v}`);
  // Each refusal is Deno's permission check (the first layer).
  assert.equal(out.b_code, 'NotCapable');
  assert.equal(out.b_file, 'NotCapable');
  assert.equal(out.b_database, 'NotCapable');
  // Its own project's functions still work, with its own secret.
  assert.deepEqual(await call(b, 'private'), { status: 200, body: 'b-only-secret' });
});

/** A shell in exactly the sandbox project A's functions get (same binds, user, limits and filter). */
async function inSandboxOf(p: Project, script: string) {
  const rt = p.s.functions as unknown as { sandbox: Sandbox; sandboxBinds: string[]; deno: string };
  const { cmd, args } = rt.sandbox.wrap('/bin/sh', ['-c', script], [...rt.sandboxBinds, rt.deno]);
  return new Promise<string>((resolve) => {
    const c = spawn(cmd, args, { stdio: ['ignore', 'pipe', 'pipe', 'pipe'], env: { PATH: '/usr/bin:/bin' } });
    rt.sandbox.sendFilter(c);
    let out = '';
    c.stdout!.on('data', (d: Buffer) => (out += d.toString()));
    c.stderr!.on('data', (d: Buffer) => (out += d.toString()));
    c.on('close', () => resolve(out.trim()));
  });
}

test("below Deno: the OS sandbox holds none of the other project's files either", { skip }, async () => {
  const out = await inSandboxOf(
    a,
    `
    for p in ${b.fnDir} ${b.storageDir} ${a.storageDir} ${path.join(a.fnDir, 'code')} /proc/1 /etc/passwd; do
      test -e "$p" && echo "LEAK:$p"
    done
    cat ${path.join(b.storageDir, 'b-bucket', 'b-file.txt')} 2>/dev/null && echo LEAK:b-file
    echo done
  `,
  );
  assert.doesNotMatch(out, /LEAK/, out);
  assert.match(out, /done$/);
});
