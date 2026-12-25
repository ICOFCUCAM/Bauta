import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { test } from 'node:test';

const run = (env: Record<string, string>) =>
  execFileSync(process.execPath, ['--import', 'tsx', 'src/keys.ts'], {
    env: { PATH: process.env.PATH ?? '', ...env },
    encoding: 'utf8',
  });

test('keys script: the two key lines first, then connection details with the password masked', () => {
  const out = run({
    BAUTA_JWT_SECRET: 'x'.repeat(48),
    API_EXTERNAL_URL: 'https://api.shop.example.com/',
    DATABASE_URL: 'postgres://bauta:s3cret-pw@db:5432/bauta',
    POOLER_PORT: '6543',
  });
  const lines = out.split('\n');
  assert.match(lines[0], /^BAUTA_ANON_KEY=eyJ/);
  assert.match(lines[1], /^BAUTA_SERVICE_ROLE_KEY=eyJ/);
  assert.ok(out.includes('Project URL       https://api.shop.example.com\n'));
  assert.ok(out.includes('Studio            https://api.shop.example.com/studio/\n'));
  assert.ok(out.includes('Database (owner)  postgres://bauta:<BAUTA_DB_PASSWORD in .env>@db:5432/bauta\n'));
  assert.match(out, /Pooler\s+built in, transaction mode on port 6543/);
  assert.doesNotMatch(out, /s3cret-pw/);
  assert.doesNotMatch(out, /Legacy keys are off/);
});

test('keys script: says when legacy keys are off', () => {
  const out = run({ BAUTA_JWT_SECRET: 'x'.repeat(48), API_LEGACY_KEYS_ENABLED: 'false' });
  assert.match(out, /Legacy keys are off/);
  assert.match(out, /Pooler\s+off/);
});
