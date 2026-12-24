import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { SecretBox } from '../../src/auth/mfa.js';
import { loadConfig } from '../../src/config.js';
import { FunctionSecretBox } from '../../src/functions/secret-key.js';
import { rotateSecrets } from '../../src/ops/secret-rotation.js';
import { createServer, type Server } from '../../src/server.js';
import { freshServer, newIp } from './helpers.js';

/**
 * M1.15 (D-15): Edge Function secrets get a key of their own (FUNCTION_SECRETS_KEY). Values sealed
 * before (with the JWT secret) or with the previous key are re-sealed when the server starts.
 */
const DB = 'bauta_test_function_secrets_key';
const KEY_A = 'A'.repeat(20) + 'function-secrets-key-one-Q8#m';
const KEY_B = 'B'.repeat(20) + 'function-secrets-key-two-L9@k';
let s: Server;
after(async () => {
  for (const k of ['FUNCTION_SECRETS_KEY', 'FUNCTION_SECRETS_KEY_PREVIOUS', 'BAUTA_JWT_SECRET_PREVIOUS'])
    delete process.env[k];
  await s?.close();
});

const rows = async () =>
  (
    await s.ctx.db.query<{ name: string; value_enc: string }>(
      `SELECT name, value_enc FROM bauta.function_secrets UNION ALL
       SELECT name || '@' || version, value_enc FROM bauta.function_secret_versions ORDER BY 1`,
    )
  ).rows;
const opens = (box: SecretBox, v: string) => {
  try {
    return box.open(v).toString();
  } catch {
    return null;
  }
};
const restart = async (env: Record<string, string | undefined>) => {
  await s.close();
  for (const [k, v] of Object.entries(env)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  s = await createServer(loadConfig(), { logger: false });
  await s.app.ready();
};

test('function secrets move to their own key at start, and on to a new key', async () => {
  s = await freshServer(DB);
  await s.app.ready();
  const service = await s.ctx.jwt.serviceKey;
  const put = (name: string, value: string) =>
    s.app.inject({
      method: 'PUT',
      url: `/admin/v1/function-secrets/${name}`,
      payload: { value },
      headers: { apikey: service },
      remoteAddress: newIp(),
    });
  assert.equal((await put('STRIPE_KEY', 'sk_one')).statusCode, 200);
  assert.equal((await put('STRIPE_KEY', 'sk_two')).statusCode, 200); // the first value becomes a version
  assert.equal((await put('MAIL_TOKEN', 'mt')).statusCode, 200);
  const jwtBox = new SecretBox(s.ctx.cfg.jwtSecret, 'function-secret-encryption', true);
  const before = await rows();
  assert.ok(before.length >= 3);
  assert.ok(
    before.every((r) => opens(jwtBox, r.value_enc) !== null),
    'sealed with the JWT secret before',
  );

  // Own key: every value, history included, is re-sealed with it at start; the JWT secret no longer opens them.
  await restart({ FUNCTION_SECRETS_KEY: KEY_A });
  const boxA = new SecretBox(KEY_A, 'function-secret-encryption', true);
  const a = await rows();
  assert.deepEqual(
    a.map((r) => [r.name, opens(boxA, r.value_enc)]),
    before.map((r) => [r.name, opens(jwtBox, r.value_enc)]),
  );
  assert.ok(
    a.every((r) => opens(jwtBox, r.value_enc) === null),
    'the JWT secret opens none of them now',
  );
  // A new value is sealed with the own key too.
  const service2 = await s.ctx.jwt.serviceKey;
  assert.equal(
    (
      await s.app.inject({
        method: 'PUT',
        url: '/admin/v1/function-secrets/NEW_ONE',
        payload: { value: 'fresh' },
        headers: { apikey: service2 },
        remoteAddress: newIp(),
      })
    ).statusCode,
    200,
  );
  const fresh = (await rows()).find((r) => r.name === 'NEW_ONE')!;
  assert.equal(opens(boxA, fresh.value_enc), 'fresh');

  // A rotation of the JWT secret leaves them alone: they aren't sealed with it.
  const report = await rotateSecrets(
    { ...s.ctx.cfg, jwtSecretPrevious: 'p'.repeat(40) },
    { dryRun: true, graceDays: 0, actor: 'test', force: true },
  );
  assert.ok(!report.databases[0].stores.some((st) => st.table.startsWith('bauta.function_secret')));

  // A new key, with the old one as previous: re-sealed again; the old key no longer opens them.
  await restart({ FUNCTION_SECRETS_KEY: KEY_B, FUNCTION_SECRETS_KEY_PREVIOUS: KEY_A });
  const boxB = new SecretBox(KEY_B, 'function-secret-encryption', true);
  const b = await rows();
  assert.ok(b.every((r) => opens(boxB, r.value_enc) !== null && opens(boxA, r.value_enc) === null));
  assert.equal(opens(boxB, b.find((r) => r.name === 'STRIPE_KEY')!.value_enc), 'sk_two');
  // What a function is given still decrypts.
  const box = new FunctionSecretBox(s.ctx.cfg);
  assert.equal(box.open(b.find((r) => r.name === 'MAIL_TOKEN')!.value_enc).toString(), 'mt');

  // A value nothing opens is left alone (and logged), not lost and not fatal.
  await s.ctx.db.query(`UPDATE bauta.function_secrets SET value_enc = $1 WHERE name = 'MAIL_TOKEN'`, [
    new SecretBox('x'.repeat(40), 'function-secret-encryption', true).seal(Buffer.from('lost')),
  ]);
  await restart({ FUNCTION_SECRETS_KEY_PREVIOUS: undefined });
  assert.equal((await rows()).length, b.length);
});
