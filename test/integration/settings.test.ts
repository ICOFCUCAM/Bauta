import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { loadConfig } from '../../src/config.js';
import { leakedPasswords } from '../../src/auth/password.js';
import { SettingsStore } from '../../src/settings/store.js';
import type { Server } from '../../src/server.js';
import { freshServer, newIp } from './helpers.js';

/**
 * Runtime settings (gap batch 2): values changed from Studio replace environment variables, are
 * checked together before they are stored, take effect without a restart (or say they need one),
 * and the auth rules they control (sign-ups, passwords, codes, sessions, MFA) are enforced.
 */

let s: Server;
let anon: string;
let service: string;
let pwned: http.Server;
const PW = 'correct horse battery staple';

before(async () => {
  // A stand-in for the Have I Been Pwned range API: knows exactly one leaked password.
  const leaked = createHash('sha1').update('Leaked-Password-2024').digest('hex').toUpperCase();
  pwned = http.createServer((req, res) => {
    const prefix = req.url!.split('/').pop()!;
    res.end(prefix === leaked.slice(0, 5) ? `${leaked.slice(5)}:4211\r\nABCDEF0123456789ABCDEF0123456789ABC:1` : '');
  });
  await new Promise<void>((r) => pwned.listen(0, '127.0.0.1', r));
  leakedPasswords.url = `http://127.0.0.1:${(pwned.address() as AddressInfo).port}/range/`;
  s = await freshServer('bauta_test_settings', { AUTH_ANONYMOUS_ENABLED: 'true' });
  anon = await s.ctx.jwt.anonKey;
  service = await s.ctx.jwt.serviceKey;
});

after(async () => {
  await s.close();
  pwned.close();
});

const req = (method: string, url: string, payload?: unknown, token?: string) =>
  s.app.inject({
    method: method as 'GET',
    url,
    remoteAddress: newIp(),
    headers: { apikey: anon, ...(token && { authorization: `Bearer ${token}` }) },
    ...(payload !== undefined && { payload: payload as object }),
  });
const admin = (method: string, url: string, payload?: unknown) =>
  s.app.inject({
    method: method as 'GET',
    url,
    remoteAddress: '127.0.0.1',
    headers: { apikey: service },
    ...(payload !== undefined && { payload: payload as object }),
  });
async function set(values: Record<string, unknown>) {
  const r = await admin('PATCH', '/admin/v1/settings', { values });
  assert.equal(r.statusCode, 200, r.body);
  return r.json() as { restart_required: string[]; sections: { settings: { key: string }[] }[] };
}
async function signup(email: string, password = PW) {
  return req('POST', '/auth/v1/signup', { email, password });
}
const setting = async (key: string) => {
  const all = (await admin('GET', '/admin/v1/settings')).json() as {
    sections: { settings: Record<string, unknown>[] }[];
  };
  return all.sections.flatMap((x) => x.settings).find((x) => x.key === key)!;
};

test('the catalogue lists every section with values in effect, and never returns secrets', async () => {
  const r = await admin('GET', '/admin/v1/settings');
  assert.equal(r.statusCode, 200, r.body);
  const body = r.json();
  assert.equal(body.editable, true);
  const ids = body.sections.map((x: { id: string }) => x.id);
  for (const id of [
    'auth.signups',
    'auth.email',
    'auth.sessions',
    'auth.protection',
    'auth.providers.github',
    'realtime',
  ])
    assert.ok(ids.includes(id), id);
  const signupSetting = await setting('AUTH_SIGNUP_ENABLED');
  assert.equal(signupSetting.value, true);
  assert.equal(signupSetting.source, 'default');
  assert.equal((await setting('AUTH_ANONYMOUS_ENABLED')).source, 'environment');
  assert.equal((await setting('AUTH_OTP_LENGTH')).value, 6);
  // Users can't read settings.
  assert.equal((await req('GET', '/admin/v1/settings')).statusCode, 403);
  // Only one section.
  const only = (await admin('GET', '/admin/v1/settings?section=auth.providers')).json();
  assert.ok(only.sections.every((x: { id: string }) => x.id.startsWith('auth.providers.')));
});

test('bad values and combinations are refused before anything is stored', async () => {
  const unknown = await admin('PATCH', '/admin/v1/settings', { values: { DATABASE_URL: 'postgres://x' } });
  assert.equal(unknown.statusCode, 400);
  assert.equal(unknown.json().code, 'unknown_setting');
  const range = await admin('PATCH', '/admin/v1/settings', { values: { AUTH_OTP_LENGTH: 4 } });
  assert.equal(range.statusCode, 400);
  assert.equal(range.json().code, 'invalid_setting');
  const type = await admin('PATCH', '/admin/v1/settings', { values: { AUTH_SIGNUP_ENABLED: 'yes' } });
  assert.equal(type.statusCode, 400);
  // Twilio without its credentials doesn't work together.
  const combo = await admin('PATCH', '/admin/v1/settings', { values: { SMS_PROVIDER: 'twilio' } });
  assert.equal(combo.statusCode, 422, combo.body);
  assert.equal(combo.json().code, 'invalid_settings');
  assert.match(combo.json().message, /SMS_TWILIO/);
  const stored = await s.ctx.db.query(`SELECT count(*)::int AS n FROM bauta.settings`);
  assert.equal(stored.rows[0].n, 0);
});

test('turning sign-ups off refuses new users at once; turning the setting back falls back to the environment', async () => {
  await set({ AUTH_SIGNUP_ENABLED: false });
  assert.equal(s.ctx.cfg.auth.signupEnabled, false);
  const r = await signup('closed@example.com');
  assert.equal(r.statusCode, 422, r.body);
  assert.equal(r.json().code, 'signup_disabled');
  // Anonymous sign-ins are a separate switch.
  assert.equal((await req('POST', '/auth/v1/signup', {})).statusCode, 200);
  // Administrators can still create users.
  const created = await admin('POST', '/auth/v1/admin/users', { email: 'made@example.com', password: PW });
  assert.equal(created.statusCode, 200, created.body);
  const st = await setting('AUTH_SIGNUP_ENABLED');
  assert.equal(st.source, 'stored');
  assert.equal(st.updated_by, 'service_role');
  await set({ AUTH_SIGNUP_ENABLED: null });
  assert.equal(s.ctx.cfg.auth.signupEnabled, true);
  assert.equal((await signup('open@example.com')).statusCode, 200);
  const log = await s.ctx.db.query(`SELECT detail FROM bauta.audit_log WHERE action = 'settings.update' ORDER BY id`);
  assert.deepEqual(log.rows[0].detail.keys, ['AUTH_SIGNUP_ENABLED']);
});

test('password policy: length, character classes and leaked passwords', async () => {
  await set({ AUTH_PASSWORD_MIN_LENGTH: 12, AUTH_PASSWORD_REQUIRED_CHARACTERS: 'lower_upper_digits' });
  const short = await signup('pw1@example.com', 'Abc12345');
  assert.equal(short.statusCode, 422);
  assert.match(short.json().message, /at least 12/);
  const classes = await signup('pw2@example.com', 'only lowercase words');
  assert.equal(classes.statusCode, 422);
  assert.match(classes.json().message, /uppercase/);
  assert.equal((await signup('pw3@example.com', 'Good-Password-123')).statusCode, 200);
  await set({ AUTH_PASSWORD_LEAKED_CHECK: true });
  const leaked = await signup('pw4@example.com', 'Leaked-Password-2024');
  assert.equal(leaked.statusCode, 422);
  assert.match(leaked.json().message, /data breach/);
  assert.equal((await signup('pw5@example.com', 'Unleaked-Password-77')).statusCode, 200);
  await set({
    AUTH_PASSWORD_MIN_LENGTH: null,
    AUTH_PASSWORD_REQUIRED_CHARACTERS: null,
    AUTH_PASSWORD_LEAKED_CHECK: null,
  });
});

test('one-time codes use the configured length', async () => {
  await set({ AUTH_OTP_LENGTH: 8 });
  const email = 'code8@example.com';
  assert.equal((await signup(email)).statusCode, 200);
  assert.equal((await req('POST', '/auth/v1/otp', { email, create_user: false })).statusCode, 200);
  const mail = [...s.ctx.auth.mailer.outbox].reverse().find((m) => m.to === email)!;
  const code = /\b(\d{8})\b/.exec(mail.text)?.[1];
  assert.ok(code, mail.text);
  const v = await req('POST', '/auth/v1/verify', { type: 'email', email, token: code });
  assert.equal(v.statusCode, 200, v.body);
  await set({ AUTH_OTP_LENGTH: null });
});

test('sessions: inactivity timeout, time-box and a single session per user', async () => {
  const email = 'sessions@example.com';
  assert.equal((await signup(email)).statusCode, 200);
  const login = async () => {
    const r = await req('POST', '/auth/v1/token?grant_type=password', { email, password: PW });
    assert.equal(r.statusCode, 200, r.body);
    return r.json() as { access_token: string; refresh_token: string };
  };
  const refresh = (t: string) => req('POST', '/auth/v1/token?grant_type=refresh_token', { refresh_token: t });
  const age = (sql: string, family: string) =>
    s.ctx.db.query(`UPDATE auth.refresh_tokens SET created_at = created_at - interval '${sql}' WHERE family = $1`, [
      family,
    ]);
  const familyOf = async (t: string) =>
    (
      await s.ctx.db.query(`SELECT family FROM auth.refresh_tokens WHERE token_hash = $1`, [
        createHash('sha256').update(t).digest('hex'),
      ])
    ).rows[0].family as string;

  await set({ AUTH_SESSION_INACTIVITY_TIMEOUT: 3600 });
  const a = await login();
  const fresh = await refresh(a.refresh_token);
  assert.equal(fresh.statusCode, 200, fresh.body);
  const b = fresh.json();
  await age('2 hours', await familyOf(b.refresh_token));
  const idle = await refresh(b.refresh_token);
  assert.equal(idle.statusCode, 401);
  assert.equal(idle.json().code, 'session_expired');
  // The whole session ended: its access token too.
  assert.equal((await req('GET', '/auth/v1/user', undefined, b.access_token)).statusCode, 401);

  await set({ AUTH_SESSION_INACTIVITY_TIMEOUT: null, AUTH_SESSION_TIMEBOX: 86_400 });
  const c = await login();
  const fam = await familyOf(c.refresh_token);
  const r1 = await refresh(c.refresh_token);
  assert.equal(r1.statusCode, 200);
  await age('2 days', fam);
  const boxed = await refresh(r1.json().refresh_token);
  assert.equal(boxed.statusCode, 401);
  assert.match(boxed.json().message, /maximum lifetime/);

  await set({ AUTH_SESSION_TIMEBOX: null, AUTH_SINGLE_SESSION_PER_USER: true });
  const first = await login();
  const second = await login();
  assert.equal((await refresh(first.refresh_token)).statusCode, 401);
  assert.equal((await req('GET', '/auth/v1/user', undefined, first.access_token)).statusCode, 401);
  assert.equal((await req('GET', '/auth/v1/user', undefined, second.access_token)).statusCode, 200);
  assert.equal((await refresh(second.refresh_token)).statusCode, 200);
  await set({ AUTH_SINGLE_SESSION_PER_USER: null });
});

test('MFA: TOTP enrolment can be switched off and the factor limit changed', async () => {
  const email = 'mfa@example.com';
  const r = await signup(email);
  const token = r.json().access_token as string;
  await set({ AUTH_MFA_TOTP_ENABLED: false });
  const off = await req('POST', '/auth/v1/factors', { factor_type: 'totp' }, token);
  assert.equal(off.statusCode, 422);
  assert.equal(off.json().code, 'mfa_totp_enroll_disabled');
  await set({ AUTH_MFA_TOTP_ENABLED: null, AUTH_MFA_MAX_FACTORS: 1 });
  const one = await req('POST', '/auth/v1/factors', { factor_type: 'totp', friendly_name: 'a' }, token);
  assert.equal(one.statusCode, 200, one.body);
  const two = await req('POST', '/auth/v1/factors', { factor_type: 'totp', friendly_name: 'b' }, token);
  assert.equal(two.statusCode, 422);
  assert.equal(two.json().code, 'too_many_factors');
  await set({ AUTH_MFA_MAX_FACTORS: null });
});

test('secrets are sealed in the database and never returned; the email test uses the mailer in effect', async () => {
  await set({ AUTH_CAPTCHA_SECRET: 'cap-secret-value-123' });
  const row = await s.ctx.db.query(`SELECT value, secret FROM bauta.settings WHERE key = 'AUTH_CAPTCHA_SECRET'`);
  assert.equal(row.rows[0].secret, true);
  assert.ok(!row.rows[0].value.includes('cap-secret-value-123'));
  const st = await setting('AUTH_CAPTCHA_SECRET');
  assert.equal(st.value, null);
  assert.equal(st.is_set, true);
  const audit = await s.ctx.db.query(
    `SELECT detail FROM bauta.audit_log WHERE action = 'settings.update' ORDER BY id DESC LIMIT 1`,
  );
  assert.equal(audit.rows[0].detail.values.AUTH_CAPTCHA_SECRET, '(secret)');
  await set({ AUTH_CAPTCHA_SECRET: null });

  const sent = await admin('POST', '/admin/v1/settings/test-email', { to: 'ops@example.com' });
  assert.equal(sent.statusCode, 200, sent.body);
  assert.equal(sent.json().mode, 'memory');
  assert.ok(s.ctx.auth.mailer.outbox.some((m) => m.to === 'ops@example.com' && /test email/.test(m.subject)));
  // Switching to an SMTP server that isn't there: the test reports the failure.
  await set({ SMTP_URL: 'smtp://user:pass@127.0.0.1:1' });
  assert.equal(s.ctx.auth.mailer.mode, 'smtp');
  const bad = await admin('POST', '/admin/v1/settings/test-email', { to: 'ops@example.com' });
  assert.equal(bad.statusCode, 502);
  assert.equal(bad.json().code, 'smtp_error');
  await set({ SMTP_URL: null });
  assert.equal(s.ctx.auth.mailer.mode, 'memory');
});

test('settings that need a restart are stored but the running server keeps its value', async () => {
  const r = await set({ API_SCHEMAS: 'public,api' });
  assert.deepEqual(r.restart_required, ['API_SCHEMAS']);
  assert.deepEqual(s.ctx.cfg.apiSchemas, ['public']);
  const st = await setting('API_SCHEMAS');
  assert.equal(st.pending_restart, true);
  assert.deepEqual(st.value, ['public', 'api']);
  // A server starting now (the same database and environment) uses it.
  const cfg = loadConfig();
  const store = new SettingsStore(s.ctx.db, cfg, () => {});
  await store.load(true);
  assert.deepEqual(cfg.apiSchemas, ['public', 'api']);
  assert.equal(store.state('API_SCHEMAS').pendingRestart, false);
  await set({ API_SCHEMAS: null });
  assert.equal((await setting('API_SCHEMAS')).pending_restart, false);
});

test('live settings reach services that hold the configuration: CORS and realtime limits', async () => {
  await set({ CORS_ORIGINS: ['https://app.example.com'], REALTIME_MAX_CHANNELS_PER_CONNECTION: 3 });
  assert.equal(s.ctx.cfg.realtime.maxChannelsPerConnection, 3);
  const ok = await s.app.inject({ method: 'GET', url: '/health', headers: { origin: 'https://app.example.com' } });
  assert.equal(ok.headers['access-control-allow-origin'], 'https://app.example.com');
  const other = await s.app.inject({ method: 'GET', url: '/health', headers: { origin: 'https://evil.example' } });
  assert.equal(other.headers['access-control-allow-origin'], undefined);
  await set({ CORS_ORIGINS: null, REALTIME_MAX_CHANNELS_PER_CONNECTION: null });
  const any = await s.app.inject({ method: 'GET', url: '/health', headers: { origin: 'https://evil.example' } });
  assert.equal(any.headers['access-control-allow-origin'], '*');
});

test('SETTINGS_EDITABLE=false keeps the environment the only source', async () => {
  const cfg = loadConfig({ ...process.env, SETTINGS_EDITABLE: 'false' });
  const store = new SettingsStore(s.ctx.db, cfg, () => {});
  assert.equal(store.editable, false);
});
