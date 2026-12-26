import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import type { Server } from '../../src/server.js';
import { base32Decode, currentStep, totp } from '../../src/auth/mfa.js';
import type { Mailer } from '../../src/auth/mailer.js';
import { freshServer, newIp } from './helpers.js';

/** Team members: invitations, sign-in with TOTP, sessions, roles and the owner rules (design 02, stage B). */
let s: Server;
let service: string;
const PASSWORD = 'Studio-Owner-Passphrase-42';

before(async () => {
  s = await freshServer('bauta_test_members');
  service = await s.ctx.jwt.serviceKey;
  await s.ctx.db.query(`CREATE TABLE public.notes (id serial PRIMARY KEY, body text);`);
  await s.ctx.schema.load();
});

after(async () => {
  s.ctx.cfg.adminRequireMfa = false;
  await s?.close();
});

const call = (method: string, url: string, key?: string, payload?: object, ip = newIp()) =>
  s.app.inject({ method: method as 'GET', url, payload, headers: key ? { apikey: key } : {}, remoteAddress: ip });
const json = (r: { body: string }) => JSON.parse(r.body);

/** Invite, accept and sign in a member; returns the session token. */
async function join(email: string, role: string, inviter = service) {
  const inv = await call('POST', '/admin/v1/members', inviter, { email, role });
  assert.equal(inv.statusCode, 201, inv.body);
  const token = new URL(json(inv).invite_url).hash.split('token=')[1];
  const acc = await call('POST', '/admin/v1/invites/accept', undefined, {
    token,
    name: email.split('@')[0],
    password: PASSWORD,
  });
  assert.equal(acc.statusCode, 200, acc.body);
  return { id: json(inv).id as string, session: await signIn(email) };
}

async function signIn(email: string, password = PASSWORD) {
  const r = await call('POST', '/admin/v1/session', undefined, { email, password });
  assert.equal(r.statusCode, 200, r.body);
  return json(r).access_token as string;
}

test('invite by link (and email), accept once with a strong password, sign in', async () => {
  const inv = await call('POST', '/admin/v1/members', service, { email: 'Ada@Example.com', role: 'owner' });
  assert.equal(inv.statusCode, 201, inv.body);
  const body = json(inv);
  assert.equal(body.email, 'ada@example.com');
  assert.equal(body.status, 'invited');
  const outbox = (s.ctx.auth.mailer as Mailer & { outbox: { to: string; text: string }[] }).outbox;
  assert.ok(outbox.some((m) => m.to === 'ada@example.com' && m.text.includes(body.invite_url)));
  const token = new URL(body.invite_url).hash.split('token=')[1];
  assert.match(token, /^stp_inv_/);

  assert.equal(
    (await call('POST', '/admin/v1/session', undefined, { email: 'ada@example.com', password: PASSWORD })).statusCode,
    400,
    'no sign-in before accepting',
  );
  const weak = await call('POST', '/admin/v1/invites/accept', undefined, { token, name: 'Ada', password: 'short' });
  assert.equal(weak.statusCode, 422);
  const ok = await call('POST', '/admin/v1/invites/accept', undefined, { token, name: 'Ada', password: PASSWORD });
  assert.equal(ok.statusCode, 200, ok.body);
  assert.equal(json(ok).status, 'active');
  assert.equal(
    (await call('POST', '/admin/v1/invites/accept', undefined, { token, password: PASSWORD })).statusCode,
    400,
    'single use',
  );

  const wrong = await call('POST', '/admin/v1/session', undefined, {
    email: 'ada@example.com',
    password: 'nope-nope-nope',
  });
  assert.equal(wrong.statusCode, 400);
  const session = await signIn('ada@example.com');
  assert.match(session, /^stp_ses_/);
  const me = json(await call('GET', '/admin/v1/me', session));
  assert.equal(me.kind, 'member');
  assert.deepEqual(me.member, { id: body.id, email: 'ada@example.com', role: 'owner', mfa: 'ok' });
  assert.ok(me.permissions.includes('access:manage'));
  const stored = await s.ctx.db.query(`SELECT token_hash FROM bauta.admin_sessions LIMIT 1`);
  assert.ok(!JSON.stringify(stored.rows).includes(session), 'sessions are stored hashed');
});

test('roles decide what members can do; the audit log names the member', async () => {
  const owner = await signIn('ada@example.com');
  const dev = await join('dev@example.com', 'developer', owner);
  assert.equal((await call('POST', '/rest/v1/notes', dev.session, { body: 'hi' })).statusCode, 201);
  assert.equal((await call('GET', '/admin/v1/members', dev.session)).statusCode, 403);
  assert.equal((await call('POST', '/admin/v1/backups/x/restore', dev.session, {})).statusCode, 403);
  const inv = await s.ctx.db.query(`SELECT actor FROM bauta.audit_log WHERE action = 'member.invite' AND target = $1`, [
    dev.id,
  ]);
  assert.equal(inv.rows[0].actor, 'member:ada@example.com');
});

test('owner rules: only owners manage owners, nobody changes themselves, the last owner stays', async () => {
  const owner = await signIn('ada@example.com');
  const admin = await join('admin@example.com', 'admin', owner);
  const forOwner = await call('POST', '/admin/v1/members', admin.session, { email: 'boss@example.com', role: 'owner' });
  assert.equal(forOwner.statusCode, 403);
  assert.equal(json(forOwner).error, 'owner_required');
  const adaId = json(await call('GET', '/admin/v1/me', owner)).member.id;
  assert.equal(
    (await call('PATCH', `/admin/v1/members/${adaId}`, admin.session, { status: 'disabled' })).statusCode,
    403,
  );
  const self = await call('PATCH', `/admin/v1/members/${adaId}`, owner, { role: 'developer' });
  assert.equal(json(self).error, 'self_change');
  const last = await call('PATCH', `/admin/v1/members/${adaId}`, service, { role: 'admin' });
  assert.equal(last.statusCode, 409);
  assert.equal(json(last).error, 'last_owner');
  assert.equal((await call('DELETE', `/admin/v1/members/${adaId}`, service)).statusCode, 409);
});

test('disabling a member ends their sessions and tokens at once; a member token is capped by the role', async () => {
  const owner = await signIn('ada@example.com');
  const m = await join('ops@example.com', 'developer', owner);
  const t = await call('POST', '/admin/v1/tokens', m.session, {
    name: 'ops-laptop',
    scopes: ['sql:write', 'data:read'],
  });
  assert.equal(t.statusCode, 201, t.body);
  const tok = json(t).token as string;
  // sql:write passes the access check; with no restricted SQL role configured here, the SQL route
  // itself refuses (M1.13).
  const before = await call('POST', '/admin/v1/sql', tok, { query: 'SELECT 1' });
  assert.equal(json(before).error, 'sql_role_not_configured', before.body);

  // Demoted to read_only: the same token can no longer write SQL, though its scopes still list it.
  assert.equal((await call('PATCH', `/admin/v1/members/${m.id}`, owner, { role: 'read_only' })).statusCode, 200);
  const after = await call('POST', '/admin/v1/sql', tok, { query: 'SELECT 1' });
  assert.equal(after.statusCode, 403);
  assert.notEqual(json(after).error, 'sql_role_not_configured', 'refused by the access check this time');
  assert.equal((await call('GET', '/rest/v1/notes', tok)).statusCode, 200);
  assert.equal((await call('GET', '/admin/v1/me', m.session)).statusCode, 401, 'a role change ends sessions');

  assert.equal((await call('PATCH', `/admin/v1/members/${m.id}`, owner, { status: 'disabled' })).statusCode, 200);
  assert.equal((await call('GET', '/rest/v1/notes', tok)).statusCode, 401, "a disabled member's tokens stop");
  assert.equal(
    (await call('POST', '/admin/v1/session', undefined, { email: 'ops@example.com', password: PASSWORD })).statusCode,
    400,
  );
});

test('MFA: required for owners and admins in production; set up, then a code at every sign-in', async () => {
  s.ctx.cfg.adminRequireMfa = true;
  const first = json(
    await call('POST', '/admin/v1/session', undefined, { email: 'ada@example.com', password: PASSWORD }),
  );
  assert.equal(first.mfa, 'setup');
  const setup = first.access_token as string;
  assert.equal((await call('GET', '/admin/v1/overview', setup)).statusCode, 403, 'nothing until MFA is set up');
  const enroll = json(await call('POST', '/admin/v1/me/mfa', setup));
  assert.match(enroll.uri, /^otpauth:\/\/totp\/BautaBase%20Studio:ada%40example\.com\?/);
  assert.match(enroll.qr_code, /^data:image\/svg\+xml;utf-8,<svg /); // Studio shows it to scan
  const secret = base32Decode(enroll.secret);
  assert.equal((await call('POST', '/admin/v1/me/mfa/verify', setup, { code: '000000' })).statusCode, 400);
  const v = await call('POST', '/admin/v1/me/mfa/verify', setup, { code: totp(secret, currentStep()) });
  assert.equal(v.statusCode, 200, v.body);
  assert.equal(
    (await call('GET', '/admin/v1/overview', setup)).statusCode,
    200,
    'the session works once MFA is set up',
  );

  const pending = json(
    await call('POST', '/admin/v1/session', undefined, { email: 'ada@example.com', password: PASSWORD }),
  );
  assert.equal(pending.mfa, 'pending');
  assert.equal((await call('GET', '/admin/v1/overview', pending.access_token)).statusCode, 403);
  assert.equal(
    (await call('POST', '/admin/v1/session/mfa', pending.access_token, { code: totp(secret, currentStep()) }))
      .statusCode,
    400,
    'a code works only once',
  );
  const done = await call('POST', '/admin/v1/session/mfa', pending.access_token, {
    code: totp(secret, currentStep() + 1),
  });
  assert.equal(done.statusCode, 200, done.body);
  assert.equal((await call('GET', '/admin/v1/overview', pending.access_token)).statusCode, 200);

  // Five wrong codes end the attempt.
  const guess = json(
    await call('POST', '/admin/v1/session', undefined, { email: 'ada@example.com', password: PASSWORD }),
  );
  let last = 0;
  for (let i = 0; i < 6; i++)
    last = (await call('POST', '/admin/v1/session/mfa', guess.access_token, { code: '123456' })).statusCode;
  assert.equal(last, 429);
  assert.equal((await call('POST', '/admin/v1/session/mfa', guess.access_token, { code: '123456' })).statusCode, 401);

  // Lost phone: an owner resets MFA through the service key; the member sets it up again.
  const adaId = json(await call('GET', '/admin/v1/me', setup)).member.id;
  assert.equal((await call('POST', `/admin/v1/members/${adaId}/reset-mfa`, service)).statusCode, 200);
  assert.equal(
    json(await call('POST', '/admin/v1/session', undefined, { email: 'ada@example.com', password: PASSWORD })).mfa,
    'setup',
  );
  s.ctx.cfg.adminRequireMfa = false;
});

test('sessions: listed, revocable, end after an hour idle; a password change ends the others', async () => {
  const a = await signIn('ada@example.com');
  const b = await signIn('ada@example.com');
  const list = json(await call('GET', '/admin/v1/me/sessions', a));
  assert.ok(list.length >= 2 && list.some((x: { current: boolean }) => x.current));
  const other = list.find((x: { current: boolean }) => !x.current);
  assert.equal((await call('DELETE', `/admin/v1/me/sessions/${other.id}`, a)).statusCode, 204);

  const c = await signIn('ada@example.com');
  const pw = await call('PUT', '/admin/v1/me/password', a, { current_password: PASSWORD, password: `${PASSWORD}-new` });
  assert.equal(pw.statusCode, 204, pw.body);
  assert.equal((await call('GET', '/admin/v1/me', c)).statusCode, 401, 'other sessions end');
  assert.equal((await call('GET', '/admin/v1/me', a)).statusCode, 200, 'this one stays');
  void b;

  const idle = await signIn('ada@example.com', `${PASSWORD}-new`);
  // Idle for two hours (checked before it was ever used, so nothing is cached).
  await s.ctx.db.query(
    `UPDATE bauta.admin_sessions SET last_seen_at = now() - interval '2 hours' WHERE token_hash = encode(sha256($1::bytea), 'hex')`,
    [idle],
  );
  assert.equal((await call('GET', '/admin/v1/me', idle)).statusCode, 401);
});

test('brute force: repeated wrong passwords lock the account for a while', async () => {
  const ip = newIp();
  let code = 0;
  for (let i = 0; i < 12; i++) {
    code = (
      await call('POST', '/admin/v1/session', undefined, { email: 'admin@example.com', password: `wrong-${i}` }, ip)
    ).statusCode;
  }
  assert.equal(code, 429);
});

test('members manage only their own tokens unless they have access:manage', async () => {
  const owner = await signIn('ada@example.com', `${PASSWORD}-new`);
  const dev = await join('pat@example.com', 'developer', owner);
  const mine = json(await call('POST', '/admin/v1/tokens', dev.session, { name: 'pat-cli', scopes: ['data:read'] }));
  const escalate = await call('POST', '/admin/v1/tokens', dev.session, { name: 'x', scopes: ['access:manage'] });
  assert.equal(escalate.statusCode, 403, 'not beyond the role');
  const others = json(await call('POST', '/admin/v1/tokens', service, { name: 'ci', scopes: ['data:read'] }));
  const list = json(await call('GET', '/admin/v1/tokens', dev.session)).tokens.map((t: { id: string }) => t.id);
  assert.deepEqual(list, [mine.id]);
  assert.equal((await call('DELETE', `/admin/v1/tokens/${others.id}`, dev.session)).statusCode, 404);
  assert.equal((await call('DELETE', `/admin/v1/tokens/${mine.id}`, dev.session)).statusCode, 200);
  const all = json(await call('GET', '/admin/v1/tokens', owner)).tokens.map((t: { id: string }) => t.id);
  assert.ok(all.includes(others.id) && all.includes(mine.id), 'owners see every token');
});

test('posture: owners and admins without two-factor authentication are flagged', async () => {
  const ids = (await s.ctx.auditor.audit()).map((f) => f.id);
  assert.ok(ids.includes('members-without-mfa'), 'admin@example.com has no MFA');
});

test('a password alone (MFA pending) can’t see or end sessions; only owners touch an owner’s invitation', async () => {
  // A member with MFA set up: signing in with the password alone leaves the session pending.
  const { session: first } = await join('grace@example.com', 'admin');
  const enroll = json(await call('POST', '/admin/v1/me/mfa', first));
  const v = await call('POST', '/admin/v1/me/mfa/verify', first, {
    code: totp(base32Decode(enroll.secret), currentStep()),
  });
  assert.equal(v.statusCode, 200, v.body);
  const pending = json(
    await call('POST', '/admin/v1/session', undefined, { email: 'grace@example.com', password: PASSWORD }),
  );
  assert.equal(pending.mfa, 'pending');
  const list = await call('GET', '/admin/v1/me/sessions', pending.access_token);
  assert.equal(list.statusCode, 403, list.body);
  assert.equal(json(list).code, 'mfa_required');
  const end = await call(
    'DELETE',
    `/admin/v1/me/sessions/${'0'.repeat(8)}-0000-0000-0000-${'0'.repeat(12)}`,
    pending.access_token,
  );
  assert.equal(end.statusCode, 403);

  // An owner invitation is pending; an admin may not rewrite it (role, or a fresh link for that email).
  const inv = await call('POST', '/admin/v1/members', service, { email: 'next-owner@example.com', role: 'owner' });
  assert.equal(inv.statusCode, 201, inv.body);
  const adminToken = json(await call('POST', '/admin/v1/tokens', service, { name: 'manager', role: 'admin' })).token;
  const hijack = await call('POST', '/admin/v1/members', adminToken, {
    email: 'next-owner@example.com',
    role: 'read_only',
  });
  assert.equal(hijack.statusCode, 403, hijack.body);
  const still = await s.ctx.db.query(`SELECT role FROM bauta.admin_members WHERE email = 'next-owner@example.com'`);
  assert.equal(still.rows[0].role, 'owner');
});

test("full-access member tokens follow the member's role; only the member regenerates them", async () => {
  const dev = await join('fullaccess-dev@example.com', 'developer');
  const admin = await join('fullaccess-admin@example.com', 'admin');
  const r = await call('POST', '/admin/v1/tokens', dev.session, { name: 'dev-laptop', full_access: true });
  assert.equal(r.statusCode, 201, r.body);
  const t = json(r);
  assert.equal(t.full_access, true);
  assert.ok(!t.scopes.includes('access:manage'), 'capped at the developer role');
  // Developers can't make a token that never expires; owners can.
  const never = await call('POST', '/admin/v1/tokens', dev.session, {
    name: 'dev-forever',
    scopes: ['project:read'],
    expires_in_days: null,
  });
  assert.equal(never.statusCode, 403);
  // An admin can revoke anyone's token, but regenerating it would hand over the developer's credential.
  const steal = await call('POST', `/admin/v1/tokens/${t.id}/regenerate`, admin.session, {});
  assert.equal(steal.statusCode, 403);
  assert.equal(json(steal).error, 'not_your_token');
  const own = await call('POST', `/admin/v1/tokens/${t.id}/regenerate`, dev.session, { grace_hours: 1 });
  assert.equal(own.statusCode, 201, own.body);
  assert.equal(json(own).full_access, true);
  // Promoted to admin, the developer's full-access token can do what an admin can.
  assert.equal((await call('PATCH', `/admin/v1/members/${dev.id}`, service, { role: 'admin' })).statusCode, 200);
  const me = json(await call('GET', '/admin/v1/me', json(own).token));
  assert.ok(me.permissions.includes('access:manage'), JSON.stringify(me.permissions));
});
