import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  BEGIN,
  END,
  LicenceError,
  generateSigningKey,
  signLicence,
  statusOf,
  verifyLicence,
  type LicencePayload,
} from '../../src/licensing/format.js';

const key = generateSigningKey();
const other = generateSigningKey();
const trusted = { 'test-1': key.publicKey };
const INSTALL = '0b9d5e8e-6b0e-4d3f-9a59-2f2a5d1c7e11';
const DAY = 86_400_000;
const T0 = Date.parse('2027-01-01T00:00:00Z');

const payload = (over: Partial<LicencePayload> = {}): LicencePayload => ({
  v: 1,
  kid: 'test-1',
  id: 'lic_test123456',
  licensee: 'Acme Ltd',
  plan: 'professional',
  edition: 'self-hosted',
  installations: [INSTALL],
  entitlements: { production_installations: 1, projects: 5, studio_members: null, features: ['advanced_sentinel'] },
  issued_at: new Date(T0).toISOString(),
  starts_at: new Date(T0).toISOString(),
  expires_at: new Date(T0 + 365 * DAY).toISOString(),
  grace_days: 30,
  ...over,
});

const code = (fn: () => unknown) => {
  try {
    fn();
  } catch (e) {
    assert.ok(e instanceof LicenceError, String(e));
    return e.code;
  }
  assert.fail('expected a LicenceError');
};

test('a signed licence verifies, survives re-wrapping, and round-trips its payload', () => {
  const text = signLicence(payload(), key.privateKeyPem);
  assert.ok(text.startsWith(`${BEGIN}\n`) && text.trimEnd().endsWith(END));
  assert.deepEqual(verifyLicence(text, trusted), payload());
  // Pasted with Windows line endings, indentation and surrounding text: still fine.
  const messy = `Here is your licence:\r\n  ${text.replace(/\n/g, '\r\n    ')}\r\nThanks`;
  assert.equal(verifyLicence(messy, trusted).id, 'lic_test123456');
});

test('altered, foreign-signed, damaged or untrusted licences are refused', () => {
  const text = signLicence(payload(), key.privateKeyPem);
  // Change the plan inside the payload but keep the signature.
  const token = text.slice(BEGIN.length, text.indexOf(END)).replace(/\s+/g, '');
  const [, sig] = token.split('.');
  const forged = Buffer.from(JSON.stringify(payload({ plan: 'enterprise' }))).toString('base64url');
  assert.equal(
    code(() => verifyLicence(`${BEGIN}\n${forged}.${sig}\n${END}`, trusted)),
    'bad_signature',
  );
  // Signed by a key the server doesn't trust under that key id.
  assert.equal(
    code(() => verifyLicence(signLicence(payload(), other.privateKeyPem), trusted)),
    'bad_signature',
  );
  assert.equal(
    code(() => verifyLicence(signLicence(payload({ kid: 'unknown' }), key.privateKeyPem), trusted)),
    'untrusted_key',
  );
  assert.equal(
    code(() => verifyLicence(text, {})),
    'untrusted_key',
  );
  assert.equal(
    code(() => verifyLicence('hello', trusted)),
    'malformed',
  );
  assert.equal(
    code(() => verifyLicence(`${BEGIN}\nnot.a.licence\n${END}`, trusted)),
    'malformed',
  );
});

test('the issuer refuses inconsistent licences', () => {
  assert.equal(
    code(() => signLicence(payload({ installations: [] }), key.privateKeyPem)),
    'invalid_payload',
  );
  assert.equal(
    code(() => signLicence(payload({ installations: ['not-a-uuid'] }), key.privateKeyPem)),
    'invalid_payload',
  );
  const two = [INSTALL, '1b9d5e8e-6b0e-4d3f-9a59-2f2a5d1c7e11'];
  assert.equal(
    code(() => signLicence(payload({ installations: two }), key.privateKeyPem)),
    'invalid_payload',
  );
  assert.equal(
    code(() => signLicence(payload({ expires_at: new Date(T0 - DAY).toISOString() }), key.privateKeyPem)),
    'invalid_payload',
  );
  assert.equal(
    code(() => signLicence(payload({ grace_days: 365 }), key.privateKeyPem)),
    'invalid_payload',
  );
});

test('status follows the dates, and nothing but the description changes', () => {
  const p = payload();
  assert.equal(statusOf(null).state, 'unlicensed');
  assert.equal(statusOf(null).licensed, false);
  assert.equal(statusOf(p, T0 - DAY).state, 'not_yet_valid');
  const active = statusOf(p, T0 + 10 * DAY);
  assert.equal(active.state, 'active');
  assert.ok(active.licensed && active.updates_authorised);
  assert.deepEqual(active.warnings, []);
  const expiring = statusOf(p, T0 + 350 * DAY);
  assert.equal(expiring.state, 'expiring');
  assert.match(expiring.warnings[0], /expires in 15 days/);
  const grace = statusOf(p, T0 + 370 * DAY);
  assert.equal(grace.state, 'grace');
  assert.ok(grace.licensed && grace.updates_authorised);
  assert.match(grace.warnings[0], /grace period ends in 25 days/);
  const expired = statusOf(p, T0 + 400 * DAY);
  assert.equal(expired.state, 'expired');
  assert.equal(expired.licensed, false);
  assert.equal(expired.updates_authorised, false);
  assert.match(expired.warnings[0], /keeps running/);
});

test('updates can be covered for less time than the licence', () => {
  const p = payload({ updates_until: new Date(T0 + 100 * DAY).toISOString(), grace_days: 0 });
  assert.equal(statusOf(p, T0 + 50 * DAY).updates_authorised, true);
  const later = statusOf(p, T0 + 200 * DAY);
  assert.equal(later.state, 'active');
  assert.equal(later.updates_authorised, false);
});
