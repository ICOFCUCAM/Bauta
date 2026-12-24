import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { loadConfig, SECRET_SETTING, secretsFromFiles } from '../../src/config.js';

// M1.15 (D-15): any secret setting can be given as NAME_FILE (a Docker or Kubernetes secret).
const dir = mkdtempSync(path.join(tmpdir(), 'bauta-secret-files-'));
const file = (name: string, body: string) => {
  const p = path.join(dir, name);
  writeFileSync(p, body);
  return p;
};
const JWT = 'f'.repeat(20) + 'Q8#mP2$vL9@kX4!t-from-a-file';

test('NAME_FILE gives a secret setting its value from the file, without the trailing newline', () => {
  const cfg = loadConfig({
    BAUTA_JWT_SECRET_FILE: file('jwt', `${JWT}\n`),
    FUNCTION_SECRETS_KEY_FILE: file('fn', 'k'.repeat(40) + '\r\n'),
    AUTH_GITHUB_CLIENT_ID: 'gh-client',
    AUTH_GITHUB_SECRET_FILE: file('gh', 'gh-secret'),
  });
  assert.equal(cfg.jwtSecret, JWT);
  assert.equal(cfg.functionSecretsKey, 'k'.repeat(40));
  // Read once: the stored environment has the value and no longer the _FILE name.
  const env = (cfg as unknown as { envSource: Record<string, string> }).envSource;
  assert.equal(env.BAUTA_JWT_SECRET, JWT);
  assert.equal(env.BAUTA_JWT_SECRET_FILE, undefined);
  assert.equal(env.AUTH_GITHUB_SECRET, 'gh-secret');
});

test('NAME_FILE: both set, a missing or empty file are configuration problems', () => {
  const problems: string[] = [];
  secretsFromFiles(
    {
      BAUTA_JWT_SECRET: JWT,
      BAUTA_JWT_SECRET_FILE: file('jwt2', JWT),
      VAULT_KEY_FILE: path.join(dir, 'missing'),
      SMTP_URL_FILE: file('empty', ''),
    },
    problems,
  );
  assert.equal(problems.length, 3, problems.join('\n'));
  assert.match(problems.join('\n'), /BAUTA_JWT_SECRET and BAUTA_JWT_SECRET_FILE are both set/);
  assert.match(problems.join('\n'), /VAULT_KEY_FILE: can't read .*ENOENT/);
  assert.match(problems.join('\n'), /SMTP_URL_FILE: .* is empty/);
  assert.throws(() => loadConfig({ BAUTA_JWT_SECRET: JWT, BAUTA_JWT_SECRET_FILE: file('jwt3', JWT) }), /both set/);
});

test('NAME_FILE is only for secret settings, and *_FILE settings with their own meaning keep it', () => {
  for (const name of [
    'BAUTA_JWT_SECRET',
    'BAUTA_JWT_SECRET_PREVIOUS',
    'VAULT_KEY',
    'FUNCTION_SECRETS_KEY',
    'BACKUP_ENCRYPTION_KEY',
    'TRUST_PROXY_SECRET',
    'DATABASE_URL',
    'DATABASE_SQL_URL',
    'REDIS_URL',
    'SMTP_URL',
    'S3_SECRET_ACCESS_KEY',
    'AUTH_APPLE_PRIVATE_KEY',
    'SMS_TWILIO_AUTH_TOKEN',
    'ANTHROPIC_API_KEY',
  ])
    assert.match(name, SECRET_SETTING, name);
  for (const name of ['SITE_URL', 'ACCESS_TOKEN_TTL', 'S3_ACCESS_KEY_ID', 'AUTH_PASSWORD_MIN_LENGTH', 'NODE_ENV'])
    assert.doesNotMatch(name, SECRET_SETTING, name);
  const src = { SITE_URL_FILE: '/nope', DATABASE_PASSWORD_FILE: '/var/lib/bauta/db-password' };
  const problems: string[] = [];
  assert.equal(secretsFromFiles(src, problems), src);
  assert.deepEqual(problems, []);
});

test('FUNCTION_SECRETS_KEY must be long, and not the JWT secret', () => {
  assert.throws(() => loadConfig({ FUNCTION_SECRETS_KEY: 'short' }), /FUNCTION_SECRETS_KEY must be at least 32/);
  assert.throws(() => loadConfig({ BAUTA_JWT_SECRET: JWT, FUNCTION_SECRETS_KEY: JWT }), /must not be the JWT secret/);
  assert.throws(
    () => loadConfig({ FUNCTION_SECRETS_KEY_PREVIOUS: 'p'.repeat(40) }),
    /FUNCTION_SECRETS_KEY_PREVIOUS needs FUNCTION_SECRETS_KEY/,
  );
});
