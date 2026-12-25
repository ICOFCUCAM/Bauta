import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import type { Server } from '../../src/server.js';
import { recordStartup } from '../../src/admin/deployments.js';
import { VERSION } from '../../src/version.js';
import { freshServer, newIp } from './helpers.js';

/** Deployment history and named environments (M4.6). */
const DB = 'bauta_test_deployments';
let s: Server;
let anon: string;
let service: string;

before(async () => {
  s = await freshServer(DB);
  anon = await s.ctx.jwt.anonKey;
  service = await s.ctx.jwt.serviceKey;
});

after(async () => {
  await s.close();
});

const req = (method: 'GET' | 'POST' | 'PATCH', url: string, payload?: unknown, key = service) =>
  s.app.inject({ method, url, headers: { apikey: key }, payload: payload as string, remoteAddress: newIp() });

type Dep = { id: string; version: string; source: string; status: string; detail: Record<string, unknown> };
const list = async () =>
  (await req('GET', '/admin/v1/deployments')).json() as { current: { version: string }; deployments: Dep[] };

test('a server start on a new version is recorded once, however often it starts', async () => {
  let d = await list();
  assert.equal(d.current.version, VERSION);
  const starts = () => d.deployments.filter((x) => x.source === 'startup');
  assert.equal(starts().length, 1);
  assert.equal(starts()[0].version, VERSION);
  assert.equal(starts()[0].status, 'succeeded');
  // A second server (or a restart) on the same version adds nothing.
  await Promise.all([recordStartup(s.ctx, 'other-node'), recordStartup(s.ctx, 'third-node')]);
  d = await list();
  assert.equal(starts().length, 1);
});

test('a deployer reports a deployment, then finishes it; bad reports are refused', async () => {
  const r = await req('POST', '/admin/v1/deployments', {
    version: '0.27.0',
    release: '0.27.0+build.12',
    status: 'running',
    detail: { build: 'https://ci.example.com/builds/12', commit: 'abc123' },
  });
  assert.equal(r.statusCode, 201, r.body);
  const id = r.json().id;
  let d = (await list()).deployments.find((x) => x.id === id)!;
  assert.equal(d.status, 'running');
  assert.equal(d.source, 'external');

  const done = await req('POST', '/admin/v1/deployments', { id, status: 'succeeded', detail: { checks: 'passed' } });
  assert.equal(done.statusCode, 200, done.body);
  d = (await list()).deployments.find((x) => x.id === id)!;
  assert.equal(d.status, 'succeeded');
  assert.deepEqual(d.detail, { build: 'https://ci.example.com/builds/12', commit: 'abc123', checks: 'passed' });

  assert.equal((await req('POST', '/admin/v1/deployments', { version: '1', status: 'done' })).statusCode, 400);
  assert.equal((await req('POST', '/admin/v1/deployments', { status: 'succeeded' })).statusCode, 400);
  assert.equal(
    (await req('POST', '/admin/v1/deployments', { version: '1', status: 'failed', detail: { x: 'y'.repeat(20_000) } }))
      .statusCode,
    400,
  );
  assert.equal(
    (await req('POST', '/admin/v1/deployments', { version: '1', status: 'failed', source: 'startup' })).statusCode,
    400,
    'only the server records its own starts',
  );
  // A start the server recorded cannot be rewritten.
  const start = (await list()).deployments.find((x) => x.source === 'startup')!;
  assert.equal((await req('POST', '/admin/v1/deployments', { id: start.id, status: 'failed' })).statusCode, 404);

  // Recorded in the audit log.
  const audit = await s.ctx.db.query(
    `SELECT action FROM bauta.audit_log WHERE action IN ('deployment.record', 'deployment.update') ORDER BY id`,
  );
  assert.deepEqual(
    audit.rows.map((x) => x.action),
    ['deployment.record', 'deployment.update'],
  );
});

test('environments: this project, and linked projects labelled with the environment they serve', async () => {
  let e = (await req('GET', '/admin/v1/environments')).json();
  assert.equal(e.current.name, s.ctx.cfg.env);
  assert.equal(e.environments.length, 1);

  const p = await s.ctx.db.query(
    `INSERT INTO bauta.org_projects (name, url, client_id, secret_hash, redirect_uri, created_by)
     VALUES ('Shop (staging)', 'https://staging.example.com', 'env-test', 'x', 'https://staging.example.com/cb', 'test')
     RETURNING id`,
  );
  const id = p.rows[0].id;
  assert.equal((await req('PATCH', `/admin/v1/org/projects/${id}`, { environment: 'Staging!' })).statusCode, 400);
  assert.equal((await req('PATCH', `/admin/v1/org/projects/${id}`, { environment: 'staging' })).statusCode, 200);
  e = (await req('GET', '/admin/v1/environments')).json();
  const staging = e.environments.find((x: { name: string }) => x.name === 'staging');
  assert.equal(staging.url, 'https://staging.example.com');
  assert.equal(staging.project, 'Shop (staging)');
  assert.equal(staging.current, false);
  // Unlabelled again: gone from the selector.
  await req('PATCH', `/admin/v1/org/projects/${id}`, { environment: null });
  assert.equal((await req('GET', '/admin/v1/environments')).json().environments.length, 1);
});

test('reading needs project:read; recording needs more than an anon key', async () => {
  assert.equal((await req('GET', '/admin/v1/deployments', undefined, anon)).statusCode, 403);
  assert.equal((await req('GET', '/admin/v1/environments', undefined, anon)).statusCode, 403);
  assert.equal((await req('POST', '/admin/v1/deployments', { version: '9', status: 'failed' }, anon)).statusCode, 403);
});
