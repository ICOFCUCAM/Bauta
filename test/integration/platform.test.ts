import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import type { Server } from '../../src/server.js';
import { freshServer, newIp } from './helpers.js';

let s: Server;
let service: string;

before(async () => {
  s = await freshServer('stopalava_test_platform', { SENTINEL_RATE_LIMIT_PER_MIN: '50' });
  service = await s.ctx.jwt.serviceKey;
});

after(async () => {
  await s.close();
  delete process.env.SENTINEL_RATE_LIMIT_PER_MIN;
});

test('OpenAPI document is valid 3.1 and documents every route', async () => {
  const r = await s.app.inject({ url: '/openapi.json', remoteAddress: newIp() });
  assert.equal(r.statusCode, 200);
  const spec = r.json();
  assert.equal(spec.openapi, '3.1.0');

  // Translate Fastify routes (/a/:id, /b/*) into OpenAPI paths (/a/{id}, /b/{path}).
  const toOpenApi = (url: string) => url.replace(/:([A-Za-z_]+)/g, '{$1}').replace(/\/\*$/, '/{path}');
  const undocumented = s.routes
    .map((r) => r.split(' '))
    .filter(([method]) => method !== 'OPTIONS')
    .filter(([method, url]) => {
      const item = spec.paths[toOpenApi(url)];
      // Fastify adds HEAD for every GET automatically; a documented GET covers it.
      if (method === 'HEAD' && item?.get) return false;
      return !item?.[method.toLowerCase()];
    })
    .map((r) => r.join(' '));
  assert.deepEqual(undocumented, [], 'add these routes to src/openapi.ts');

  // Every $ref must resolve.
  const refs = JSON.stringify(spec).match(/"#\/components\/[^"]+"/g) ?? [];
  for (const ref of new Set(refs)) {
    const parts = ref.slice(3, -1).split('/');
    let node = spec;
    for (const p of parts) node = node?.[p];
    assert.ok(node, `unresolved ${ref}`);
  }
});

test('responses carry standard rate-limit headers and an accurate Retry-After', async () => {
  const ip = newIp();
  const first = await s.app.inject({ url: '/health', remoteAddress: ip });
  assert.equal(first.headers['ratelimit-limit'], '50');
  assert.equal(first.headers['ratelimit-remaining'], '49');
  const reset = Number(first.headers['ratelimit-reset']);
  assert.ok(reset >= 1 && reset <= 60);

  let last = first;
  for (let i = 0; i < 50; i++) last = await s.app.inject({ url: '/health', remoteAddress: ip });
  assert.equal(last.statusCode, 429);
  assert.equal(last.headers['ratelimit-remaining'], '0');
  const retry = Number(last.headers['retry-after']);
  assert.ok(retry >= 1 && retry <= 60, `retry-after ${retry}`);
});

test('admin actions are recorded in an append-only audit log', async () => {
  const admin = { apikey: service };
  const created = await s.app.inject({
    method: 'POST',
    url: '/auth/v1/admin/users',
    remoteAddress: newIp(),
    headers: admin,
    payload: { email: 'ivy@example.com', password: 'a sufficiently long passphrase' },
  });
  const id = created.json().id;
  await s.app.inject({
    method: 'PUT',
    url: `/auth/v1/admin/users/${id}`,
    remoteAddress: newIp(),
    headers: { ...admin, 'x-request-id': 'audit-test-0001' },
    payload: { ban_duration: 60 },
  });
  await s.app.inject({
    method: 'POST',
    url: '/sentinel/v1/blocks',
    remoteAddress: newIp(),
    headers: admin,
    payload: { ip: '203.0.113.9', reason: 'abuse' },
  });
  await s.app.inject({
    method: 'DELETE',
    url: '/sentinel/v1/blocks/203.0.113.9',
    remoteAddress: newIp(),
    headers: admin,
  });
  await s.app.inject({
    method: 'POST',
    url: '/storage/v1/bucket',
    remoteAddress: newIp(),
    headers: admin,
    payload: { id: 'audited' },
  });

  const log = await s.app.inject({ url: '/sentinel/v1/audit-log', remoteAddress: newIp(), headers: admin });
  const actions = log.json().map((e: { action: string }) => e.action);
  assert.deepEqual(actions, ['bucket.create', 'sentinel.unblock', 'sentinel.block', 'user.ban', 'user.create']);

  const ban = log.json().find((e: { action: string }) => e.action === 'user.ban');
  assert.equal(ban.target, id);
  assert.equal(ban.actor, 'service_role');
  assert.equal(ban.request_id, 'audit-test-0001');

  const filtered = await s.app.inject({
    url: '/sentinel/v1/audit-log?action=user.create',
    remoteAddress: newIp(),
    headers: admin,
  });
  assert.equal(filtered.json().length, 1);

  await assert.rejects(s.ctx.db.query(`DELETE FROM stopalava.audit_log`), /append-only/);
  await assert.rejects(s.ctx.db.query(`UPDATE stopalava.audit_log SET actor = 'x'`), /append-only/);
});
