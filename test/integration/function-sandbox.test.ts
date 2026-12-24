import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, execFileSync } from 'node:child_process';
import { readFileSync, readdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import type { Server } from '../../src/server.js';
import { Sandbox } from '../../src/functions/sandbox.js';
import { freshServer, newIp } from './helpers.js';

// M2.8: function processes run in bubblewrap, as another user when the server is root, with
// rlimits. The escape tests run a shell in exactly the sandbox a function gets, so they test the
// OS layer by itself: a function that got past Deno's permissions would still be held by it.

const DIR = '/tmp/bauta-test-function-sandbox';
let s: Server;
let key: string;
const hasBwrap = (() => {
  try {
    execFileSync('bwrap', ['--version']);
    return true;
  } catch {
    return false;
  }
})();
const skip = !hasBwrap && 'bubblewrap is not installed here';

before(async () => {
  s = await freshServer('bauta_test_function_sandbox', { FUNCTIONS_DIR: DIR, FUNCTIONS_SANDBOX: 'auto' });
  key = await s.ctx.jwt.serviceKey;
  // Another function's code and a server-only file, both of which the sandbox must not see.
  writeFileSync(path.join(DIR, 'code', 'other-secret.ts'), 'export const secret = "other function";', {
    mode: 0o600,
  });
});

after(async () => {
  await s.close();
  delete process.env.FUNCTIONS_DIR;
  delete process.env.FUNCTIONS_SANDBOX;
});

/** Run a shell script in the same sandbox a function gets (same binds, user and limits). */
async function inSandbox(script: string): Promise<{ code: number | null; out: string }> {
  const rt = s.functions as unknown as { sandbox: Sandbox; sandboxBinds: string[]; deno: string };
  const { cmd, args } = rt.sandbox.wrap('/bin/sh', ['-c', script], [...rt.sandboxBinds, rt.deno]);
  return new Promise((resolve) => {
    const c = spawn(cmd, args, { stdio: ['ignore', 'pipe', 'pipe'], env: { PATH: '/usr/bin:/bin' } });
    let out = '';
    c.stdout.on('data', (d: Buffer) => (out += d.toString()));
    c.stderr.on('data', (d: Buffer) => (out += d.toString()));
    c.on('close', (code) => resolve({ code, out: out.trim() }));
  });
}

test('functions run in the sandbox, as another user when the server is root', { skip }, async () => {
  const st = s.functions.sandbox.state;
  assert.equal(st.active, true, st.reason ?? '');
  const root = process.getuid?.() === 0;
  assert.equal(st.uid, root ? 65534 : process.getuid?.());
  assert.deepEqual(st.rlimits, { open_files: 256, file_size_mb: 16, core_dumps: false });

  // A real function still works, and its Deno process has the sandbox user on the host.
  const dep = await s.app.inject({
    method: 'PUT',
    url: '/admin/v1/functions/who',
    headers: { apikey: key },
    payload: {
      verify_jwt: false,
      source: `Deno.serve(async () => { await new Promise((r) => setTimeout(r, 1500)); return new Response('ok'); });`,
    },
  });
  assert.ok(dep.statusCode < 300, dep.body);
  const call = s.app.inject({ method: 'POST', url: '/functions/v1/who', remoteAddress: newIp() });
  // While it waits, find the deno processes on the host and read their real user.
  const uids: number[] = [];
  for (let i = 0; i < 40 && !uids.length; i++) {
    await new Promise((r) => setTimeout(r, 50));
    for (const p of readdirSync('/proc').filter((x) => /^\d+$/.test(x))) {
      try {
        const cmdline = readFileSync(`/proc/${p}/cmdline`, 'utf8');
        if (!cmdline.includes(`${DIR}/code/who`) || !cmdline.split('\0')[0].endsWith('deno')) continue;
        const uid = /^Uid:\s+(\d+)/m.exec(readFileSync(`/proc/${p}/status`, 'utf8'))?.[1];
        if (uid) uids.push(Number(uid));
      } catch {
        /* exited */
      }
    }
  }
  const r = await call;
  assert.equal(r.statusCode, 200, r.body);
  assert.equal(r.body, 'ok');
  assert.ok(uids.length > 0, 'the function process was found');
  assert.ok(
    uids.every((u) => u === (root ? 65534 : process.getuid?.())),
    JSON.stringify(uids),
  );
});

test(
  "escape attempts: the server's files, other functions, /proc and the server's processes are out of reach",
  { skip },
  async () => {
    const serverPid = process.pid;
    const r = await inSandbox(`
    id -u
    cat ${path.resolve('package.json')} >/dev/null 2>&1 && echo LEAK:repo
    cat ${DIR}/code/other-secret.ts >/dev/null 2>&1 && echo LEAK:other-function
    ls ${DIR}/code >/dev/null 2>&1 && echo LEAK:code-dir
    cat /etc/passwd >/dev/null 2>&1 && echo LEAK:etc
    test -e /proc/${serverPid} && echo LEAK:server-process
    ls /proc | grep -E '^[0-9]+$' | wc -l
    tr '\\0' '\\n' < /proc/1/cmdline | head -1
    touch /usr/x 2>/dev/null && echo LEAK:write-usr
    touch ${DIR}/deno/x 2>/dev/null && echo LEAK:write-cache
    touch /tmp/ok && echo tmp-writable
    hostname
  `);
    assert.equal(r.code, 0, r.out);
    assert.doesNotMatch(r.out, /LEAK:/, r.out);
    const lines = r.out.split('\n');
    assert.equal(lines[0], '65534', 'uid inside the namespace');
    // bwrap, this shell and the pipeline counting them: nothing of the host's.
    assert.ok(Number(lines[1]) <= 6, `only the sandbox's own processes are in /proc: ${lines[1]}`);
    assert.match(lines[2], /bwrap|sh/, 'PID 1 is the sandbox itself');
    assert.ok(lines.includes('tmp-writable'));
    assert.equal(lines.at(-1), 'function');
  },
);

test('rlimits: open files, file size and core dumps are limited', { skip }, async () => {
  const r = await inSandbox(`grep -E '^Max (open files|file size|core file size)' /proc/self/limits`);
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, /Max file size\s+16777216\s+16777216/);
  assert.match(r.out, /Max core file size\s+0\s+0/);
  assert.match(r.out, /Max open files\s+256\s+256/);
  // Writing past the file size limit fails (with the signal ignored, as an error from write).
  const big = await inSandbox(
    `trap '' XFSZ; head -c 20000000 /dev/zero > /tmp/big 2>/dev/null; echo "exit $?"; wc -c < /tmp/big`,
  );
  assert.match(big.out, /exit [1-9]/);
  assert.match(big.out, /16777216/);
});

test('FUNCTIONS_SANDBOX=bubblewrap refuses to run functions unsandboxed; off is reported', async () => {
  const bad = new Sandbox({ mode: 'bubblewrap', uid: null, gid: null, maxOpenFiles: 256, maxFileSizeMb: 16 });
  // A Deno binary that isn't there cannot start in the sandbox: required mode is an error.
  await assert.rejects(bad.probe('/nonexistent/deno', []), /FUNCTIONS_SANDBOX=bubblewrap/);
  const off = new Sandbox({ mode: 'off', uid: null, gid: null, maxOpenFiles: 256, maxFileSizeMb: 16 });
  const st = await off.probe('/nonexistent/deno', []);
  assert.equal(st.active, false);
  assert.equal(st.reason, 'FUNCTIONS_SANDBOX=off');
  // The posture audit says when functions run without it.
  const saved = s.functions.sandbox.state;
  s.functions.sandbox.state = { ...saved, active: false, reason: 'bubblewrap (bwrap) is not installed' };
  try {
    const f = (await s.ctx.auditor.audit()).find((x) => x.id === 'functions-unsandboxed');
    assert.ok(f, 'finding raised');
    assert.match(f.detail, /bwrap/);
  } finally {
    s.functions.sandbox.state = saved;
  }
});
