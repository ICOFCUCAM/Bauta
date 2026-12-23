import { test, before, after, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { base32Decode, currentStep, totp } from '../../src/auth/mfa.js';
import { levelOf, uaFamily } from '../../src/auth/risk.js';
import type { RiskConfig } from '../../src/config.js';
import type { Server } from '../../src/server.js';
import { freshServer } from './helpers.js';

let s: Server;
let anon: string;
let service: string;
let defaults: RiskConfig;

before(async () => {
  s = await freshServer('bauta_test_risk_engine', {
    AUTH_EMAIL_CONFIRM: 'false',
    AUTH_EMAIL_RATE_LIMIT: '0',
    AUTH_RATE_LIMIT_SIGN_IN: '0',
    AUTH_RATE_LIMIT_VERIFY: '0',
    SENTINEL_RATE_LIMIT_PER_MIN: '10000',
  });
  anon = await s.ctx.jwt.anonKey;
  service = await s.ctx.jwt.serviceKey;
  defaults = structuredClone(s.ctx.cfg.auth.risk);
});

after(async () => {
  await s.close();
  for (const k of [
    'AUTH_EMAIL_CONFIRM',
    'AUTH_EMAIL_RATE_LIMIT',
    'AUTH_RATE_LIMIT_SIGN_IN',
    'AUTH_RATE_LIMIT_VERIFY',
    'SENTINEL_RATE_LIMIT_PER_MIN',
  ])
    delete process.env[k];
});

afterEach(async () => {
  await s.ctx.auth.risk!.settled();
  Object.assign(s.ctx.cfg.auth.risk, structuredClone(defaults));
});

const risk = (o: Partial<RiskConfig>) => Object.assign(s.ctx.cfg.auth.risk, o);

interface Opts {
  payload?: object;
  token?: string;
  ip?: string;
  device?: string;
  ua?: string;
  admin?: boolean;
}
const FIREFOX = 'Mozilla/5.0 (X11; Linux x86_64) Firefox/130.0';
const CHROME_WIN = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/131.0 Safari/537.36';
const call = (method: string, url: string, o: Opts = {}) =>
  s.app.inject({
    method: method as 'GET',
    url,
    payload: o.payload,
    remoteAddress: o.ip ?? '192.0.2.10',
    headers: {
      apikey: o.admin ? service : anon,
      ...(o.admin && { authorization: `Bearer ${service}` }),
      ...(o.token && { authorization: `Bearer ${o.token}` }),
      ...(o.device && { 'x-device-id': o.device }),
      'user-agent': o.ua ?? FIREFOX,
    },
  });
const claimsOf = (jwt: string) => JSON.parse(Buffer.from(jwt.split('.')[1], 'base64url').toString());
const PASSWORD = 'risk engine passphrase';
const HOME = { device: 'home-device-0001', ip: '192.0.2.10' };
const AWAY = { device: 'cafe-device-0002', ip: '203.0.113.9' };
let n = 0;
let ipn = 100;
/** Another address in HOME's network (Sentinel's reputation is per address: refresh-token reuse raises it). */
const homeIp = () => `192.0.2.${++ipn}`;

/** A user signed up from HOME (their first device and network). */
async function newUser(prefix: string) {
  const email = `${prefix}-${++n}@example.com`;
  const up = await call('POST', '/auth/v1/signup', { ...HOME, payload: { email, password: PASSWORD } });
  assert.equal(up.statusCode, 200, up.body);
  return { email, id: up.json().user.id as string, session: up.json() };
}
const signIn = (email: string, o: Opts = {}, password = PASSWORD) =>
  call('POST', '/auth/v1/token?grant_type=password', { ...o, payload: { email, password } });
const refresh = (token: string, o: Opts = {}) =>
  call('POST', '/auth/v1/token?grant_type=refresh_token', { ...o, payload: { refresh_token: token } });
const factorsOf = async (id: string) =>
  (
    await s.ctx.db.query(`SELECT factor, weight, session_id FROM auth.risk_factors WHERE user_id = $1 ORDER BY id`, [
      id,
    ])
  ).rows as { factor: string; weight: number; session_id: string | null }[];
const detail = async (id: string) => {
  const r = await call('GET', `/admin/v1/auth/risk/users/${id}`, { admin: true });
  assert.equal(r.statusCode, 200, r.body);
  return r.json();
};
const actionsOf = async (id: string) =>
  (
    await s.ctx.db.query(`SELECT action, outcome, automatic FROM auth.risk_actions WHERE user_id = $1 ORDER BY id`, [
      id,
    ])
  ).rows as { action: string; outcome: string; automatic: boolean }[];
const lastMail = (to: string) => s.ctx.auth.mailer.outbox.filter((m) => m.to === to).at(-1)!;

async function enrollTotp(token: string) {
  const enroll = await call('POST', '/auth/v1/factors', { token, payload: { factor_type: 'totp' } });
  assert.equal(enroll.statusCode, 200, enroll.body);
  const { id, totp: t } = enroll.json();
  const secret = base32Decode(t.secret);
  const verify = async (tok: string, step = currentStep()) => {
    const ch = (await call('POST', `/auth/v1/factors/${id}/challenge`, { token: tok })).json();
    const v = await call('POST', `/auth/v1/factors/${id}/verify`, {
      token: tok,
      payload: { challenge_id: ch.id, code: totp(secret, step) },
    });
    assert.equal(v.statusCode, 200, v.body);
    return v.json();
  };
  const first = await verify(token);
  return { id, verify, aal2: first };
}

test('user agent families and levels', () => {
  assert.equal(uaFamily(FIREFOX), 'Firefox on Linux');
  assert.equal(uaFamily(CHROME_WIN), 'Chrome on Windows');
  assert.equal(uaFamily('Mozilla/5.0 (Windows NT 10.0) Chrome/120.0 Safari/537.36 Edg/120.0'), 'Edge on Windows');
  assert.equal(uaFamily('Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) Safari/604.1'), 'Safari on iOS');
  assert.equal(uaFamily('curl/8.5.0'), 'curl');
  assert.equal(uaFamily(''), null);
  assert.deepEqual([0, 29, 30, 59, 60, 79, 80, 100].map(levelOf), [
    'low',
    'low',
    'medium',
    'medium',
    'high',
    'high',
    'critical',
    'critical',
  ]);
});

test('off by default: nothing is scored and auth responses are unchanged', async () => {
  assert.equal(s.ctx.cfg.auth.risk.mode, 'off');
  assert.deepEqual(s.ctx.cfg.auth.risk.containment, []);
  const u = await newUser('off');
  assert.equal((await signIn(u.email, AWAY, 'wrong')).statusCode, 400);
  const away = await signIn(u.email, AWAY);
  assert.equal(away.statusCode, 200, away.body);
  assert.deepEqual(Object.keys(away.json()).sort(), [
    'access_token',
    'expires_at',
    'expires_in',
    'refresh_token',
    'token_type',
    'user',
  ]);
  const c = claimsOf(away.json().access_token);
  assert.equal(c.step_up_required, undefined);
  const r = await refresh(away.json().refresh_token, { ip: '198.51.100.3', ua: CHROME_WIN });
  assert.equal(r.statusCode, 200, r.body);
  const pw = await call('PUT', '/auth/v1/user', {
    token: r.json().access_token,
    payload: { password: 'another risk passphrase' },
  });
  assert.equal(pw.statusCode, 200, pw.body);
  assert.deepEqual(await factorsOf(u.id), []);
  const sr = await s.ctx.db.query(`SELECT 1 FROM auth.session_risk WHERE user_id = $1`, [u.id]);
  assert.equal(sr.rowCount, 0);
});

test('the score rises with each factor, explains itself and decays', async () => {
  risk({ mode: 'monitor' });
  const u = await newUser('score');
  assert.deepEqual(await factorsOf(u.id), [], 'the first sign-in (sign-up) is not risky');
  const known = await signIn(u.email, HOME);
  assert.equal(known.statusCode, 200);
  assert.deepEqual(await factorsOf(u.id), [], 'known device and network');

  assert.equal((await signIn(u.email, HOME, 'wrong password')).statusCode, 400);
  const away = await signIn(u.email, AWAY);
  assert.equal(away.statusCode, 200, away.body);
  const sid = claimsOf(away.json().access_token).session_id;
  const f = await factorsOf(u.id);
  assert.deepEqual(
    f.map((x) => [x.factor, x.weight, x.session_id]),
    [
      ['failed_sign_in', 8, null],
      ['new_device', 20, sid],
      ['new_network', 10, sid],
    ],
  );
  let d = await detail(u.id);
  assert.equal(d.score, 38);
  assert.equal(d.level, 'medium');
  assert.equal(d.mode, 'monitor');
  assert.equal(d.protected, null);
  assert.ok(d.factors.every((x: { contribution: number; at: string }) => x.contribution > 0 && x.at));
  const sessions = Object.fromEntries(
    d.sessions.map((x: { session_id: string; score: number }) => [x.session_id, x.score]),
  );
  assert.equal(sessions[sid], 38, 'the new session carries its own factors and the user-wide ones');
  assert.equal(
    sessions[claimsOf(known.json().access_token).session_id],
    8,
    'the known session only the user-wide ones',
  );

  // The overview lists the user.
  const list = await call('GET', '/admin/v1/auth/risk', { admin: true });
  assert.equal(list.statusCode, 200, list.body);
  const row = list.json().users.find((x: { id: string }) => x.id === u.id);
  assert.equal(row.score, 38);
  assert.deepEqual(row.top_factors, ['new_device', 'new_network', 'failed_sign_in']);
  assert.equal(list.json().settings.mode, 'monitor');

  // One half-life later the score has halved; a month later it is gone.
  await s.ctx.db.query(`UPDATE auth.risk_factors SET at = at - interval '1 day' WHERE user_id = $1`, [u.id]);
  d = await detail(u.id);
  assert.equal(d.score, 19);
  await s.ctx.db.query(`UPDATE auth.risk_factors SET at = at - interval '40 days' WHERE user_id = $1`, [u.id]);
  assert.equal((await detail(u.id)).score, 0);
  await s.ctx.auth.risk!.prune();
  assert.deepEqual(await factorsOf(u.id), []);
});

test('factors: refresh-token reuse, MFA removed, a reset then a new device, Sentinel events', async () => {
  risk({ mode: 'monitor' });
  // Refresh-token reuse.
  const a = await newUser('reuse');
  const first = await refresh(a.session.refresh_token, { ip: homeIp() });
  assert.equal(first.statusCode, 200);
  const again = await refresh(a.session.refresh_token, { ip: homeIp() });
  assert.equal(again.json().code ?? again.json().error, 'refresh_token_reused');
  assert.deepEqual(
    (await factorsOf(a.id)).map((x) => [x.factor, x.weight]),
    [['token_reuse', 50]],
  );

  // MFA removed.
  const b = await newUser('mfa');
  const mfa = await enrollTotp(b.session.access_token);
  const del = await call('DELETE', `/auth/v1/factors/${mfa.id}`, { token: mfa.aal2.access_token });
  assert.equal(del.statusCode, 204, del.body);
  assert.deepEqual(
    (await factorsOf(b.id)).map((x) => x.factor),
    ['mfa_removed'],
  );

  // A password reset, then a sign-in from a new device.
  const c = await newUser('reset');
  assert.equal((await call('POST', '/auth/v1/recover', { ...HOME, payload: { email: c.email } })).statusCode, 200);
  const code = /(\d{6})/.exec(lastMail(c.email).text)![1];
  const rec = await call('POST', '/auth/v1/verify', {
    ...HOME,
    payload: { type: 'recovery', email: c.email, token: code },
  });
  assert.equal(rec.statusCode, 200, rec.body);
  assert.deepEqual(
    (await factorsOf(c.id)).map((x) => [x.factor, x.weight]),
    [['password_reset', 0]],
    'a reset alone weighs nothing',
  );
  assert.equal((await signIn(c.email, { ...AWAY, ip: '192.0.2.99' })).statusCode, 200);
  assert.deepEqual(
    (await factorsOf(c.id)).map((x) => x.factor),
    ['password_reset', 'new_device', 'reset_new_device'],
  );

  // A Sentinel event about the user: its weight follows the severity.
  const d = await newUser('sentinel');
  s.ctx.sentinel.record({ ip: '192.0.2.10', kind: 'suspicious_download', severity: 3, detail: { user_id: d.id } });
  s.ctx.sentinel.record({ ip: '192.0.2.10', kind: 'other', severity: 3, detail: { user_id: 'not-a-user' } });
  await s.ctx.auth.risk!.settled();
  assert.deepEqual(
    (await factorsOf(d.id)).map((x) => [x.factor, x.weight]),
    [['sentinel_event', 15]],
  );
});

test('session risk: a new IP prefix, user agent family or device mid-session', async () => {
  risk({ mode: 'monitor', velocityWindowSec: 0 });
  const u = await newUser('session');
  const sid = claimsOf(u.session.access_token).session_id;
  // Another address in the same /24 is the same network.
  let r = await refresh(u.session.refresh_token, { ...HOME, ip: '192.0.2.77' });
  assert.equal(r.statusCode, 200, r.body);
  assert.deepEqual(await factorsOf(u.id), []);
  r = await refresh(r.json().refresh_token, { ...HOME, ip: '198.51.100.20' });
  assert.deepEqual(
    (await factorsOf(u.id)).map((x) => [x.factor, x.session_id]),
    [['session_network_change', sid]],
  );
  // Within the velocity window a change counts as network_velocity.
  risk({ velocityWindowSec: 600 });
  r = await refresh(r.json().refresh_token, { ...HOME, ip: '203.0.113.50' });
  assert.equal((await factorsOf(u.id)).at(-1)!.factor, 'network_velocity');
  // Another browser on the same session.
  r = await refresh(r.json().refresh_token, { ...HOME, ip: '203.0.113.50', ua: CHROME_WIN });
  assert.equal((await factorsOf(u.id)).at(-1)!.factor, 'session_ua_change');
  // Another device id on the same session.
  r = await refresh(r.json().refresh_token, { device: 'stolen-device-9', ip: '203.0.113.50', ua: CHROME_WIN });
  assert.equal(r.statusCode, 200, r.body);
  assert.equal((await factorsOf(u.id)).at(-1)!.factor, 'session_device_change');
  const d = await detail(u.id);
  const sess = d.sessions.find((x: { session_id: string }) => x.session_id === sid);
  assert.equal(sess.score, 95);
  assert.equal(sess.level, 'critical');
  assert.equal(sess.ua_family, 'Chrome on Windows');
  assert.equal(sess.network, '203.0.113.0/24');
  // Monitor mode: what would have happened is recorded, and the session still works.
  assert.ok((await actionsOf(u.id)).some((x) => x.action === 'step_up' && x.outcome === 'monitored'));
  assert.equal(claimsOf(r.json().access_token).step_up_required, undefined);
});

test('enforce: risky sessions step up, and sensitive actions need aal2', async () => {
  risk({ mode: 'enforce', mfaThreshold: 60, sensitiveThreshold: 30, velocityWindowSec: 600 });
  const u = await newUser('enforce');
  const mfa = await enrollTotp(u.session.access_token);

  // A known session: sensitive actions work at aal1.
  const home = await signIn(u.email, HOME);
  const ok = await call('PUT', '/auth/v1/user', { token: home.json().access_token, payload: { data: { a: 1 } } });
  assert.equal(ok.statusCode, 200, ok.body);
  const pwHome = await call('PUT', '/auth/v1/user', {
    token: home.json().access_token,
    payload: { password: 'enforce passphrase two' },
  });
  assert.equal(pwHome.statusCode, 200, pwHome.body);

  // A new device and network: 30, below the step-up threshold but sensitive actions need aal2.
  const away = await signIn(u.email, AWAY, 'enforce passphrase two');
  assert.equal(away.statusCode, 200, away.body);
  assert.equal(claimsOf(away.json().access_token).step_up_required, undefined);
  const pw = await call('PUT', '/auth/v1/user', {
    token: away.json().access_token,
    payload: { password: 'enforce passphrase three' },
  });
  assert.equal(pw.statusCode, 403, pw.body);
  assert.equal(pw.json().code, 'insufficient_aal');
  const email = await call('PUT', '/auth/v1/user', {
    token: away.json().access_token,
    payload: { email: 'taken-over@example.com' },
  });
  assert.equal(email.json().code, 'insufficient_aal');
  const enroll = await call('POST', '/auth/v1/factors', { token: away.json().access_token, payload: {} });
  assert.equal(enroll.statusCode, 403);
  // After MFA the same session may.
  const v = await mfa.verify(away.json().access_token, currentStep() + 1);
  const pw2 = await call('PUT', '/auth/v1/user', {
    token: v.access_token,
    payload: { password: 'enforce passphrase three' },
  });
  assert.equal(pw2.statusCode, 200, pw2.body);

  // Mid-session changes push an aal1 session over the step-up threshold on refresh.
  const other = await signIn(u.email, { ...AWAY, device: 'third-device-03' }, 'enforce passphrase three');
  const moved = await refresh(other.json().refresh_token, { ...AWAY, ip: '198.51.100.40', ua: CHROME_WIN });
  assert.equal(moved.statusCode, 200, moved.body);
  assert.equal(claimsOf(moved.json().access_token).step_up_required, true);
  const blocked = await call('GET', '/rest/v1/', { token: moved.json().access_token });
  assert.equal(blocked.statusCode, 403);
  assert.ok((await actionsOf(u.id)).some((x) => x.action === 'step_up' && x.outcome === 'required'));
  assert.ok((await actionsOf(u.id)).some((x) => x.action === 'sensitive_action' && x.outcome === 'required'));

  // Above AUTH_RISK_REVOKE_THRESHOLD the session ends on refresh.
  risk({ revokeThreshold: 50 });
  const ended = await refresh(moved.json().refresh_token, { ...AWAY, ip: '198.51.100.40', ua: CHROME_WIN });
  assert.equal(ended.statusCode, 401, ended.body);
  assert.equal(ended.json().code, 'session_risk_revoked');
  await s.ctx.auth.risk!.settled();
  const gone = await refresh(moved.json().refresh_token, { ...AWAY, ip: '198.51.100.40', ua: CHROME_WIN });
  assert.equal(gone.statusCode, 401);
});

test('users without a factor: allow and flag, block, or a reauthentication code', async () => {
  risk({ mode: 'enforce', mfaThreshold: 0, sensitiveThreshold: 30 });
  const u = await newUser('nofactor');
  const away = await signIn(u.email, AWAY);
  const token = away.json().access_token;
  // allow: let through and recorded.
  const a = await call('PUT', '/auth/v1/user', { token, payload: { password: 'nofactor passphrase 2' } });
  assert.equal(a.statusCode, 200, a.body);
  assert.ok((await actionsOf(u.id)).some((x) => x.action === 'sensitive_action' && x.outcome === 'allowed_no_factor'));

  const again = await signIn(u.email, { device: 'second-device-07', ip: '198.51.100.70' }, 'nofactor passphrase 2');
  const t2 = again.json().access_token;
  risk({ noFactorAction: 'block' });
  const b = await call('PUT', '/auth/v1/user', { token: t2, payload: { email: 'nf-new@example.com' } });
  assert.equal(b.statusCode, 403, b.body);
  assert.equal(b.json().code, 'risk_blocked');
  const enroll = await call('POST', '/auth/v1/factors', { token: t2, payload: {} });
  assert.equal(enroll.json().code, 'risk_blocked');

  risk({ noFactorAction: 'email_otp' });
  const need = await call('PUT', '/auth/v1/user', { token: t2, payload: { password: 'nofactor passphrase 3' } });
  assert.equal(need.statusCode, 400, need.body);
  assert.equal(need.json().code, 'reauthentication_needed');
  assert.equal((await call('POST', '/auth/v1/reauthenticate', { token: t2 })).statusCode, 200);
  const code = /(\d{6})/.exec(lastMail(u.email).text)![1];
  const done = await call('PUT', '/auth/v1/user', {
    token: t2,
    payload: { password: 'nofactor passphrase 3', nonce: code },
  });
  assert.equal(done.statusCode, 200, done.body);
  const reused = await call('PUT', '/auth/v1/user', {
    token: t2,
    payload: { password: 'nofactor passphrase 4', nonce: code },
  });
  assert.equal(reused.json().code, 'reauthentication_not_valid', 'a code works once');

  // A risky sign-in of a user without a factor, with step-up on: block refuses, email_otp wants a code.
  risk({ mfaThreshold: 30, noFactorAction: 'block' });
  const refused = await signIn(u.email, { device: 'third-device-77', ip: '198.18.0.5' }, 'nofactor passphrase 3');
  assert.equal(refused.statusCode, 403, refused.body);
  assert.equal(refused.json().code, 'risk_blocked');
  risk({ noFactorAction: 'email_otp' });
  const otp = await signIn(u.email, { device: 'fourth-device-77', ip: '198.18.1.5' }, 'nofactor passphrase 3');
  assert.equal(otp.json().code, 'risk_email_otp_required');
});

test('containment: applied with an audit trail, released by an admin, rate-capped, never for protected accounts', async () => {
  risk({
    mode: 'enforce',
    mfaThreshold: 0,
    sensitiveThreshold: 100,
    containment: ['revoke_sessions', 'lock'],
    containmentThreshold: 50,
    containmentMaxPerHour: 1,
    lockSec: 0,
  });
  const reuse = async (u: { session: { refresh_token: string } }) => {
    await refresh(u.session.refresh_token, { ip: homeIp() });
    return refresh(u.session.refresh_token, { ip: homeIp() });
  };
  const a = await newUser('contain');
  const keep = await signIn(a.email, HOME);
  await reuse(a);
  await s.ctx.auth.risk!.settled();
  assert.deepEqual(
    (await actionsOf(a.id)).map((x) => [x.action, x.outcome, x.automatic]),
    [['contain', 'applied', true]],
  );
  // Its other sessions ended, access tokens included, and new sign-ins are refused.
  assert.equal((await refresh(keep.json().refresh_token)).statusCode, 401);
  assert.equal((await call('GET', '/auth/v1/user', { token: keep.json().access_token })).statusCode, 401);
  const locked = await signIn(a.email, HOME);
  assert.equal(locked.statusCode, 403, locked.body);
  assert.equal(locked.json().code, 'user_locked');
  const audit = await s.ctx.db.query(
    `SELECT actor, detail FROM bauta.audit_log WHERE action = 'user.risk.contain' AND target = $1`,
    [a.id],
  );
  assert.equal(audit.rows[0].actor, 'risk-engine');
  assert.deepEqual(audit.rows[0].detail.responses, ['revoke_sessions', 'lock']);
  const d = await detail(a.id);
  assert.equal(d.state.locked, true);
  // An administrator releases the lock (audited).
  const release = await call('POST', `/admin/v1/auth/risk/users/${a.id}/actions`, {
    admin: true,
    payload: { action: 'release', reason: 'checked with the user' },
  });
  assert.equal(release.statusCode, 200, release.body);
  assert.equal((await signIn(a.email, HOME)).statusCode, 200);
  assert.equal(
    (await s.ctx.db.query(`SELECT 1 FROM bauta.audit_log WHERE action = 'user.risk.release' AND target = $1`, [a.id]))
      .rowCount,
    1,
  );

  // The second automatic containment within the hour is capped.
  const b = await newUser('capped');
  const bKeep = await signIn(b.email, HOME);
  await reuse(b);
  await s.ctx.auth.risk!.settled();
  assert.deepEqual(
    (await actionsOf(b.id)).map((x) => x.outcome),
    ['rate_capped'],
  );
  assert.equal((await refresh(bKeep.json().refresh_token)).statusCode, 200, 'not contained');

  // A Studio owner's account is never contained.
  risk({ containmentMaxPerHour: 100 });
  const c = await newUser('owner');
  await s.ctx.db.query(
    `INSERT INTO bauta.admin_members (email, role, status, password_hash, invited_by) VALUES ($1, 'owner', 'active', 'x', 'test')`,
    [c.email],
  );
  const cKeep = await signIn(c.email, HOME);
  await reuse(c);
  await s.ctx.auth.risk!.settled();
  assert.deepEqual(
    (await actionsOf(c.id)).map((x) => x.outcome),
    ['refused_protected'],
  );
  assert.equal((await detail(c.id)).protected, 'a Studio owner or admin');
  assert.equal((await refresh(cKeep.json().refresh_token)).statusCode, 200);
  assert.equal((await signIn(c.email, HOME)).statusCode, 200);

  // A service_role user neither.
  const e = await newUser('svc');
  await s.ctx.db.query(`UPDATE auth.users SET role = 'service_role' WHERE id = $1`, [e.id]);
  await reuse(e);
  await s.ctx.auth.risk!.settled();
  assert.deepEqual(
    (await actionsOf(e.id)).map((x) => x.outcome),
    ['refused_protected'],
  );
});

test('a forced password reset: sign-ins refused until the password is reset through recovery', async () => {
  risk({ mode: 'enforce', containment: ['password_reset'], containmentThreshold: 50, containmentMaxPerHour: 100 });
  const u = await newUser('forcedreset');
  await refresh(u.session.refresh_token, { ip: homeIp() });
  await refresh(u.session.refresh_token, { ip: homeIp() });
  await s.ctx.auth.risk!.settled();
  const refused = await signIn(u.email, HOME);
  assert.equal(refused.statusCode, 403, refused.body);
  assert.equal(refused.json().code, 'password_reset_required');
  await call('POST', '/auth/v1/recover', { ...HOME, payload: { email: u.email } });
  const code = /(\d{6})/.exec(lastMail(u.email).text)![1];
  const rec = await call('POST', '/auth/v1/verify', {
    ...HOME,
    payload: { type: 'recovery', email: u.email, token: code },
  });
  assert.equal(rec.statusCode, 200, rec.body);
  const pw = await call('PUT', '/auth/v1/user', {
    token: rec.json().access_token,
    payload: { password: 'forced reset passphrase' },
  });
  assert.equal(pw.statusCode, 200, pw.body);
  assert.equal((await signIn(u.email, HOME, 'forced reset passphrase')).statusCode, 200);
});

test('monitor mode records would-be containment without acting; manual actions are audited', async () => {
  risk({ mode: 'monitor', containment: ['revoke_sessions', 'lock'], containmentThreshold: 50 });
  const u = await newUser('monitor');
  const keep = await signIn(u.email, HOME);
  await refresh(u.session.refresh_token, { ip: homeIp() });
  await refresh(u.session.refresh_token, { ip: homeIp() });
  await s.ctx.auth.risk!.settled();
  assert.deepEqual(
    (await actionsOf(u.id)).map((x) => [x.action, x.outcome]),
    [['contain', 'monitored']],
  );
  assert.equal((await refresh(keep.json().refresh_token)).statusCode, 200);

  // Manual actions work in any mode.
  const bad = await call('POST', `/admin/v1/auth/risk/users/${u.id}/actions`, {
    admin: true,
    payload: { action: 'nuke' },
  });
  assert.equal(bad.statusCode, 400);
  const revoke = await call('POST', `/admin/v1/auth/risk/users/${u.id}/actions`, {
    admin: true,
    payload: { action: 'revoke_sessions' },
  });
  assert.equal(revoke.statusCode, 200, revoke.body);
  assert.ok(revoke.json().sessions >= 1);
  const lock = await call('POST', `/admin/v1/auth/risk/users/${u.id}/actions`, {
    admin: true,
    payload: { action: 'lock', lock_seconds: 3600 },
  });
  assert.equal(lock.statusCode, 200, lock.body);
  const lockedOut = await signIn(u.email, HOME);
  assert.equal(lockedOut.json().code, 'user_locked', lockedOut.body);
  const reset = await call('POST', `/admin/v1/auth/risk/users/${u.id}/actions`, {
    admin: true,
    payload: { action: 'reset_score' },
  });
  assert.equal(reset.statusCode, 200);
  assert.equal((await detail(u.id)).score, 0);
  const logged = await s.ctx.db.query(
    `SELECT action FROM bauta.audit_log WHERE target = $1 AND action LIKE 'user.risk.%' ORDER BY id`,
    [u.id],
  );
  assert.deepEqual(
    logged.rows.map((r) => r.action),
    ['user.risk.revoke_sessions', 'user.risk.lock', 'user.risk.reset_score'],
  );
  // The user API can't reach these routes.
  const other = await newUser('plain');
  const asUser = await call('GET', `/admin/v1/auth/risk/users/${u.id}`, { token: other.session.access_token });
  assert.equal(asUser.statusCode, 403);
});
