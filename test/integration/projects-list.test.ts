import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import Fastify from 'fastify';
import type { Server } from '../../src/server.js';
import { projectsRoutes, readRegistry } from '../../src/admin/projects.js';
import { VERSION } from '../../src/version.js';
import { freshServer, newIp } from './helpers.js';

/**
 * Projects and the project switcher (items 488/503): a project reads the deployment's project
 * list (mounted read-only by `bauta deploy add-project`), never anything of its siblings but their
 * public name, address and health.
 */
let s: Server;
let service: string;
let work: string;
let registry: string;

before(async () => {
  work = await mkdtemp(path.join(tmpdir(), 'bauta-projects-list-'));
  registry = path.join(work, 'projects.json');
  s = await freshServer('bauta_test_projects_list', {
    BAUTA_PROJECTS_REGISTRY: registry,
    API_EXTERNAL_URL: 'https://api.alpha.example',
  });
  service = await s.ctx.jwt.serviceKey;
});

after(async () => {
  await s?.close();
  await rm(work, { recursive: true, force: true });
});

const call = (url: string, key: string) =>
  s.app.inject({ method: 'GET', url, headers: { apikey: key }, remoteAddress: newIp() });

const writeList = (projects: unknown[], extra: object = {}) =>
  writeFile(
    registry,
    JSON.stringify({ format: 'bauta-projects/1', updated_at: '2026-12-01T10:00:00.000Z', projects, ...extra }),
  );

test('without a project list the server reports one project, and no error', async () => {
  const r = await call('/admin/v1/projects', service);
  assert.equal(r.statusCode, 200, r.body);
  assert.deepEqual(r.json(), { configured: false, error: null, updated_at: null, current: null, projects: [] });
  await writeFile(registry, '{not json');
  assert.equal((await call('/admin/v1/projects', service)).json().error, 'unreadable');
});

test('the list: this project marked, addresses rebuilt from the domain, odd entries skipped', async () => {
  await writeList([
    { name: 'alpha', domain: 'api.alpha.example', version: '1.0.0' },
    { name: 'beta', domain: 'api.beta.example', version: '1.0.0', studio_url: 'javascript:alert(1)' },
    { name: 'Bad Name', domain: 'x.example' },
    { name: 'gamma', domain: 'http://evil.example/path' },
    { name: 'beta', domain: 'api.dup.example' },
  ]);
  const r = await call('/admin/v1/projects', service);
  assert.equal(r.statusCode, 200, r.body);
  const body = r.json();
  assert.equal(body.configured, true);
  assert.equal(body.current, 'alpha');
  assert.deepEqual(
    body.projects.map((p: { name: string }) => p.name),
    ['alpha', 'beta'],
  );
  const [alpha, beta] = body.projects;
  assert.equal(alpha.current, true);
  assert.equal(alpha.status, 'up');
  assert.equal(alpha.version, VERSION);
  assert.equal(beta.current, false);
  assert.equal(beta.studio_url, 'https://api.beta.example/studio/', 'never a link the file supplies');
  assert.equal(beta.registered_version, '1.0.0');
  // api.beta.example does not exist: the sibling is reported as not reachable, quickly.
  assert.equal(beta.status, 'unreachable');
  assert.equal(beta.version, null);
});

test('the route is access-controlled: project:read, never anonymous', async () => {
  assert.equal(
    (await s.app.inject({ method: 'GET', url: '/admin/v1/projects', remoteAddress: newIp() })).statusCode,
    401,
  );
  const anon = await s.ctx.jwt.anonKey;
  assert.ok([401, 403].includes((await call('/admin/v1/projects', anon)).statusCode));
  const mk = async (scopes: string[]) => {
    const r = await s.app.inject({
      method: 'POST',
      url: '/admin/v1/tokens',
      headers: { apikey: service },
      payload: { name: `p-${scopes.join('-').replace(/:/g, '')}`, scopes },
      remoteAddress: newIp(),
    });
    assert.equal(r.statusCode, 201, r.body);
    return r.json().token as string;
  };
  assert.equal((await call('/admin/v1/projects', await mk(['data:read']))).statusCode, 403);
  assert.equal((await call('/admin/v1/projects', await mk(['project:read']))).statusCode, 200);
});

test('a running sibling is reported up with the version it serves, through its public health', async () => {
  await writeList([
    { name: 'alpha', domain: 'api.alpha.example', version: '1.0.0' },
    { name: 'beta', domain: 'api.beta.example', version: '0.9.0' },
  ]);
  const asked: string[] = [];
  // The sibling's public /health and /health/ready, answered by this test's server.
  const fetcher = (async (url: string) => {
    asked.push(url);
    const r = await s.app.inject({ method: 'GET', url: new URL(url).pathname, remoteAddress: newIp() });
    return new Response(r.body, { status: r.statusCode, headers: { 'content-type': 'application/json' } });
  }) as typeof fetch;
  const app = Fastify();
  projectsRoutes(app, s.ctx, fetcher);
  await app.ready();
  try {
    const r = await app.inject({ method: 'GET', url: '/admin/v1/projects', headers: { apikey: service } });
    assert.equal(r.statusCode, 200, r.body);
    const beta = r.json().projects.find((p: { name: string }) => p.name === 'beta');
    assert.equal(beta.status, 'up');
    assert.equal(beta.version, VERSION, 'the live version, not the one in the list');
    assert.equal(beta.registered_version, '0.9.0');
    assert.deepEqual(asked.sort(), ['https://api.beta.example/health', 'https://api.beta.example/health/ready']);
    assert.ok(!asked.some((u) => u.includes('alpha')), 'this project is not probed');
    // Answers are cached for a while: no new probe.
    await app.inject({ method: 'GET', url: '/admin/v1/projects', headers: { apikey: service } });
    assert.equal(asked.length, 2);
  } finally {
    await app.close();
  }
});

test('readRegistry keeps only the generated fields', async () => {
  await writeList([{ name: 'alpha', domain: 'API.ALPHA.EXAMPLE', version: '<script>', secret: 'x' }]);
  const r = await readRegistry(registry);
  assert.ok(r.configured);
  assert.deepEqual(r.projects, [{ name: 'alpha', domain: 'api.alpha.example', version: null }]);
  await writeList([], { format: 'other/1' });
  assert.equal((await readRegistry(registry)).configured, false);
});
