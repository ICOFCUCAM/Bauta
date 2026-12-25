import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { appServers, preflightFleet, upgradeFleet, type AppServer } from '../../src/ops/fleet.js';
import type { Exec } from '../../src/ops/compose-runtime.js';

// M6.4: bauta upgrade --all-servers, with fake Docker hosts and fake servers.
async function deployment(ips: string[], version = '1.0.0') {
  const dir = await mkdtemp(path.join(tmpdir(), 'bauta-fleet-'));
  for (const ip of ips) {
    const d = path.join(dir, `app-server-${ip}`);
    await mkdir(d);
    await writeFile(path.join(d, 'docker-compose.yml'), `services:\n  bauta:\n    ports:\n      - '${ip}:8000:8000'\n`);
    await writeFile(path.join(d, '.env'), `BAUTA_VERSION=${version}\nBAUTA_IMAGE_DIGEST=\n`);
    await writeFile(path.join(d, 'bauta.env'), 'NODE_ENV=development\n');
  }
  await mkdir(path.join(dir, 'app-server-not-an-ip'));
  return dir;
}

/** Servers that run what their .env says once `compose up` ran, unless told to fail. */
function fakeHosts(dir: string, start: Record<string, string>, broken: Set<string> = new Set()) {
  const running = new Map(Object.entries(start));
  const calls: string[] = [];
  const exec: Exec = async (cmd, args, cwd) => {
    const host = process.env.DOCKER_HOST ?? 'local';
    calls.push(`${host} ${cmd} ${args.join(' ')}`);
    const ip = /app-server-(.+)$/.exec(cwd)?.[1] ?? '';
    if (args[0] === 'compose' && args.includes('up')) {
      const v = /^BAUTA_VERSION=(.*)$/m.exec(await readFile(path.join(cwd, '.env'), 'utf8'))![1];
      running.set(ip, broken.has(`${ip}@${v}`) ? 'down' : v);
    }
    return { code: 0, output: '' };
  };
  const api = (s: AppServer) => ({
    request: async () => {
      throw new Error('not used');
    },
    ready: async () => {
      const v = running.get(s.ip);
      return !v || v === 'gone' ? null : { ready: v !== 'down', version: v };
    },
  });
  return { exec, api, calls, running, dir };
}

test('app servers are found from their folders, in address order', async () => {
  const dir = await deployment(['10.0.0.12', '10.0.0.9']);
  const list = await appServers(dir);
  assert.deepEqual(
    list.map((s) => `${s.ip}:${s.port}`),
    ['10.0.0.9:8000', '10.0.0.12:8000'],
  );
  assert.deepEqual(await appServers(path.join(dir, 'missing')), []);
});

test('preflight: every app server must answer, be ready and run the same version', async () => {
  const dir = await deployment(['10.0.0.2', '10.0.0.3', '10.0.0.4']);
  const h = fakeHosts(dir, { '10.0.0.2': '1.0.0', '10.0.0.3': '0.9.0' });
  const problems = await preflightFleet(await appServers(dir), '1.0.0', { exec: h.exec, api: h.api });
  assert.deepEqual(problems, ['10.0.0.3 runs 0.9.0, not 1.0.0 like the first server', '10.0.0.4:8000 does not answer']);
  // A second run after a partial one: servers already on the target are fine.
  h.running.set('10.0.0.3', '2.0.0');
  h.running.set('10.0.0.4', '1.0.0');
  await writeFile(path.join(dir, 'app-server-10.0.0.3', '.env'), 'BAUTA_VERSION=2.0.0\n');
  assert.deepEqual(await preflightFleet(await appServers(dir), '1.0.0', { exec: h.exec, api: h.api, to: '2.0.0' }), []);
  // The folder here must match the server: an out-of-date copy is reported.
  await writeFile(path.join(dir, 'app-server-10.0.0.4', '.env'), 'BAUTA_VERSION=0.8.0\n');
  assert.deepEqual(await preflightFleet(await appServers(dir), '1.0.0', { exec: h.exec, api: h.api, to: '2.0.0' }), [
    'app-server-10.0.0.4/.env says 0.8.0, not 1.0.0: copy it from the server first',
  ]);
});

test('one server at a time over SSH; a failure goes back and stops the rest', async () => {
  const dir = await deployment(['10.0.0.2', '10.0.0.3', '10.0.0.4']);
  const h = fakeHosts(
    dir,
    { '10.0.0.2': '1.0.0', '10.0.0.3': '1.0.0', '10.0.0.4': '1.0.0' },
    new Set(['10.0.0.3@2.0.0']),
  );
  const lines: string[] = [];
  const results = await upgradeFleet(
    await appServers(dir),
    { from: '1.0.0', to: '2.0.0' },
    { exec: h.exec, api: h.api, sshUser: 'deploy', readyTimeoutMs: 200, pollMs: 10, log: (l) => lines.push(l) },
  );
  assert.deepEqual(
    results.map((r) => `${r.ip} ${r.status}`),
    ['10.0.0.2 upgraded', '10.0.0.3 rolled_back', '10.0.0.4 skipped'],
  );
  assert.equal(h.running.get('10.0.0.2'), '2.0.0');
  assert.equal(h.running.get('10.0.0.3'), '1.0.0');
  assert.equal(h.running.get('10.0.0.4'), '1.0.0');
  const env = async (ip: string) => readFile(path.join(dir, `app-server-${ip}`, '.env'), 'utf8');
  assert.match(await env('10.0.0.2'), /^BAUTA_VERSION=2\.0\.0$/m);
  assert.match(await env('10.0.0.3'), /^BAUTA_VERSION=1\.0\.0$/m);
  assert.match(await env('10.0.0.4'), /^BAUTA_VERSION=1\.0\.0$/m);
  // Docker ran on each server through SSH, never on this one, and never on the skipped server.
  assert.ok(h.calls.every((c) => c.startsWith('ssh://deploy@10.0.0.2 ') || c.startsWith('ssh://deploy@10.0.0.3 ')));
  assert.ok(h.calls.some((c) => c.startsWith('ssh://deploy@10.0.0.2 docker compose up -d --no-deps bauta')));
  assert.equal(process.env.DOCKER_HOST, undefined, 'DOCKER_HOST is not left set');
  assert.ok(lines.some((l) => /10\.0\.0\.3: 2\.0\.0 did not start; back on 1\.0\.0/.test(l)));

  // Run again once fixed: the upgraded one is left alone, the others follow.
  const h2 = fakeHosts(dir, Object.fromEntries(h.running));
  const again = await upgradeFleet(
    await appServers(dir),
    { from: '2.0.0', to: '2.0.0' },
    { exec: h2.exec, api: h2.api, readyTimeoutMs: 200, pollMs: 10 },
  );
  assert.deepEqual(
    again.map((r) => `${r.ip} ${r.status} ${r.detail}`),
    ['10.0.0.2 upgraded already on 2.0.0', '10.0.0.3 upgraded ready on 2.0.0', '10.0.0.4 upgraded ready on 2.0.0'],
  );
  assert.ok(!h2.calls.some((c) => c.includes('10.0.0.2 ')), 'nothing ran on the server already upgraded');
});

test('an invalid SSH user is refused before anything runs', async () => {
  const dir = await deployment(['10.0.0.2']);
  const h = fakeHosts(dir, { '10.0.0.2': '1.0.0' });
  await assert.rejects(
    upgradeFleet(
      await appServers(dir),
      { from: '1.0.0', to: '2.0.0' },
      { exec: h.exec, api: h.api, sshUser: 'x -oProxyCommand=y' },
    ),
    /Invalid SSH user/,
  );
  assert.deepEqual(h.calls, []);
});
