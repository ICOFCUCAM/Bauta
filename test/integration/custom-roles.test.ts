import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import type { Server } from '../../src/server.js';
import { freshServer, newIp } from './helpers.js';

/** Custom roles (transformation plan, phase D2). */
let s: Server;
let service: string;
const PASSWORD = 'Custom-Roles-Passphrase-42';

before(async () => {
  s = await freshServer('bauta_test_custom_roles');
  service = await s.ctx.jwt.serviceKey;
});

after(async () => {
  await s?.close();
});

const call = (method: string, url: string, key: string | undefined, payload?: object) =>
  s.app.inject({ method: method as 'GET', url, payload, headers: key ? { apikey: key } : {}, remoteAddress: newIp() });
const json = (r: { body: string }) => JSON.parse(r.body);

test('a custom role from the permission list, assigned to a member, gives exactly its permissions', async () => {
  const bad = await call('POST', '/admin/v1/roles', service, { name: 'escalator', permissions: ['access:manage'] });
  assert.equal(bad.statusCode, 400);
  // sql:owner runs SQL as the database owner, which could change the members table: not for custom
  // roles. Nor functions:privileged, whose code gets the service key.
  for (const p of ['sql:owner', 'functions:privileged'])
    assert.equal(
      (await call('POST', '/admin/v1/roles', service, { name: 'sql_writer', permissions: [p] })).statusCode,
      400,
      p,
    );
  assert.equal(
    (await call('POST', '/admin/v1/roles', service, { name: 'admin', permissions: ['logs:read'] })).statusCode,
    400,
  );
  assert.equal(
    (await call('POST', '/admin/v1/roles', service, { name: 'x_ray', permissions: ['nope:read'] })).statusCode,
    400,
  );

  const made = await call('POST', '/admin/v1/roles', service, {
    name: 'support',
    description: 'Reads users and logs',
    permissions: ['project:read', 'users:read', 'logs:read'],
  });
  assert.equal(made.statusCode, 201, made.body);

  const inv = await call('POST', '/admin/v1/members', service, { email: 'sam@example.com', role: 'support' });
  assert.equal(inv.statusCode, 201, inv.body);
  const token = new URL(json(inv).invite_url).hash.split('token=')[1];
  assert.equal(
    (await call('POST', '/admin/v1/invites/accept', undefined, { token, name: 'Sam', password: PASSWORD })).statusCode,
    200,
  );
  const session = json(
    await call('POST', '/admin/v1/session', undefined, { email: 'sam@example.com', password: PASSWORD }),
  ).access_token;

  const me = json(await call('GET', '/admin/v1/me', session));
  assert.equal(me.member.role, 'support');
  assert.deepEqual([...me.permissions].sort(), ['logs:read', 'project:read', 'users:read']);
  assert.equal((await call('POST', '/admin/v1/sql', session, { query: 'select 1' })).statusCode, 403);

  // Changing the role changes what its members can do.
  assert.equal(
    (
      await call('PATCH', '/admin/v1/roles/support', service, {
        permissions: ['project:read', 'users:read', 'logs:read', 'sql:read'],
      })
    ).statusCode,
    200,
  );
  assert.ok(json(await call('GET', '/admin/v1/me', session)).permissions.includes('sql:read'));

  // Listed, and refused to delete while in use.
  const list = json(await call('GET', '/admin/v1/roles', session));
  assert.equal(list.roles[0].members, 1);
  assert.equal((await call('DELETE', '/admin/v1/roles/support', service)).statusCode, 409);
  const tokens = json(await call('GET', '/admin/v1/tokens', service));
  assert.ok(tokens.custom_roles.includes('support'));
  // A member can't make roles.
  assert.equal(
    (await call('POST', '/admin/v1/roles', session, { name: 'other', permissions: ['logs:read'] })).statusCode,
    403,
  );
});

test('an unknown role is refused, and a role nobody has can be deleted', async () => {
  assert.equal(
    (await call('POST', '/admin/v1/members', service, { email: 'z@example.com', role: 'ghost' })).statusCode,
    400,
  );
  await call('POST', '/admin/v1/roles', service, { name: 'temporary', permissions: ['metrics:read'] });
  assert.equal((await call('DELETE', '/admin/v1/roles/temporary', service)).statusCode, 204);
  assert.equal(
    (await call('POST', '/admin/v1/members', service, { email: 'z@example.com', role: 'temporary' })).statusCode,
    400,
  );
  await assert.rejects(s.ctx.db.query(`UPDATE bauta.admin_members SET role = 'ghost'`), /unknown role/);
});
