import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { createServer as createHttp, type IncomingMessage } from 'node:http';
import type { Server } from '../../src/server.js';
import { freshServer, newIp } from './helpers.js';

let s: Server;
let anon: string;
let service: string;

before(async () => {
  s = await freshServer('stopalava_test_phone', {
    SMS_PROVIDER: 'memory',
    AUTH_SMS_RATE_LIMIT: '0',
    SMS_TEMPLATE: 'Your Example code: {code}',
  });
  anon = await s.ctx.jwt.anonKey;
  service = await s.ctx.jwt.serviceKey;
});

after(async () => {
  await s.close();
  for (const k of ['SMS_PROVIDER', 'AUTH_SMS_RATE_LIMIT', 'SMS_TEMPLATE']) delete process.env[k];
});

const sms = () => s.ctx.cfg.auth.sms;
beforeEach(async () => {
  // Each test starts with a clean SMS history and default limits.
  await s.ctx.db.query(`TRUNCATE auth.sms_log`);
  Object.assign(sms(), {
    provider: 'memory',
    allowedCountries: [],
    maxPerIpPerHour: 10,
    maxPerHour: 200,
    rateLimitSec: 0,
  });
});

const post = (url: string, payload: object, opts: { token?: string; ip?: string } = {}) =>
  s.app.inject({
    method: 'POST',
    url,
    payload,
    remoteAddress: opts.ip ?? newIp(),
    headers: { apikey: anon, ...(opts.token && { authorization: `Bearer ${opts.token}` }) },
  });
const lastSms = (to: string) => [...s.ctx.auth.sms.outbox].reverse().find((m) => m.to === to);
const codeFor = (to: string) => /(\d{6})/.exec(lastSms(to)!.body)![1];
const claimsOf = (jwt: string) => JSON.parse(Buffer.from(jwt.split('.')[1], 'base64url').toString());

test('settings advertise phone sign-in and passkeys', async () => {
  const r = await s.app.inject({ method: 'GET', url: '/auth/v1/settings', headers: { apikey: anon } });
  assert.equal(r.json().external.phone, true);
  assert.equal(r.json().sms_provider, 'memory');
  assert.equal(r.json().passkeys.rp_id, 'localhost');
});

test('sign in with an SMS code; the user is created on first use', async () => {
  const r = await post('/auth/v1/otp', { phone: '+1 (415) 555-0100' });
  assert.equal(r.statusCode, 200, r.body);
  const msg = lastSms('+14155550100')!;
  assert.match(msg.body, /^Your Example code: \d{6}$/);

  const v = await post('/auth/v1/verify', { phone: '+14155550100', token: codeFor('+14155550100'), type: 'sms' });
  assert.equal(v.statusCode, 200, v.body);
  const c = claimsOf(v.json().access_token);
  assert.equal(c.phone, '+14155550100');
  assert.equal(c.amr.at(-1).method, 'otp');
  assert.deepEqual(c.app_metadata.providers, ['phone']);
  assert.ok(v.json().user.phone_confirmed_at);

  // Codes are single-use.
  const again = await post('/auth/v1/verify', { phone: '+14155550100', token: codeFor('+14155550100'), type: 'sms' });
  assert.equal(again.json().error, 'otp_expired');
});

test('wrong codes burn the code after 5 tries', async () => {
  await post('/auth/v1/otp', { phone: '+14155550101' });
  const code = codeFor('+14155550101');
  const wrong = code === '000000' ? '111111' : '000000';
  for (let i = 0; i < 5; i++) {
    const r = await post('/auth/v1/verify', { phone: '+14155550101', token: wrong, type: 'sms' });
    assert.equal(r.json().error, 'otp_expired');
  }
  const r = await post('/auth/v1/verify', { phone: '+14155550101', token: code, type: 'sms' });
  assert.equal(r.json().error, 'otp_expired', 'the right code no longer works');
});

test('phone + password sign-up is confirmed by SMS before password sign-in works', async () => {
  const PW = 'phone test passphrase';
  const up = await post('/auth/v1/signup', { phone: '+447700900123', password: PW });
  assert.equal(up.statusCode, 200, up.body);
  assert.equal(up.json().session, null);

  const early = await post('/auth/v1/token?grant_type=password', { phone: '+447700900123', password: PW });
  assert.equal(early.json().error, 'phone_not_confirmed');

  const v = await post('/auth/v1/verify', { phone: '+447700900123', token: codeFor('+447700900123'), type: 'sms' });
  assert.equal(v.statusCode, 200, v.body);

  const ok = await post('/auth/v1/token?grant_type=password', { phone: '+44 7700 900123', password: PW });
  assert.equal(ok.statusCode, 200, ok.body);
  assert.equal(claimsOf(ok.json().access_token).amr.at(-1).method, 'password');

  const bad = await post('/auth/v1/token?grant_type=password', { phone: '+447700900123', password: 'wrong guess 123' });
  assert.equal(bad.json().error, 'invalid_credentials');
  const dup = await post('/auth/v1/signup', { phone: '+447700900123', password: PW });
  assert.equal(dup.json().error, 'user_already_exists');
});

test('pre-hijacking: a password set before the owner signed in by SMS stops working', async () => {
  const atk = 'attacker chosen passphrase';
  assert.equal((await post('/auth/v1/signup', { phone: '+447700900555', password: atk })).statusCode, 200);
  // The real owner of the number signs in with an SMS code (not the sign-up confirmation).
  assert.equal((await post('/auth/v1/otp', { phone: '+447700900555' })).statusCode, 200);
  const v = await post('/auth/v1/verify', { phone: '+447700900555', token: codeFor('+447700900555'), type: 'sms' });
  assert.equal(v.statusCode, 200, v.body);
  const login = await post('/auth/v1/token?grant_type=password', { phone: '+447700900555', password: atk });
  assert.equal(login.json().error, 'invalid_credentials');
});

test('changing the phone number requires a code sent to the new number', async () => {
  await post('/auth/v1/otp', { phone: '+14155550102' });
  const token = (
    await post('/auth/v1/verify', { phone: '+14155550102', token: codeFor('+14155550102'), type: 'sms' })
  ).json().access_token;

  const put = await s.app.inject({
    method: 'PUT',
    url: '/auth/v1/user',
    payload: { phone: '+14155550199' },
    headers: { apikey: anon, authorization: `Bearer ${token}` },
  });
  assert.equal(put.statusCode, 200, put.body);
  assert.ok(put.json().phone_change_sent_at);
  assert.equal(put.json().phone, '+14155550102', 'unchanged until confirmed');

  const v = await post('/auth/v1/verify', {
    phone: '+14155550199',
    token: codeFor('+14155550199'),
    type: 'phone_change',
  });
  assert.equal(v.statusCode, 200, v.body);
  assert.equal(v.json().user.phone, '+14155550199');

  // A number that belongs to someone else can't be taken.
  await post('/auth/v1/otp', { phone: '+14155550103' });
  const taken = await s.app.inject({
    method: 'PUT',
    url: '/auth/v1/user',
    payload: { phone: '+14155550103' },
    headers: { apikey: anon, authorization: `Bearer ${v.json().access_token}` },
  });
  assert.equal(taken.json().error, 'phone_exists');
});

test('without create_user, unknown numbers get no SMS and no hint that they are unknown', async () => {
  const r = await post('/auth/v1/otp', { phone: '+14155550177', create_user: false });
  assert.equal(r.statusCode, 200);
  assert.deepEqual(r.json(), {});
  assert.equal(lastSms('+14155550177'), undefined);
});

test('per-number interval: a second code within the interval is refused', async () => {
  sms().rateLimitSec = 60;
  assert.equal((await post('/auth/v1/otp', { phone: '+14155550104' })).statusCode, 200);
  const again = await post('/auth/v1/otp', { phone: '+14155550104' });
  assert.equal(again.statusCode, 429);
  assert.equal(again.json().error, 'over_sms_send_rate_limit');
});

test('SMS pumping: requests to a range of consecutive numbers are cut off, even from many IPs', async () => {
  // Five numbers in the range +44 7700 900 xxx succeed, each from a different IP.
  for (let i = 0; i < 5; i++) {
    const r = await post('/auth/v1/otp', { phone: `+4477009002${String(i).padStart(2, '0')}` });
    assert.equal(r.statusCode, 200, r.body);
  }
  const sixth = await post('/auth/v1/otp', { phone: '+447700900299' });
  assert.equal(sixth.statusCode, 429);
  assert.equal(lastSms('+447700900299'), undefined, 'nothing was sent');
  // Other numbers are unaffected.
  assert.equal((await post('/auth/v1/otp', { phone: '+447700901399' })).statusCode, 200);

  await s.ctx.sentinel.flush();
  const ev = await s.ctx.db.query(`SELECT * FROM sentinel.events WHERE kind = 'sms_pumping_range'`);
  assert.equal(ev.rowCount, 1);
  assert.equal(ev.rows[0].category, 'sms_pumping');
});

test('SMS caps hold under concurrent requests', async () => {
  Object.assign(sms(), { maxPerIpPerHour: 3 });
  const ip = newIp();
  const before = s.ctx.auth.sms.outbox.length;
  // Fifteen numbers in different ranges, all at once from one IP.
  const rs = await Promise.all(
    Array.from({ length: 15 }, (_, i) => post('/auth/v1/otp', { phone: `+1212${i}5${i}5${i}5${i}` }, { ip })),
  );
  const sent = s.ctx.auth.sms.outbox.length - before;
  assert.equal(sent, 3, rs.map((r) => r.statusCode).join(','));
  assert.equal(rs.filter((r) => r.statusCode === 429).length, 12);
});

test('SMS pumping: one IP asking for many numbers is flagged, then capped', async () => {
  const ip = newIp();
  for (let i = 0; i < 10; i++) {
    // Spread over different ranges so only the per-IP rules apply.
    const r = await post('/auth/v1/otp', { phone: `+1415${i}0${i}0${i}0${i}` }, { ip });
    assert.equal(r.statusCode, 200, r.body);
  }
  const over = await post('/auth/v1/otp', { phone: '+14169999999' }, { ip });
  assert.equal(over.statusCode, 429);
  await s.ctx.sentinel.flush();
  const kinds = (await s.ctx.db.query(`SELECT kind FROM sentinel.events WHERE ip = $1`, [ip])).rows.map((r) => r.kind);
  assert.ok(kinds.includes('sms_many_numbers'));
  assert.ok(kinds.includes('sms_ip_limit'));
});

test('SMS pumping: a global hourly ceiling and a country allow-list', async () => {
  sms().allowedCountries = ['1'];
  const uk = await post('/auth/v1/otp', { phone: '+447700900555' });
  assert.equal(uk.json().error, 'sms_country_not_allowed');
  assert.equal((await post('/auth/v1/otp', { phone: '+14155550160' })).statusCode, 200);

  sms().maxPerHour = 1;
  const capped = await post('/auth/v1/otp', { phone: '+14155550161' });
  assert.equal(capped.statusCode, 429);

  // The SMS log never stores phone numbers in clear text.
  const log = await s.ctx.db.query(`SELECT * FROM auth.sms_log`);
  assert.ok(log.rows.every((r) => !JSON.stringify(r).includes('4155550160')));
});

test('the Twilio, Vonage and webhook senders send the right requests', async () => {
  const seen: { url: string; headers: IncomingMessage['headers']; body: string }[] = [];
  const srv = createHttp((req, res) => {
    let body = '';
    req.on('data', (d) => (body += d));
    req.on('end', () => {
      seen.push({ url: req.url!, headers: req.headers, body });
      res.setHeader('content-type', 'application/json');
      res.end(req.url === '/sms/json' ? JSON.stringify({ messages: [{ status: '0' }] }) : '{}');
    });
  });
  await new Promise<void>((r) => srv.listen(0, '127.0.0.1', () => r()));
  const base = `http://127.0.0.1:${(srv.address() as { port: number }).port}`;
  try {
    Object.assign(sms(), {
      provider: 'twilio',
      twilio: { accountSid: 'AC123', authToken: 'tok', from: '+15005550006', apiUrl: base },
    });
    assert.equal((await post('/auth/v1/otp', { phone: '+14155550170' })).statusCode, 200);
    const t = seen.at(-1)!;
    assert.equal(t.url, '/2010-04-01/Accounts/AC123/Messages.json');
    assert.equal(t.headers.authorization, `Basic ${Buffer.from('AC123:tok').toString('base64')}`);
    const form = new URLSearchParams(t.body);
    assert.equal(form.get('To'), '+14155550170');
    assert.equal(form.get('From'), '+15005550006');
    assert.match(form.get('Body')!, /^Your Example code: \d{6}$/);

    Object.assign(sms(), {
      provider: 'vonage',
      vonage: { apiKey: 'k', apiSecret: 's', from: 'Example', apiUrl: base },
    });
    assert.equal((await post('/auth/v1/otp', { phone: '+14155550171' })).statusCode, 200);
    const v = new URLSearchParams(seen.at(-1)!.body);
    assert.equal(v.get('to'), '14155550171');
    assert.equal(v.get('from'), 'Example');

    const secret = 'x'.repeat(40);
    Object.assign(sms(), { provider: 'webhook', webhook: { url: `${base}/send-sms`, secret } });
    assert.equal((await post('/auth/v1/otp', { phone: '+14155550172' })).statusCode, 200);
    const w = seen.at(-1)!;
    const body = JSON.parse(w.body);
    assert.equal(body.phone, '+14155550172');
    assert.match(body.otp, /^\d{6}$/);
    const [, ts, sig] = /^t=(\d+),v1=([0-9a-f]+)$/.exec(String(w.headers['x-stopalava-signature']))!;
    assert.equal(sig, createHmac('sha256', secret).update(`${ts}.${w.body}`).digest('hex'));

    // A provider failure is reported, and no code is left behind.
    srv.removeAllListeners('request');
    srv.on('request', (_req, res) => {
      res.statusCode = 500;
      res.end('down');
    });
    const fail = await post('/auth/v1/otp', { phone: '+14155550173' });
    assert.equal(fail.statusCode, 502);
    assert.equal(fail.json().error, 'sms_send_failed');
    const left = await s.ctx.db.query(`SELECT 1 FROM auth.one_time_tokens WHERE phone = '+14155550173'`);
    assert.equal(left.rowCount, 0);
  } finally {
    srv.close();
  }
});

test('admins can create phone users', async () => {
  const r = await s.app.inject({
    method: 'POST',
    url: '/auth/v1/admin/users',
    payload: { phone: '+14155550180', password: 'admin made passphrase' },
    headers: { apikey: service },
  });
  assert.equal(r.statusCode, 200, r.body);
  assert.equal(r.json().phone, '+14155550180');
  assert.ok(r.json().phone_confirmed_at);
  assert.equal(r.json().email, null);
  const audit = await s.ctx.db.query(`SELECT detail FROM stopalava.audit_log WHERE action = 'user.create'`);
  assert.equal(audit.rows[0].detail.phone, '+14*****0180', 'the audit log masks the number');
});

test('phone sign-in is off unless an SMS provider is configured', async () => {
  sms().provider = 'none';
  const r = await post('/auth/v1/otp', { phone: '+14155550190' });
  assert.equal(r.json().error, 'phone_provider_disabled');
  const v = await post('/auth/v1/verify', { phone: '+14155550190', token: '123456', type: 'email' });
  assert.equal(v.statusCode, 400);
});

test('Sentinel reports SMS pumping and flags risky SMS settings', async () => {
  Object.assign(sms(), { provider: 'twilio', allowedCountries: [] });
  const env = s.ctx.cfg.env;
  try {
    const ids = (await s.ctx.auditor.audit()).map((f) => f.id);
    assert.ok(ids.includes('sms-any-country'));
    s.ctx.cfg.env = 'production';
    sms().provider = 'log';
    assert.ok((await s.ctx.auditor.audit()).some((f) => f.id === 'sms-log-provider' && f.level === 'high'));
  } finally {
    s.ctx.cfg.env = env;
  }
  s.ctx.sentinel.record({ ip: '10.9.9.9', kind: 'sms_pumping_range', category: 'sms_pumping', severity: 4 });
  await s.ctx.sentinel.flush();
  const report = await s.ctx.auditor.threatReport(1);
  assert.ok(report.recommendations.some((r: string) => r.startsWith('[sms_pumping]')));
});
