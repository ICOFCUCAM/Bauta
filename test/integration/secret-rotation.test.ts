import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import pg from 'pg';
import { KeyRing } from '../../src/auth/keys.js';
import { SecretBox } from '../../src/auth/mfa.js';
import { vaultKeyFrom } from '../../src/config.js';
import { runServerCommand } from '../../src/ops/commands.js';
import type { Server } from '../../src/server.js';
import { createServer } from '../../src/server.js';
import { loadConfig } from '../../src/config.js';
import { freshServer } from './helpers.js';

const OLD = 'test-secret-Kq8#vN2$pL5@wR9!zX3&mT6^bY1*cF4-hJ7';
const NEW = 'rotated-secret-9fA!c2Lq#7wZp@4xMv$1rTb^8nKe&3sHy';
const OTHER = 'unrelated-secret-0aB1cD2eF3gH4iJ5kL6mN7oP8qR9sT';

let s: Server | undefined;
after(async () => {
  await s?.close();
  delete process.env.BAUTA_JWT_SECRET_PREVIOUS;
});

async function command(args: string[]) {
  const out: string[] = [];
  const err: string[] = [];
  const code = await runServerCommand('rotate-jwt-secret', args, { out: (l) => out.push(l), err: (l) => err.push(l) });
  return { code, out: out.join('\n'), err: err.join('\n') };
}

async function sealedRows(url: string) {
  const c = new pg.Client({ connectionString: url });
  await c.connect();
  try {
    return {
      fn: (await c.query(`SELECT value_enc FROM bauta.function_secrets WHERE name = 'API_TOKEN'`)).rows[0].value_enc,
      setting: (await c.query(`SELECT value FROM bauta.settings WHERE key = 'SMTP_URL'`)).rows[0].value,
      ring: (await c.query(`SELECT private_key FROM auth.signing_keys WHERE kid = 'rotation-test'`)).rows[0]
        .private_key,
      vault: (await c.query(`SELECT secret FROM vault.secrets WHERE name = 'stripe'`)).rows[0]?.secret,
    };
  } finally {
    await c.end();
  }
}

test('rotating the JWT secret: grace period, dry run, re-sealing and refusal', async () => {
  // 1. A server on the old secret stores sealed values of each kind.
  s = await freshServer('bauta_test_rotation');
  const url = s.ctx.cfg.databaseUrl;
  const oldAnon = await s.ctx.jwt.anonKey;
  const oldFn = new SecretBox(OLD, 'function-secret-encryption', true);
  await s.ctx.db.query(`INSERT INTO bauta.function_secrets (name, value_enc) VALUES ('API_TOKEN', $1)`, [
    oldFn.seal(Buffer.from('fn-value')),
  ]);
  await s.ctx.db.query(
    `INSERT INTO bauta.settings (key, value, secret, updated_by) VALUES ('SMTP_URL', $1, true, 'test')`,
    [new SecretBox(vaultKeyFrom(OLD), 'runtime-settings', true).seal(Buffer.from('smtp://u:p@mail.example.com'))],
  );
  await s.ctx.db.query(
    `INSERT INTO auth.signing_keys (kid, algorithm, status, public_jwk, private_key) VALUES ('rotation-test', 'ES256', 'revoked', '{}', $1)`,
    [KeyRing.encryptWith(KeyRing.keyFor(OLD), 'private-pem')],
  );
  const hasVault = (await s.ctx.db.query(`SELECT to_regclass('vault.secrets') IS NOT NULL AS ok`)).rows[0].ok;
  if (hasVault) await s.ctx.db.query(`SELECT vault.create_secret('sk_test_vault', 'stripe')`);
  await s.close();
  s = undefined;

  // 2. Without a previous secret there is nothing to rotate.
  Object.assign(process.env, { BAUTA_JWT_SECRET: NEW });
  delete process.env.BAUTA_JWT_SECRET_PREVIOUS;
  const nothing = await command([]);
  assert.equal(nothing.code, 1);
  assert.match(nothing.err, /Nothing to rotate/);

  // 3. With the new secret and the previous one, old tokens and sealed values still work.
  Object.assign(process.env, { BAUTA_JWT_SECRET: NEW, BAUTA_JWT_SECRET_PREVIOUS: OLD });
  s = await createServer(loadConfig(), { logger: false });
  assert.equal((await s.ctx.jwt.verify(oldAnon)).role, 'anon');
  assert.notEqual(await s.ctx.jwt.anonKey, oldAnon);
  const before = await sealedRows(url);
  assert.equal(new SecretBox(NEW, 'function-secret-encryption').open(before.fn).toString(), 'fn-value');
  assert.throws(() => new SecretBox(NEW, 'function-secret-encryption', true).open(before.fn));
  if (hasVault) {
    const v = await s.ctx.db.query(`SELECT decrypted_secret FROM vault.decrypted_secrets WHERE name = 'stripe'`);
    assert.equal(v.rows[0].decrypted_secret, 'sk_test_vault');
  }
  const status = await command(['--status']);
  assert.equal(status.code, 1, status.out);
  assert.match(status.out, /still sealed with the previous key: Edge Function secrets: 1/);

  // 4. A dry run reports the work and changes nothing.
  const dry = await command(['--dry-run']);
  assert.equal(dry.code, 0, dry.err);
  assert.match(dry.out, /Dry run/);
  assert.match(dry.out, /Edge Function secrets \(bauta\.function_secrets\.value_enc\): 1 of 1 re-sealed/);
  assert.match(dry.out, /Secret runtime settings .*: 1 of 1 re-sealed/);
  assert.match(dry.out, /Auth signing private keys .*: 1 of 1 re-sealed/);
  if (hasVault) assert.match(dry.out, /Vault secrets: 1 re-sealed/);
  assert.deepEqual(await sealedRows(url), before);
  assert.equal((await s.ctx.db.query(`SELECT count(*)::int AS n FROM bauta.secret_rotations`)).rows[0].n, 0);

  // 5. A value that opens with neither key stops the rotation; nothing changes.
  await s.ctx.db.query(`INSERT INTO bauta.function_secrets (name, value_enc) VALUES ('STRAY', $1)`, [
    new SecretBox(OTHER, 'function-secret-encryption', true).seal(Buffer.from('x')),
  ]);
  const refused = await command([]);
  assert.equal(refused.code, 1);
  assert.match(refused.err, /open with neither key: Edge Function secrets \(1\)/);
  assert.deepEqual(await sealedRows(url), before);
  await s.ctx.db.query(`DELETE FROM bauta.function_secrets WHERE name = 'STRAY'`);

  // 6. The real run re-seals everything with the new key and records the grace period.
  const run = await command(['--grace-days', '3']);
  assert.equal(run.code, 0, run.err);
  assert.match(run.out, /Keep BAUTA_JWT_SECRET_PREVIOUS set until/);
  const afterRows = await sealedRows(url);
  assert.equal(new SecretBox(NEW, 'function-secret-encryption', true).open(afterRows.fn).toString(), 'fn-value');
  assert.equal(
    new SecretBox(vaultKeyFrom(NEW), 'runtime-settings', true).open(afterRows.setting).toString(),
    'smtp://u:p@mail.example.com',
  );
  assert.equal(KeyRing.decryptWith(KeyRing.keyFor(NEW), afterRows.ring), 'private-pem');
  const rot = (await s.ctx.db.query(`SELECT grace_until FROM bauta.secret_rotations`)).rows;
  assert.equal(rot.length, 1);
  const days = (new Date(rot[0].grace_until).getTime() - Date.now()) / 86_400_000;
  assert.ok(days > 2.9 && days <= 3, String(days));
  // Running again re-seals nothing.
  const again = await command([]);
  assert.match(again.out, /Edge Function secrets .*: 0 of 1 re-sealed/);
  assert.equal((await command(['--status'])).code, 0);
  await s.close();
  s = undefined;

  // 7. Once the previous secret is removed, the vault reads with the new key alone, and old tokens stop working.
  delete process.env.BAUTA_JWT_SECRET_PREVIOUS;
  s = await createServer(loadConfig(), { logger: false });
  if (hasVault) {
    const v = await s.ctx.db.query(`SELECT decrypted_secret FROM vault.decrypted_secrets WHERE name = 'stripe'`);
    assert.equal(v.rows[0].decrypted_secret, 'sk_test_vault');
  }
  await assert.rejects(s.ctx.jwt.verify(oldAnon), /Invalid token/);
  assert.equal((await s.ctx.jwt.verify(await s.ctx.jwt.anonKey)).role, 'anon');
  const usage = await command(['--grace-days', '0']);
  assert.equal(usage.code, 2);
});
