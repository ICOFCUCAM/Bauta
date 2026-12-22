import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { base32Decode, currentStep, totp } from '../../src/auth/mfa.js';
import { networkOf } from '../../src/auth/devices.js';
import type { Server } from '../../src/server.js';
import { freshServer } from './helpers.js';

let s: Server;
let anon: string;
let service: string;

before(async () => {
  s = await freshServer('bauta_test_device_trust', { AUTH_EMAIL_CONFIRM: 'false', AUTH_EMAIL_RATE_LIMIT: '0' });
  anon = await s.ctx.jwt.anonKey;
  service = await s.ctx.jwt.serviceKey;
  await s.ctx.db.query(`
    CREATE TABLE public.notes (id int PRIMARY KEY, body text);
    INSERT INTO public.notes VALUES (1, 'hello');
    GRANT SELECT ON public.notes TO authenticated;
  `);
  await s.ctx.schema.load();
});

after(async () => {
  await s.close();
  for (const k of ['AUTH_EMAIL_CONFIRM', 'AUTH_EMAIL_RATE_LIMIT']) delete process.env[k];
});

interface Opts {
  payload?: object;
  token?: string;
  ip?: string;
  device?: string;
  ua?: string;
  admin?: boolean;
}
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
      'user-agent': o.ua ?? 'Mozilla/5.0 (X11; Linux x86_64) Firefox/130.0',
    },
  });
const claimsOf = (jwt: string) => JSON.parse(Buffer.from(jwt.split('.')[1], 'base64url').toString());
const mails = (to: string) => s.ctx.auth.mailer.outbox.filter((m) => m.to === to);
const settle = () => new Promise((r) => setTimeout(r, 50));
const PASSWORD = 'device trust passphrase';
const signIn = (email: string, o: Opts = {}, password = PASSWORD) =>
  call('POST', '/auth/v1/token?grant_type=password', { ...o, payload: { email, password } });

async function riskEvents(userId: string) {
  await s.ctx.sentinel.flush();
  return (
    await s.ctx.db.query(
      `SELECT detail FROM sentinel.events WHERE kind = 'risky_sign_in' AND detail->>'user_id' = $1 ORDER BY at, id`,
      [userId],
    )
  ).rows.map((r) => r.detail as { signals: string[]; action: string });
}

test('networks: /24 for IPv4, /48 for IPv6', () => {
  assert.equal(networkOf('203.0.113.77'), '203.0.113.0/24');
  assert.equal(networkOf('::ffff:203.0.113.77'), '203.0.113.0/24');
  assert.equal(networkOf('2001:db8:abcd:12::1'), '2001:db8:abcd::/48');
  assert.equal(networkOf('2001:db8::1'), '2001:db8:0::/48');
  assert.equal(networkOf('nonsense'), null);
});

test('without a device id the Supabase flows work and the device is told apart by its user agent', async () => {
  const up = await call('POST', '/auth/v1/signup', { payload: { email: 'plain@example.com', password: PASSWORD } });
  assert.equal(up.statusCode, 200, up.body);
  const first = claimsOf(up.json().access_token);
  assert.match(first.device_id, /^[0-9a-f-]{36}$/);
  assert.equal(first.new_device, true);

  const again = await signIn('plain@example.com');
  assert.equal(again.statusCode, 200, again.body);
  const c = claimsOf(again.json().access_token);
  assert.equal(c.device_id, first.device_id, 'same user agent: same device');
  assert.equal(c.new_device, undefined);

  const list = await call('GET', '/auth/v1/devices', { token: again.json().access_token });
  assert.equal(list.statusCode, 200, list.body);
  assert.equal(list.json().length, 1);
  assert.equal(list.json()[0].identified, false);
  assert.equal(list.json()[0].current, true);
  assert.equal(list.json()[0].sessions, 2);
  assert.equal('fingerprint' in list.json()[0], false, 'the fingerprint is never shown');

  // Refreshing keeps the device and claims no new device.
  const r = await call('POST', '/auth/v1/token?grant_type=refresh_token', {
    payload: { refresh_token: again.json().refresh_token },
  });
  assert.equal(claimsOf(r.json().access_token).device_id, first.device_id);
  assert.equal(claimsOf(r.json().access_token).new_device, undefined);
});

test('a new device and network is risky: Sentinel records it and, with notify, the user gets the new sign-in email', async () => {
  s.ctx.cfg.auth.devices.riskAction = 'notify';
  try {
    const up = await call('POST', '/auth/v1/signup', {
      payload: { email: 'risk@example.com', password: PASSWORD },
      device: 'laptop-0000-1111',
      ip: '198.51.100.5',
    });
    const userId = up.json().user.id as string;
    // Same device, another address in the same network: nothing to report.
    assert.equal(
      (await signIn('risk@example.com', { device: 'laptop-0000-1111', ip: '198.51.100.9' })).statusCode,
      200,
    );
    assert.deepEqual(await riskEvents(userId), []);

    const phone = await signIn('risk@example.com', {
      device: 'phone-2222-3333',
      ip: '203.0.113.40',
      ua: 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) Safari/604.1',
    });
    assert.equal(phone.statusCode, 200, phone.body);
    assert.equal(claimsOf(phone.json().access_token).new_device, true);
    const ev = await riskEvents(userId);
    assert.equal(ev.length, 1);
    assert.deepEqual(ev[0].signals, ['new_device', 'new_network']);
    assert.equal(ev[0].action, 'notify');
    await settle();
    const mail = mails('risk@example.com').find((m) => m.subject === 'New sign-in to your account');
    assert.ok(mail, 'notice sent');
    assert.match(mail.text, /Safari on iOS at IP address 203\.0\.113\.40 \(a new device, a new network\)/);

    const audit = await s.ctx.db.query(
      `SELECT payload FROM auth.audit_log_entries WHERE payload->>'action' = 'risky_sign_in' AND payload->>'actor_id' = $1`,
      [userId],
    );
    assert.equal(audit.rowCount, 1);
  } finally {
    s.ctx.cfg.auth.devices.riskAction = 'none';
  }
});

test('failed attempts before a sign-in are a signal; the new sign-in template can be replaced', async () => {
  s.ctx.cfg.auth.devices.riskAction = 'notify';
  try {
    const tpl = await call('PUT', '/admin/v1/auth/email-templates/new_sign_in_notification', {
      admin: true,
      payload: {
        subject: 'Was it you?',
        html: '<p>{{ .Reasons }} from {{ .IP }}</p>',
        text_body: '{{ .Reasons }} from {{ .IP }}',
      },
    });
    assert.equal(tpl.statusCode, 200, tpl.body);
    const up = await call('POST', '/auth/v1/signup', {
      payload: { email: 'fails@example.com', password: PASSWORD },
      device: 'desk-4444-5555',
      ip: '192.0.2.50',
    });
    for (let i = 0; i < 3; i++)
      assert.equal(
        (await signIn('fails@example.com', { device: 'desk-4444-5555', ip: '192.0.2.50' }, 'wrong one')).statusCode,
        400,
      );
    assert.equal((await signIn('fails@example.com', { device: 'desk-4444-5555', ip: '192.0.2.50' })).statusCode, 200);
    const ev = await riskEvents(up.json().user.id);
    assert.deepEqual(ev.at(-1)?.signals, ['recent_failures']);
    await settle();
    assert.ok(
      mails('fails@example.com').some(
        (m) => m.subject === 'Was it you?' && m.text === 'after failed sign-in attempts from 192.0.2.50',
      ),
    );
    // The failures were judged once: the next sign-in is clean.
    assert.equal((await signIn('fails@example.com', { device: 'desk-4444-5555', ip: '192.0.2.50' })).statusCode, 200);
    assert.equal((await riskEvents(up.json().user.id)).length, 1);
  } finally {
    s.ctx.cfg.auth.devices.riskAction = 'none';
    await s.app.inject({
      method: 'DELETE',
      url: '/admin/v1/auth/email-templates/new_sign_in_notification',
      headers: { apikey: service, authorization: `Bearer ${service}` },
    });
  }
});

test('with mfa, a risky sign-in of a user with a factor works only on the MFA endpoints until aal2', async () => {
  s.ctx.cfg.auth.devices.riskAction = 'mfa';
  try {
    const home = { device: 'home-6666-7777', ip: '192.0.2.70' };
    const up = await call('POST', '/auth/v1/signup', {
      ...home,
      payload: { email: 'step@example.com', password: PASSWORD },
    });
    const token = up.json().access_token as string;
    const enroll = await call('POST', '/auth/v1/factors', { token, payload: { factor_type: 'totp' } });
    assert.equal(enroll.statusCode, 200, enroll.body);
    const { id, totp: t } = enroll.json();
    const ch0 = (await call('POST', `/auth/v1/factors/${id}/challenge`, { token })).json();
    const v0 = await call('POST', `/auth/v1/factors/${id}/verify`, {
      token,
      payload: { challenge_id: ch0.id, code: totp(base32Decode(t.secret), currentStep()) },
    });
    assert.equal(v0.statusCode, 200, v0.body);

    // Known device and network: no step-up.
    const known = await signIn('step@example.com', home);
    assert.equal(claimsOf(known.json().access_token).step_up_required, undefined);
    assert.equal((await call('GET', '/rest/v1/notes', { token: known.json().access_token })).statusCode, 200);

    const away = await signIn('step@example.com', { device: 'cafe-8888-9999', ip: '203.0.113.90' });
    assert.equal(away.statusCode, 200, away.body);
    const pending = away.json().access_token as string;
    assert.equal(claimsOf(pending).step_up_required, true);
    assert.equal(claimsOf(pending).aal, 'aal1');
    const blocked = await call('GET', '/rest/v1/notes', { token: pending });
    assert.equal(blocked.statusCode, 403, blocked.body);
    assert.equal(blocked.json().code ?? blocked.json().error, 'mfa_step_up_required');
    assert.equal((await call('GET', '/auth/v1/user', { token: pending })).statusCode, 200);
    assert.deepEqual((await call('GET', '/auth/v1/factors/aal', { token: pending })).json().next_level, 'aal2');

    // A refresh keeps the restriction.
    const refreshed = await call('POST', '/auth/v1/token?grant_type=refresh_token', {
      payload: { refresh_token: away.json().refresh_token },
    });
    const pending2 = refreshed.json().access_token as string;
    assert.equal(claimsOf(pending2).step_up_required, true);

    const ch = (await call('POST', `/auth/v1/factors/${id}/challenge`, { token: pending2 })).json();
    const ok = await call('POST', `/auth/v1/factors/${id}/verify`, {
      token: pending2,
      payload: { challenge_id: ch.id, code: totp(base32Decode(t.secret), currentStep() + 1) },
    });
    assert.equal(ok.statusCode, 200, ok.body);
    const upgraded = claimsOf(ok.json().access_token);
    assert.equal(upgraded.aal, 'aal2');
    assert.equal(upgraded.step_up_required, undefined);
    assert.equal(upgraded.device_id, claimsOf(pending).device_id);
    assert.equal((await call('GET', '/rest/v1/notes', { token: ok.json().access_token })).statusCode, 200);
    const after = await call('POST', '/auth/v1/token?grant_type=refresh_token', {
      payload: { refresh_token: ok.json().refresh_token },
    });
    assert.equal(claimsOf(after.json().access_token).step_up_required, undefined);

    // A user without a factor is told by email instead.
    await call('POST', '/auth/v1/signup', { ...home, payload: { email: 'nofactor@example.com', password: PASSWORD } });
    const nf = await signIn('nofactor@example.com', { device: 'cafe-8888-9999', ip: '203.0.113.90' });
    assert.equal(claimsOf(nf.json().access_token).step_up_required, undefined);
    await settle();
    assert.ok(mails('nofactor@example.com').some((m) => m.subject === 'New sign-in to your account'));
  } finally {
    s.ctx.cfg.auth.devices.riskAction = 'none';
  }
});

test('signing a device out ends its sessions; admins list and revoke devices too', async () => {
  const up = await call('POST', '/auth/v1/signup', {
    payload: { email: 'revoke@example.com', password: PASSWORD },
    device: 'tablet-aaaa-bbbb',
  });
  const userId = up.json().user.id as string;
  const other = await signIn('revoke@example.com', { device: 'tv-cccc-dddd' });
  const list = (await call('GET', '/auth/v1/devices', { token: up.json().access_token })).json() as {
    id: string;
    current: boolean;
    identified: boolean;
  }[];
  assert.equal(list.length, 2);
  assert.ok(list.every((d) => d.identified));
  const tv = list.find((d) => !d.current)!;
  assert.equal(tv.id, claimsOf(other.json().access_token).device_id);

  assert.equal((await call('DELETE', `/auth/v1/devices/${tv.id}`, { token: up.json().access_token })).statusCode, 204);
  const gone = await call('GET', '/auth/v1/user', { token: other.json().access_token });
  assert.equal(gone.statusCode, 401, 'its access token stops working at once');
  const r = await call('POST', '/auth/v1/token?grant_type=refresh_token', {
    payload: { refresh_token: other.json().refresh_token },
  });
  assert.equal(r.statusCode, 401);
  assert.equal((await call('GET', '/auth/v1/user', { token: up.json().access_token })).statusCode, 200);
  assert.equal(
    (await call('DELETE', `/auth/v1/devices/${tv.id}`, { token: up.json().access_token })).json().code ??
      'device_not_found',
    'device_not_found',
  );

  // Signing in again from it is a new device.
  const back = await signIn('revoke@example.com', { device: 'tv-cccc-dddd' });
  assert.equal(claimsOf(back.json().access_token).new_device, true);

  const adminList = await call('GET', `/auth/v1/admin/users/${userId}/devices`, { admin: true });
  assert.equal(adminList.statusCode, 200, adminList.body);
  assert.equal(adminList.json().length, 2);
  assert.equal((await call('GET', `/auth/v1/admin/users/${userId}/devices`)).statusCode, 403);
  const tablet = adminList.json().find((d: { id: string }) => d.id === claimsOf(up.json().access_token).device_id);
  const del = await call('DELETE', `/auth/v1/admin/users/${userId}/devices/${tablet.id}`, { admin: true });
  assert.equal(del.statusCode, 204, del.body);
  assert.equal((await call('GET', '/auth/v1/user', { token: up.json().access_token })).statusCode, 401);
  const logged = await s.ctx.db.query(`SELECT 1 FROM bauta.audit_log WHERE action = 'user.device.revoke'`);
  assert.equal(logged.rowCount, 1);
});

test('device tracking can be turned off', async () => {
  s.ctx.cfg.auth.devices.tracking = false;
  try {
    const up = await call('POST', '/auth/v1/signup', { payload: { email: 'off@example.com', password: PASSWORD } });
    assert.equal(claimsOf(up.json().access_token).device_id, undefined);
    assert.deepEqual((await call('GET', '/auth/v1/devices', { token: up.json().access_token })).json(), []);
  } finally {
    s.ctx.cfg.auth.devices.tracking = true;
  }
});
