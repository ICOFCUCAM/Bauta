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

test('security profiles harden defaults; strict ones refuse the weakest settings in production', () => {
  const dev = loadConfig({});
  assert.equal(dev.securityProfile, 'standard');
  assert.equal(dev.functions.defaultOutbound, 'any');
  assert.equal(dev.retention.securityEventDays, 90);

  const prod = loadConfig({ NODE_ENV: 'production', STOPALAVA_JWT_SECRET: SECRET });
  assert.equal(prod.functions.defaultOutbound, 'none', 'functions are default-deny in production');

  const high = loadConfig({ SECURITY_PROFILE: 'high-risk' });
  assert.equal(high.accessTokenTtlSec, 900);
  assert.equal(high.sentinel.bruteForceThreshold, 5);
  assert.equal(high.sentinel.blockSeconds, 3600);
  assert.equal(high.adminRequireMfa, true);
  assert.equal(high.studioEnabled, false);
  assert.equal(high.retention.securityEventDays, 365);
  assert.equal(high.retention.archiveSecurityEvents, true);
  // Explicit settings still win where they're not refused.
  assert.equal(loadConfig({ SECURITY_PROFILE: 'enterprise', ACCESS_TOKEN_TTL: '600' }).accessTokenTtlSec, 600);

  const strict = { NODE_ENV: 'production', STOPALAVA_JWT_SECRET: SECRET, SECURITY_PROFILE: 'enterprise' };
  assert.throws(() => loadConfig(strict), /CORS_ORIGINS must list your app's origins/);
  const ok = { ...strict, CORS_ORIGINS: 'https://app.example.com' };
  assert.equal(loadConfig(ok).corsOrigins[0], 'https://app.example.com');
  assert.throws(
    () => loadConfig({ ...ok, FUNCTIONS_DEFAULT_OUTBOUND: 'any' }),
    /FUNCTIONS_DEFAULT_OUTBOUND=any is not allowed/,
  );
  assert.throws(() => loadConfig({ ...ok, ADMIN_REQUIRE_MFA: 'false' }), /ADMIN_REQUIRE_MFA=false is not allowed/);
  assert.throws(
    () => loadConfig({ ...ok, SECURITY_PROFILE: 'high-risk', ACCESS_TOKEN_TTL: '3600' }),
    /at most 900 seconds/,
  );
  assert.throws(() => loadConfig({ SECURITY_PROFILE: 'paranoid' }), /SECURITY_PROFILE must be one of/);
});

test('auth hooks, trusted issuers and CAPTCHA are validated', () => {
  assert.throws(
    () => loadConfig({ AUTH_HOOK_BEFORE_USER_CREATED: 'not a function' }),
    /schema.function_name or an https/,
  );
  assert.throws(() => loadConfig({ AUTH_HOOK_SEND_EMAIL: 'https://hooks.example.com/email' }), /AUTH_HOOK_SECRET/);
  assert.throws(() => loadConfig({ AUTH_THIRD_PARTY_ISSUERS: '{"issuer":"x"}' }), /JSON array/);
  assert.throws(() => loadConfig({ AUTH_CAPTCHA_PROVIDER: 'turnstile' }), /AUTH_CAPTCHA_SECRET is required/);
  const c = loadConfig({
    AUTH_THIRD_PARTY_ISSUERS:
      '[{"issuer":"https://clerk.example.com","jwks_url":"https://clerk.example.com/.well-known/jwks.json"}]',
    AUTH_CAPTCHA_PROVIDER: 'hcaptcha',
    AUTH_CAPTCHA_SECRET: 'x',
  });
  assert.equal(c.auth.thirdPartyIssuers[0].issuer, 'https://clerk.example.com');
  assert.equal(c.auth.captcha?.verifyUrl, 'https://api.hcaptcha.com/siteverify');
});
