import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ConfigError, loadConfig } from '../../src/config.js';

const SECRET = 'x'.repeat(16) + 'Y7#kQ2$mP9@vL4!z';

test('defaults are sensible for development', () => {
  const c = loadConfig({});
  assert.equal(c.env, 'development');
  assert.equal(c.port, 8000);
  assert.equal(c.jwtSecretIsEphemeral, true);
  assert.equal(c.sentinel.enabled, true);
  assert.deepEqual(c.corsOrigins, ['*']);
});

test('all problems are reported together', () => {
  try {
    loadConfig({ PORT: 'abc', SENTINEL_ENABLED: 'yes', STOPALAVA_JWT_SECRET: 'short', DATABASE_URL: 'mysql://x' });
    assert.fail('expected ConfigError');
  } catch (e) {
    assert.ok(e instanceof ConfigError);
    assert.equal(e.problems.length, 4, e.problems.join('\n'));
  }
});

test('production refuses an unset secret and disabled Sentinel', () => {
  assert.throws(() => loadConfig({ NODE_ENV: 'production' }), /STOPALAVA_JWT_SECRET is required/);
  assert.throws(
    () => loadConfig({ NODE_ENV: 'production', STOPALAVA_JWT_SECRET: SECRET, SENTINEL_ENABLED: 'false' }),
    /SENTINEL_ENABLED=false is not allowed/,
  );
  assert.doesNotThrow(() => loadConfig({ NODE_ENV: 'production', STOPALAVA_JWT_SECRET: SECRET }));
});

test('a rule feed without a public key is refused', () => {
  assert.throws(() => loadConfig({ SENTINEL_RULE_FEED_URL: 'https://rules.example.com/feed.json' }), /PUBLIC_KEY/);
});

test('allowlist and CORS entries are validated', () => {
  assert.throws(() => loadConfig({ SENTINEL_ALLOWLIST: '10.0.0.1,not-an-ip' }), /invalid IP/);
  assert.throws(() => loadConfig({ CORS_ORIGINS: 'example.com' }), /CORS_ORIGINS/);
  const c = loadConfig({ CORS_ORIGINS: 'https://app.example.com, http://localhost:3000' });
  assert.deepEqual(c.corsOrigins, ['https://app.example.com', 'http://localhost:3000']);
});

test('phone and passkey settings are validated', () => {
  assert.throws(() => loadConfig({ SMS_PROVIDER: 'twilio' }), /SMS_TWILIO_ACCOUNT_SID/);
  assert.throws(
    () => loadConfig({ SMS_PROVIDER: 'webhook', SMS_WEBHOOK_URL: 'https://x.example', SMS_WEBHOOK_SECRET: 'short' }),
    /SMS_WEBHOOK_SECRET/,
  );
  assert.throws(() => loadConfig({ SMS_PROVIDER: 'log', SMS_TEMPLATE: 'no code here' }), /\{code\}/);
  assert.throws(() => loadConfig({ AUTH_SMS_ALLOWED_COUNTRIES: '1,UK' }), /calling codes/);
  assert.deepEqual(loadConfig({ AUTH_SMS_ALLOWED_COUNTRIES: '+1, 44' }).auth.sms.allowedCountries, ['1', '44']);

  const c = loadConfig({ SITE_URL: 'https://app.example.com' });
  assert.deepEqual(c.auth.passkeys, {
    rpId: 'app.example.com',
    rpName: 'app.example.com',
    origins: ['https://app.example.com'],
  });
  // Origins must be on the passkey domain and use https.
  assert.throws(
    () => loadConfig({ AUTH_PASSKEY_RP_ID: 'example.com', AUTH_PASSKEY_ORIGINS: 'https://example.net' }),
    /not on the passkey domain/,
  );
  assert.throws(
    () => loadConfig({ AUTH_PASSKEY_RP_ID: 'example.com', AUTH_PASSKEY_ORIGINS: 'http://app.example.com' }),
    /must use https/,
  );
  assert.doesNotThrow(() =>
    loadConfig({
      AUTH_PASSKEY_RP_ID: 'example.com',
      AUTH_PASSKEY_ORIGINS: 'https://example.com,https://app.example.com',
    }),
  );
});
