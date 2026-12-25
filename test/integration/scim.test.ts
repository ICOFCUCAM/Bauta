import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import type { Server } from '../../src/server.js';
import { parseFilter } from '../../src/admin/scim.js';
import { freshServer, newIp } from './helpers.js';

// M6.15: SCIM 2.0 provisioning of users and Studio members, with group → role mappings.
let s: Server;
let service: string;
let usersToken: string;
let membersToken: string;

before(async () => {
  s = await freshServer('bauta_test_scim');
  service = await s.ctx.jwt.serviceKey;
  const make = async (target: string) => {
    const r = await admin('POST', '/admin/v1/scim/tokens', { name: `Okta ${target}`, target });
    assert.equal(r.statusCode, 201, r.body);
    assert.match(r.json().token, /^bauta_scim_/);
    return r.json().token as string;
  };
  usersToken = await make('users');
  membersToken = await make('members');
});

after(async () => {
  await s.close();
});

const admin = (method: 'GET' | 'POST' | 'PUT' | 'DELETE', url: string, payload?: unknown) =>
  s.app.inject({
    method,
    url,
    headers: { apikey: service },
    remoteAddress: newIp(),
    ...(payload === undefined ? {} : { payload: payload as object }),
  });

const scim = (token: string, method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE', url: string, payload?: unknown) =>
  s.app.inject({
    method,
    url,
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/scim+json' },
    remoteAddress: newIp(),
    ...(payload === undefined ? {} : { payload: JSON.stringify(payload) }),
  });

const PATCH = 'urn:ietf:params:scim:api:messages:2.0:PatchOp';

test('filters: only "attribute eq value" on known attributes', () => {
  assert.deepEqual(parseFilter('userName eq "a@b.c"', ['userName']), { attr: 'userName', value: 'a@b.c' });
  assert.deepEqual(parseFilter('USERNAME EQ "x\\"y"', ['userName']), { attr: 'userName', value: 'x"y' });
  assert.equal(parseFilter(undefined, ['userName']), null);
  assert.throws(() => parseFilter('userName co "a"', ['userName']), /eq/);
  assert.throws(() => parseFilter('password eq "a"', ['userName']), /not supported/);
});

test('tokens: each base takes only its own, and a revoked token stops working', async () => {
  assert.equal((await scim('nope', 'GET', '/scim/v2/Users')).statusCode, 401);
  const wrong = await scim(membersToken, 'GET', '/scim/v2/Users');
  assert.equal(wrong.statusCode, 403);
  assert.match(wrong.headers['content-type'] as string, /application\/scim\+json/);
  assert.equal(wrong.json().schemas[0], 'urn:ietf:params:scim:api:messages:2.0:Error');
  assert.equal((await scim(usersToken, 'GET', '/admin/scim/v2/Users')).statusCode, 403);
  // An admin token can't be used as a SCIM token, nor the reverse.
  assert.equal(
    (await s.app.inject({ method: 'GET', url: '/scim/v2/Users', headers: { authorization: `Bearer ${service}` } }))
      .statusCode,
    401,
  );
  const spc = await scim(usersToken, 'GET', '/scim/v2/ServiceProviderConfig');
  assert.equal(spc.json().patch.supported, true);
  assert.equal((await scim(usersToken, 'GET', '/scim/v2/ResourceTypes')).json().totalResults, 2);

  const extra = (await admin('POST', '/admin/v1/scim/tokens', { name: 'temp', target: 'users' })).json();
  assert.equal((await scim(extra.token, 'GET', '/scim/v2/Users')).statusCode, 200);
  const list = (await admin('GET', '/admin/v1/scim/tokens')).json();
  assert.ok(list.some((t: { id: string }) => t.id === extra.id));
  assert.ok(list.every((t: Record<string, unknown>) => !('token' in t) && !('token_hash' in t)));
  assert.equal((await admin('DELETE', `/admin/v1/scim/tokens/${extra.id}`)).statusCode, 204);
  assert.equal((await scim(extra.token, 'GET', '/scim/v2/Users')).statusCode, 401);
  assert.equal((await admin('POST', '/admin/v1/scim/tokens', { name: 'x', target: 'everyone' })).statusCode, 400);
});

test('users: create, find, update, deactivate (sessions end), groups in app_metadata, delete', async () => {
  const created = await scim(usersToken, 'POST', '/scim/v2/Users', {
    schemas: ['urn:ietf:params:scim:schemas:core:2.0:User'],
    userName: 'Ada@Example.com',
    externalId: 'okta-ada',
    name: { givenName: 'Ada', familyName: 'Lovelace' },
    emails: [{ value: 'ada@example.com', primary: true }],
    active: true,
  });
  assert.equal(created.statusCode, 201, created.body);
  const ada = created.json();
  assert.equal(ada.userName, 'ada@example.com');
  assert.equal(ada.externalId, 'okta-ada');
  assert.equal(ada.name.formatted, 'Ada Lovelace'); // derived from the given and family names
  assert.match(ada.meta.location, new RegExp(`/scim/v2/Users/${ada.id}$`));
  // A second create of the same person is a uniqueness conflict.
  const dup = await scim(usersToken, 'POST', '/scim/v2/Users', { userName: 'ada@example.com' });
  assert.equal(dup.statusCode, 409);
  assert.equal(dup.json().scimType, 'uniqueness');
  assert.equal((await scim(usersToken, 'POST', '/scim/v2/Users', { userName: 'not an email' })).statusCode, 400);

  // Identity providers find accounts by userName or externalId.
  for (const f of ['userName eq "ADA@example.com"', 'externalId eq "okta-ada"']) {
    const r = (await scim(usersToken, 'GET', `/scim/v2/Users?filter=${encodeURIComponent(f)}`)).json();
    assert.equal(r.totalResults, 1, f);
    assert.equal(r.Resources[0].id, ada.id);
  }
  assert.equal(
    (await scim(usersToken, 'GET', `/scim/v2/Users?filter=${encodeURIComponent('userName eq "x@y.z"')}`)).json()
      .totalResults,
    0,
  );

  // The user can sign in by OTP or SSO; give them a session to see it end.
  await s.ctx.db.query(
    `INSERT INTO auth.refresh_tokens (user_id, token_hash, family, expires_at) VALUES ($1, 'h-ada', gen_random_uuid(), now() + interval '1 day')`,
    [ada.id],
  );
  const patched = await scim(usersToken, 'PATCH', `/scim/v2/Users/${ada.id}`, {
    schemas: [PATCH],
    Operations: [
      { op: 'replace', path: 'name.givenName', value: 'Augusta' },
      { op: 'replace', value: { active: 'False' } },
    ],
  });
  assert.equal(patched.statusCode, 200, patched.body);
  assert.equal(patched.json().active, false);
  assert.equal(patched.json().name.givenName, 'Augusta');
  const u = (await s.ctx.db.query(`SELECT banned_until, user_metadata FROM auth.users WHERE id = $1`, [ada.id]))
    .rows[0];
  assert.equal(String(u.banned_until), 'Infinity');
  const t = await s.ctx.db.query(`SELECT revoked FROM auth.refresh_tokens WHERE user_id = $1`, [ada.id]);
  assert.ok(t.rows.length && t.rows.every((r) => r.revoked), 'sessions ended');
  // Activating lifts only SCIM's ban, never one an administrator set for a while.
  await scim(usersToken, 'PATCH', `/scim/v2/Users/${ada.id}`, {
    Operations: [{ op: 'replace', path: 'active', value: true }],
  });
  assert.equal(
    (await s.ctx.db.query(`SELECT banned_until FROM auth.users WHERE id = $1`, [ada.id])).rows[0].banned_until,
    null,
  );
  await s.ctx.db.query(`UPDATE auth.users SET banned_until = now() + interval '1 day' WHERE id = $1`, [ada.id]);
  await scim(usersToken, 'PUT', `/scim/v2/Users/${ada.id}`, {
    userName: 'ada@example.com',
    name: { givenName: 'Ada' },
  });
  assert.notEqual(
    (await s.ctx.db.query(`SELECT banned_until FROM auth.users WHERE id = $1`, [ada.id])).rows[0].banned_until,
    null,
  );
  await s.ctx.db.query(`UPDATE auth.users SET banned_until = NULL WHERE id = $1`, [ada.id]);
  assert.equal(
    (
      await scim(usersToken, 'PATCH', `/scim/v2/Users/${ada.id}`, {
        Operations: [{ op: 'replace', path: 'password', value: 'x' }],
      })
    ).statusCode,
    400,
  );

  // Groups: their names reach app_metadata.groups, so RLS can use them.
  const bob = (await scim(usersToken, 'POST', '/scim/v2/Users', { userName: 'bob@example.com' })).json();
  const eng = await scim(usersToken, 'POST', '/scim/v2/Groups', {
    displayName: 'Engineering',
    members: [{ value: ada.id }],
  });
  assert.equal(eng.statusCode, 201, eng.body);
  const gid = eng.json().id;
  await scim(usersToken, 'PATCH', `/scim/v2/Groups/${gid}`, {
    schemas: [PATCH],
    Operations: [{ op: 'add', path: 'members', value: [{ value: bob.id }] }],
  });
  const meta = async (id: string) =>
    (await s.ctx.db.query(`SELECT app_metadata FROM auth.users WHERE id = $1`, [id])).rows[0].app_metadata;
  assert.deepEqual((await meta(ada.id)).groups, ['Engineering']);
  assert.deepEqual((await meta(bob.id)).groups, ['Engineering']);
  assert.equal((await meta(bob.id)).provider, 'scim');
  const g = (await scim(usersToken, 'GET', `/scim/v2/Groups/${gid}`)).json();
  assert.deepEqual(
    g.members.map((m: { display: string }) => m.display),
    ['ada@example.com', 'bob@example.com'],
  );
  assert.deepEqual(
    (await scim(usersToken, 'GET', `/scim/v2/Users/${ada.id}`))
      .json()
      .groups.map((x: { display: string }) => x.display),
    ['Engineering'],
  );
  // Remove one (the filtered path Entra ID sends), then rename the group.
  await scim(usersToken, 'PATCH', `/scim/v2/Groups/${gid}`, {
    Operations: [{ op: 'remove', path: `members[value eq "${ada.id}"]` }],
  });
  await scim(usersToken, 'PATCH', `/scim/v2/Groups/${gid}`, {
    Operations: [{ op: 'replace', path: 'displayName', value: 'Eng' }],
  });
  assert.deepEqual((await meta(ada.id)).groups, []);
  assert.deepEqual((await meta(bob.id)).groups, ['Eng']);
  assert.equal(
    (
      await scim(usersToken, 'PATCH', `/scim/v2/Groups/${gid}`, {
        Operations: [{ op: 'add', path: 'members', value: [{ value: '00000000-0000-4000-8000-000000000000' }] }],
      })
    ).statusCode,
    400,
  );
  assert.equal(
    (await scim(usersToken, 'GET', `/scim/v2/Groups?filter=${encodeURIComponent('displayName eq "Eng"')}`)).json()
      .totalResults,
    1,
  );
  // Groups of one base are not visible from the other.
  assert.equal((await scim(membersToken, 'GET', `/admin/scim/v2/Groups/${gid}`)).statusCode, 404);
  assert.equal((await scim(usersToken, 'DELETE', `/scim/v2/Groups/${gid}`)).statusCode, 204);
  assert.deepEqual((await meta(bob.id)).groups, []);

  // Paging.
  const p = (await scim(usersToken, 'GET', '/scim/v2/Users?startIndex=2&count=1')).json();
  assert.equal(p.totalResults, 2);
  assert.equal(p.itemsPerPage, 1);
  assert.equal(p.startIndex, 2);

  assert.equal((await scim(usersToken, 'DELETE', `/scim/v2/Users/${bob.id}`)).statusCode, 204);
  assert.equal((await scim(usersToken, 'GET', `/scim/v2/Users/${bob.id}`)).statusCode, 404);
  assert.equal(
    (await s.ctx.db.query(`SELECT count(*)::int AS n FROM auth.users WHERE id = $1`, [bob.id])).rows[0].n,
    0,
  );
  const audited = await s.ctx.db.query(
    `SELECT action FROM bauta.audit_log WHERE action LIKE 'scim.users.%' ORDER BY id`,
  );
  assert.ok(audited.rows.some((r) => r.action === 'scim.users.create'));
  assert.ok(audited.rows.some((r) => r.action === 'scim.users.delete'));
});

test('members: groups map to roles set in Studio; owners are never touched', async () => {
  // Owners can't be made by a mapping.
  assert.equal(
    (await admin('PUT', '/admin/v1/scim/role-mappings', { mappings: [{ group_name: 'Admins', role: 'owner' }] }))
      .statusCode,
    400,
  );
  const set = await admin('PUT', '/admin/v1/scim/role-mappings', {
    mappings: [
      { group_name: 'Platform', role: 'admin', precedence: 10 },
      { group_name: 'Engineers', role: 'developer', precedence: 50 },
      { group_name: '*', role: 'read_only' },
    ],
  });
  assert.equal(set.statusCode, 200, set.body);

  const cy = await scim(membersToken, 'POST', '/admin/scim/v2/Users', {
    userName: 'cy@example.com',
    displayName: 'Cy',
  });
  assert.equal(cy.statusCode, 201, cy.body);
  const id = cy.json().id;
  assert.deepEqual(cy.json().roles, [{ value: 'read_only', primary: true }]);
  const row = async () =>
    (await s.ctx.db.query(`SELECT role, status, invited_by FROM bauta.admin_members WHERE id = $1`, [id])).rows[0];
  assert.deepEqual(await row(), { role: 'read_only', status: 'invited', invited_by: 'scim' });

  // Joining groups: the lowest precedence wins.
  const engineers = (
    await scim(membersToken, 'POST', '/admin/scim/v2/Groups', { displayName: 'Engineers', members: [{ value: id }] })
  ).json();
  assert.equal((await row()).role, 'developer');
  const platform = (
    await scim(membersToken, 'POST', '/admin/scim/v2/Groups', { displayName: 'Platform', members: [{ value: id }] })
  ).json();
  assert.equal((await row()).role, 'admin');
  // A session ends when the role changes.
  await s.ctx.db.query(`UPDATE bauta.admin_members SET status = 'active', sso_subject = 'okta|cy' WHERE id = $1`, [id]);
  await s.ctx.db.query(
    `INSERT INTO bauta.admin_sessions (member_id, token_hash, expires_at) VALUES ($1, 'cy-session', now() + interval '1 hour')`,
    [id],
  );
  await scim(membersToken, 'DELETE', `/admin/scim/v2/Groups/${platform.id}`);
  assert.equal((await row()).role, 'developer');
  const sess = await s.ctx.db.query(`SELECT revoked_at FROM bauta.admin_sessions WHERE member_id = $1`, [id]);
  assert.ok(
    sess.rows.every((r) => r.revoked_at),
    'the old session ended',
  );

  // Changing the mappings in Studio applies at once.
  await admin('PUT', '/admin/v1/scim/role-mappings', { mappings: [{ group_name: 'Engineers', role: 'security' }] });
  assert.equal((await row()).role, 'security');
  const view = (await admin('GET', '/admin/v1/scim/role-mappings')).json();
  assert.deepEqual(view.groups, [{ display_name: 'Engineers', members: 1 }]);
  assert.ok(!view.roles.includes('owner'));

  // Deactivating disables the member; activating again restores them.
  await scim(membersToken, 'PATCH', `/admin/scim/v2/Users/${id}`, {
    Operations: [{ op: 'replace', path: 'active', value: false }],
  });
  assert.equal((await row()).status, 'disabled');
  await scim(membersToken, 'PATCH', `/admin/scim/v2/Users/${id}`, {
    Operations: [{ op: 'replace', path: 'active', value: true }],
  });
  assert.equal((await row()).status, 'active');
  // A member provisioned and deactivated before signing in can be disabled too.
  const dee = (
    await scim(membersToken, 'POST', '/admin/scim/v2/Users', { userName: 'dee@example.com', active: true })
  ).json();
  const off = await scim(membersToken, 'PATCH', `/admin/scim/v2/Users/${dee.id}`, {
    Operations: [{ op: 'replace', path: 'active', value: false }],
  });
  assert.equal(off.statusCode, 200, off.body);
  assert.equal(off.json().active, false);

  // An owner can be seen but never changed, removed or moved by a group.
  const owner = (
    await s.ctx.db.query(
      `INSERT INTO bauta.admin_members (email, role, status, invited_by, sso_subject) VALUES ('own@example.com', 'owner', 'active', 'test', 'okta|own') RETURNING id`,
    )
  ).rows[0].id;
  assert.equal((await scim(membersToken, 'GET', `/admin/scim/v2/Users/${owner}`)).json().roles[0].value, 'owner');
  for (const r of [
    await scim(membersToken, 'PATCH', `/admin/scim/v2/Users/${owner}`, {
      Operations: [{ op: 'replace', path: 'active', value: false }],
    }),
    await scim(membersToken, 'DELETE', `/admin/scim/v2/Users/${owner}`),
  ])
    assert.equal(r.statusCode, 403, r.body);
  await scim(membersToken, 'PATCH', `/admin/scim/v2/Groups/${engineers.id}`, {
    Operations: [{ op: 'add', path: 'members', value: [{ value: owner }] }],
  });
  assert.deepEqual(
    (await s.ctx.db.query(`SELECT role, status FROM bauta.admin_members WHERE id = $1`, [owner])).rows[0],
    { role: 'owner', status: 'active' },
  );

  // Removing a member ends their sessions and deletes them.
  assert.equal((await scim(membersToken, 'DELETE', `/admin/scim/v2/Users/${id}`)).statusCode, 204);
  assert.equal(
    (await s.ctx.db.query(`SELECT count(*)::int AS n FROM bauta.admin_members WHERE id = $1`, [id])).rows[0].n,
    0,
  );
});
