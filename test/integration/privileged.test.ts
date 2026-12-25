import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import type { Server } from '../../src/server.js';
import type { Mailer } from '../../src/auth/mailer.js';
import { freshServer, newIp } from './helpers.js';

/** Privileged access (transformation plan, phase B): approvals, just-in-time elevation, break-glass. */
let s: Server;
let service: string;
const PASSWORD = 'Privileged-Access-Passphrase-42';
type M = { id: string; session: string };
let owner: M;
let admin: M;
let dev: M;
let target: M;

const call = (method: string, url: string, key?: string, payload?: object, headers: Record<string, string> = {}) =>
  s.app.inject({
    method: method as 'GET',
    url,
    payload,
    headers: { ...(key ? { apikey: key } : {}), ...headers },
    remoteAddress: newIp(),
  });
const json = (r: { body: string }) => JSON.parse(r.body);

async function join(email: string, role: string): Promise<M> {
  const inv = await call('POST', '/admin/v1/members', service, { email, role });
  assert.equal(inv.statusCode, 201, inv.body);
  const token = new URL(json(inv).invite_url).hash.split('token=')[1];
  const acc = await call('POST', '/admin/v1/invites/accept', undefined, { token, name: role, password: PASSWORD });
  assert.equal(acc.statusCode, 200, acc.body);
  const r = await call('POST', '/admin/v1/session', undefined, { email, password: PASSWORD });
  assert.equal(r.statusCode, 200, r.body);
  return { id: json(inv).id, session: json(r).access_token };
}

before(async () => {
  s = await freshServer('bauta_test_privileged');
  service = await s.ctx.jwt.serviceKey;
  owner = await join('owner@example.com', 'owner');
  admin = await join('admin@example.com', 'admin');
  dev = await join('dev@example.com', 'developer');
  target = await join('target@example.com', 'read_only');
});

after(async () => {
  await s?.close();
});

const PATCH_MEMBER = { method: 'PATCH', route: '/admin/v1/members/:id' };
const audited = async (action: string) =>
  Number((await s.ctx.db.query(`SELECT count(*) AS n FROM bauta.audit_log WHERE action = $1`, [action])).rows[0].n);

test('protecting an operation: it then needs another member’s approval, used once on the exact path', async () => {
  const pol = await call('GET', '/admin/v1/privileged/policy', owner.session);
  assert.equal(pol.statusCode, 200, pol.body);
  assert.equal(json(pol).approvers, 2);
  assert.ok(json(pol).operations.length >= 15);

  const set = await call('PUT', '/admin/v1/privileged/policy', owner.session, { operations: [PATCH_MEMBER] });
  assert.equal(set.statusCode, 200, set.body);
  assert.ok(
    json(set).operations.find((o: { route: string; protected: boolean }) => o.route === PATCH_MEMBER.route).protected,
  );

  const path = `/admin/v1/members/${target.id}`;
  const refused = await call('PATCH', path, owner.session, { role: 'developer' });
  assert.equal(refused.statusCode, 428, refused.body);
  assert.match(refused.body, /approval/);

  // A reason is required; the request is for one concrete path.
  assert.equal(
    (
      await call('POST', '/admin/v1/privileged/requests', owner.session, {
        kind: 'approval',
        ...PATCH_MEMBER,
        path,
        reason: 'x',
      })
    ).statusCode,
    400,
  );
  assert.equal(
    (
      await call('POST', '/admin/v1/privileged/requests', owner.session, {
        kind: 'approval',
        ...PATCH_MEMBER,
        path: '/admin/v1/members',
        reason: 'Promote the new analyst',
      })
    ).statusCode,
    400,
  );
  const ask = await call('POST', '/admin/v1/privileged/requests', owner.session, {
    kind: 'approval',
    ...PATCH_MEMBER,
    path,
    reason: 'Promote the new analyst to developer',
  });
  assert.equal(ask.statusCode, 201, ask.body);
  const id = json(ask).id;

  // Not by oneself, not by someone without access:manage.
  assert.equal((await call('POST', `/admin/v1/privileged/requests/${id}/approve`, owner.session)).statusCode, 403);
  assert.equal((await call('POST', `/admin/v1/privileged/requests/${id}/approve`, dev.session)).statusCode, 403);
  const ok = await call('POST', `/admin/v1/privileged/requests/${id}/approve`, admin.session, { note: 'Agreed' });
  assert.equal(ok.statusCode, 200, ok.body);
  assert.equal(json(ok).status, 'approved');

  // Someone else can't use it; the requester can, once.
  assert.equal(
    (await call('PATCH', path, admin.session, { role: 'developer' }, { 'x-bauta-approval': id })).statusCode,
    428,
  );
  const done = await call('PATCH', path, owner.session, { role: 'developer' }, { 'x-bauta-approval': id });
  assert.equal(done.statusCode, 200, done.body);
  assert.equal(
    (await call('PATCH', path, owner.session, { role: 'read_only' }, { 'x-bauta-approval': id })).statusCode,
    428,
  );
  assert.equal(await audited('privileged.approval_used'), 1);
});

test('the service key needs a break-glass for a protected operation; it alerts every owner', async () => {
  const path = `/admin/v1/members/${target.id}`;
  const refused = await call('PATCH', path, service, { role: 'read_only' });
  assert.equal(refused.statusCode, 428);
  assert.match(refused.body, /break-glass/);

  // Developers can't break the glass.
  assert.equal(
    (await call('POST', '/admin/v1/privileged/break-glass', dev.session, { reason: 'I want to do it now' })).statusCode,
    403,
  );
  const outbox = (s.ctx.auth.mailer as Mailer & { outbox: { to: string; subject: string; text: string }[] }).outbox;
  const before = outbox.length;
  const glass = await call('POST', '/admin/v1/privileged/break-glass', service, {
    reason: 'Locked out during an incident',
    minutes: 5,
  });
  assert.equal(glass.statusCode, 201, glass.body);
  assert.ok(
    outbox
      .slice(before)
      .some((m) => m.to === 'owner@example.com' && /break-glass/.test(m.subject) && m.text.includes('Locked out')),
  );
  assert.equal((await call('PATCH', path, service, { role: 'read_only' })).statusCode, 200);
  assert.equal(await audited('privileged.break_glass_started'), 1);
  assert.equal(await audited('privileged.break_glass_used'), 1);

  // Ended early, it no longer opens anything.
  assert.equal((await call('POST', `/admin/v1/privileged/requests/${json(glass).id}/end`, service)).statusCode, 200);
  assert.equal((await call('PATCH', path, service, { role: 'developer' })).statusCode, 428);
});

test('just-in-time elevation: a role for a while, approved by someone else, and it ends', async () => {
  assert.equal((await call('GET', '/admin/v1/members', dev.session)).statusCode, 403);
  const ask = await call('POST', '/admin/v1/privileged/requests', dev.session, {
    kind: 'elevation',
    role: 'admin',
    minutes: 30,
    reason: 'Rotate the on-call rota tonight',
  });
  assert.equal(ask.statusCode, 201, ask.body);
  assert.equal((await call('POST', '/admin/v1/privileged/requests/x/approve', admin.session)).statusCode, 400);
  const ok = await call('POST', `/admin/v1/privileged/requests/${json(ask).id}/approve`, admin.session);
  assert.equal(ok.statusCode, 200, ok.body);
  assert.equal(json(ok).status, 'active');

  assert.equal((await call('GET', '/admin/v1/members', dev.session)).statusCode, 200);
  const me = json(await call('GET', '/admin/v1/me', dev.session));
  assert.equal(me.member.role, 'developer');
  assert.equal(me.member.elevated.role, 'admin');
  assert.ok(me.permissions.includes('access:manage'));

  assert.equal((await call('POST', `/admin/v1/privileged/requests/${json(ask).id}/end`, dev.session)).statusCode, 200);
  assert.equal((await call('GET', '/admin/v1/members', dev.session)).statusCode, 403);

  // An elevation that has run out is gone without anyone ending it.
  const again = await call('POST', '/admin/v1/privileged/requests', dev.session, {
    kind: 'elevation',
    role: 'security',
    minutes: 5,
    reason: 'Look at last night’s incident',
  });
  await call('POST', `/admin/v1/privileged/requests/${json(again).id}/approve`, owner.session);
  await s.ctx.db.query(`UPDATE bauta.privileged_requests SET expires_at = now() - interval '1 second' WHERE id = $1`, [
    json(again).id,
  ]);
  s.ctx.access.forgetAll();
  assert.ok(!json(await call('GET', '/admin/v1/me', dev.session)).permissions.includes('security:write'));
});

test('turning protection off is itself a two-person decision', async () => {
  const off = await call('PUT', '/admin/v1/privileged/policy', owner.session, { operations: [] });
  assert.equal(off.statusCode, 428, off.body);
  const ask = await call('POST', '/admin/v1/privileged/requests', owner.session, {
    kind: 'approval',
    method: 'PUT',
    route: '/admin/v1/privileged/policy',
    path: '/admin/v1/privileged/policy',
    reason: 'The team agreed to drop this rule',
  });
  assert.equal(ask.statusCode, 201, ask.body);
  await call('POST', `/admin/v1/privileged/requests/${json(ask).id}/approve`, admin.session);
  const done = await call(
    'PUT',
    '/admin/v1/privileged/policy',
    owner.session,
    { operations: [] },
    { 'x-bauta-approval': json(ask).id },
  );
  assert.equal(done.statusCode, 200, done.body);
  assert.ok(json(done).operations.every((o: { protected: boolean }) => !o.protected));
  assert.equal(
    (await call('PATCH', `/admin/v1/members/${target.id}`, owner.session, { role: 'read_only' })).statusCode,
    200,
  );
  // Only operations from the catalogue can be protected.
  assert.equal(
    (
      await call('PUT', '/admin/v1/privileged/policy', owner.session, {
        operations: [{ method: 'GET', route: '/admin/v1/me' }],
      })
    ).statusCode,
    400,
  );
});

test('operations protected for some requests only: SQL on bauta.*, full-access tokens, releasing the legal hold', async () => {
  const SQL = { method: 'POST', route: '/admin/v1/sql' };
  const ops = [
    SQL,
    { method: 'POST', route: '/admin/v1/tokens' },
    { method: 'PUT', route: '/admin/v1/retention/legal-hold' },
    { method: 'POST', route: '/admin/v1/auth/users/:id/erase' },
  ];
  // Adding protection takes effect at once (only removing it is a two-person decision).
  const set = await call('PUT', '/admin/v1/privileged/policy', owner.session, { operations: [PATCH_MEMBER, ...ops] });
  assert.equal(set.statusCode, 200, set.body);

  // SQL that doesn't name bauta, or that only reads, goes through.
  assert.equal((await call('POST', '/admin/v1/sql', owner.session, { query: 'SELECT 1' })).statusCode, 200);
  const write = { query: `UPDATE bauta.settings SET updated_at = now() WHERE false` };
  assert.equal(
    (await call('POST', '/admin/v1/sql', owner.session, { ...write, read_only: true })).statusCode === 428,
    false,
  );
  const refused = await call('POST', '/admin/v1/sql', owner.session, write);
  assert.equal(refused.statusCode, 428, refused.body);
  assert.match(json(refused).message, /exactly this request/);
  // Escaped identifiers count as naming it.
  assert.equal(
    (await call('POST', '/admin/v1/sql', owner.session, { query: `SELECT * FROM U&"\\0062auta".settings` })).statusCode,
    428,
  );

  // The approval is for this exact SQL: the approver sees it, and it can't run anything else.
  assert.equal(
    (
      await call('POST', '/admin/v1/privileged/requests', owner.session, {
        kind: 'approval',
        ...SQL,
        path: '/admin/v1/sql',
        reason: 'Fix a stuck setting by hand',
      })
    ).statusCode,
    400,
    'the body is required',
  );
  const ask = await call('POST', '/admin/v1/privileged/requests', owner.session, {
    kind: 'approval',
    ...SQL,
    path: '/admin/v1/sql',
    body: write,
    reason: 'Fix a stuck setting by hand',
  });
  assert.equal(ask.statusCode, 201, ask.body);
  assert.equal(json(ask).detail, write.query);
  const id = json(ask).id;
  assert.equal((await call('POST', `/admin/v1/privileged/requests/${id}/approve`, admin.session)).statusCode, 200);
  const other = await call(
    'POST',
    '/admin/v1/sql',
    owner.session,
    { query: `DELETE FROM bauta.settings` },
    { 'x-bauta-approval': id },
  );
  assert.equal(other.statusCode, 428, 'another statement is not approved');
  const ran = await call('POST', '/admin/v1/sql', owner.session, write, { 'x-bauta-approval': id });
  assert.equal(ran.statusCode, 200, ran.body);

  // Tokens: only full-access ones need approval. The legal hold: placing it doesn't, releasing does.
  const scoped = await call('POST', '/admin/v1/tokens', owner.session, { name: 'ci', scopes: ['logs:read'] });
  assert.equal(scoped.statusCode, 201, scoped.body);
  assert.equal(
    (await call('POST', '/admin/v1/tokens', owner.session, { name: 'all', full_access: true })).statusCode,
    428,
  );
  assert.equal(
    (await call('PUT', '/admin/v1/retention/legal-hold', owner.session, { active: true, reason: 'Case 7' })).statusCode,
    200,
  );
  assert.equal((await call('PUT', '/admin/v1/retention/legal-hold', owner.session, { active: false })).statusCode, 428);
  // Erasing a user is protected outright.
  const user = await s.ctx.db.query(
    `INSERT INTO auth.users (id, email) VALUES (gen_random_uuid(), 'erase-me@example.com') RETURNING id`,
  );
  assert.equal(
    (await call('POST', `/admin/v1/auth/users/${user.rows[0].id}/erase`, owner.session, { confirm: true })).statusCode,
    428,
  );
});
