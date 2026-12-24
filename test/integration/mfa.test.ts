import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { base32Decode, currentStep, totp } from '../../src/auth/mfa.js';
import type { Server } from '../../src/server.js';
import { freshServer, newIp } from './helpers.js';

let s: Server;
let anon: string;

before(async () => {
  s = await freshServer('bauta_test_mfa');
  anon = await s.ctx.jwt.anonKey;
  await s.ctx.db.query(`
    CREATE TABLE public.vault (id int PRIMARY KEY, secret text);
    INSERT INTO public.vault VALUES (1, 'launch codes');
    ALTER TABLE public.vault ENABLE ROW LEVEL SECURITY;
    -- Only sessions that passed MFA may read.
    CREATE POLICY mfa_only ON public.vault FOR SELECT TO authenticated USING (auth.aal() = 'aal2');
    GRANT SELECT ON public.vault TO authenticated;
  `);
  await s.ctx.schema.load();
});

after(async () => {
  await s.close();
});

const call = (method: 'GET' | 'POST' | 'DELETE', url: string, token?: string, payload?: object) =>
  s.app.inject({
    method,
    url,
    payload,
    remoteAddress: newIp(),
    headers: { apikey: anon, ...(token && { authorization: `Bearer ${token}` }) },
  });
const claimsOf = (jwt: string) => JSON.parse(Buffer.from(jwt.split('.')[1], 'base64url').toString());
// Codes for the *next* time step: valid (±1 drift) and never equal to an already-used step.
const codeFor = (secret: string, offset = 0) => totp(base32Decode(secret), currentStep() + offset);

test('enroll, challenge, verify: the session is upgraded to aal2 and RLS unlocks', async () => {
  const up = await call('POST', '/auth/v1/signup', undefined, {
    email: 'mfa@example.com',
    password: 'mfa test passphrase',
  });
  let token = up.json().access_token as string;
  assert.equal((await call('GET', '/rest/v1/vault', token)).json().length, 0); // aal1 sees nothing

  const enroll = await call('POST', '/auth/v1/factors', token, { factor_type: 'totp', friendly_name: 'phone' });
  assert.equal(enroll.statusCode, 200, enroll.body);
  const { id, totp: t } = enroll.json();
  assert.match(t.uri, /^otpauth:\/\/totp\/.+secret=/);
  assert.match(t.qr_code, /^data:image\/svg\+xml;utf-8,<svg /); // as Supabase returns it
  assert.equal(
    (await s.ctx.db.query(`SELECT secret_enc FROM auth.mfa_factors WHERE id = $1`, [id])).rows[0].secret_enc.includes(
      t.secret,
    ),
    false,
  ); // encrypted at rest

  const aalBefore = await call('GET', '/auth/v1/factors/aal', token);
  assert.deepEqual([aalBefore.json().current_level, aalBefore.json().next_level], ['aal1', 'aal1']);

  const ch = (await call('POST', `/auth/v1/factors/${id}/challenge`, token)).json();
  const bad = await call('POST', `/auth/v1/factors/${id}/verify`, token, { challenge_id: ch.id, code: '000000' });
  assert.equal(bad.json().error, 'mfa_verification_failed');

  const ok = await call('POST', `/auth/v1/factors/${id}/verify`, token, {
    challenge_id: ch.id,
    code: codeFor(t.secret),
  });
  assert.equal(ok.statusCode, 200, ok.body);
  token = ok.json().access_token;
  const claims = claimsOf(token);
  assert.equal(claims.aal, 'aal2');
  assert.deepEqual(
    claims.amr.map((a: { method: string }) => a.method),
    ['password', 'totp'],
  );
  assert.equal(claims.session_id, claimsOf(up.json().access_token).session_id); // same session, upgraded

  assert.deepEqual((await call('GET', '/rest/v1/vault?select=secret', token)).json(), [{ secret: 'launch codes' }]);

  // aal2 survives refresh; the pre-MFA refresh token was revoked.
  const refreshed = await call('POST', '/auth/v1/token?grant_type=refresh_token', undefined, {
    refresh_token: ok.json().refresh_token,
  });
  assert.equal(claimsOf(refreshed.json().access_token).aal, 'aal2');
  const old = await call('POST', '/auth/v1/token?grant_type=refresh_token', undefined, {
    refresh_token: up.json().refresh_token,
  });
  assert.equal(old.statusCode, 401);
});

test('a fresh password sign-in is aal1 until MFA, and a used code cannot be replayed', async () => {
  const signIn = await call('POST', '/auth/v1/token?grant_type=password', undefined, {
    email: 'mfa@example.com',
    password: 'mfa test passphrase',
  });
  const token = signIn.json().access_token;
  const aal = (await call('GET', '/auth/v1/factors/aal', token)).json();
  assert.deepEqual([aal.current_level, aal.next_level], ['aal1', 'aal2']);

  const factors = (await call('GET', '/auth/v1/factors', token)).json();
  const id = factors[0].id;
  // A password-only session can't add or remove factors once MFA is on.
  assert.equal(
    (await call('POST', '/auth/v1/factors', token, { friendly_name: 'attacker' })).json().error,
    'insufficient_aal',
  );
  assert.equal((await call('DELETE', `/auth/v1/factors/${id}`, token)).json().error, 'insufficient_aal');

  // Replay: a code from the time step that was already used is rejected, even though it is
  // still inside the ±1 drift window. Steps come from the database so the test is deterministic.
  const row = (await s.ctx.db.query(`SELECT secret_enc, last_used_step FROM auth.mfa_factors WHERE id = $1`, [id]))
    .rows[0];
  const { SecretBox } = await import('../../src/auth/mfa.js');
  const rawSecret = new SecretBox(s.ctx.cfg.jwtSecret).open(row.secret_enc);
  const used = Number(row.last_used_step);
  const ch1 = (await call('POST', `/auth/v1/factors/${id}/challenge`, token)).json();
  const replay = await call('POST', `/auth/v1/factors/${id}/verify`, token, {
    challenge_id: ch1.id,
    code: totp(rawSecret, used),
  });
  assert.equal(replay.json().error, 'mfa_verification_failed');

  const ch2 = (await call('POST', `/auth/v1/factors/${id}/challenge`, token)).json();
  const next = await call('POST', `/auth/v1/factors/${id}/verify`, token, {
    challenge_id: ch2.id,
    code: totp(rawSecret, used + 1),
  });
  assert.equal(next.statusCode, 200, next.body);
  const aal2 = next.json().access_token;

  // With aal2, the factor can be removed.
  assert.equal((await call('DELETE', `/auth/v1/factors/${id}`, aal2)).statusCode, 204);
});

test('challenges expire after too many wrong codes', async () => {
  const up = await call('POST', '/auth/v1/signup', undefined, {
    email: 'mfa2@example.com',
    password: 'mfa test passphrase',
  });
  const token = up.json().access_token;
  const { id } = (await call('POST', '/auth/v1/factors', token, {})).json();
  const ch = (await call('POST', `/auth/v1/factors/${id}/challenge`, token)).json();
  for (let i = 0; i < 5; i++) {
    await call('POST', `/auth/v1/factors/${id}/verify`, token, { challenge_id: ch.id, code: String(111111 + i) });
  }
  const after5 = await call('POST', `/auth/v1/factors/${id}/verify`, token, { challenge_id: ch.id, code: '123456' });
  assert.equal(after5.json().error, 'mfa_challenge_expired');
});

test('recovery codes: shown once, each works once in place of the factor, and only with MFA on', async () => {
  const email = 'recover@example.com';
  const password = 'amber kettle orchard 4';
  let token = (await call('POST', '/auth/v1/signup', undefined, { email, password })).json().access_token as string;
  // Without a verified factor there is nothing to stand in for.
  assert.equal((await call('POST', '/auth/v1/factors/recovery-codes', token)).json().error, 'mfa_not_enabled');

  const { id, totp: t } = (await call('POST', '/auth/v1/factors', token, { factor_type: 'totp' })).json();
  const ch = (await call('POST', `/auth/v1/factors/${id}/challenge`, token)).json();
  token = (
    await call('POST', `/auth/v1/factors/${id}/verify`, token, { challenge_id: ch.id, code: codeFor(t.secret) })
  ).json().access_token;
  const made = await call('POST', '/auth/v1/factors/recovery-codes', token);
  assert.equal(made.statusCode, 200, made.body);
  const codes = made.json().codes as string[];
  assert.equal(codes.length, 10);
  assert.equal(new Set(codes).size, 10);
  for (const c of codes) assert.match(c, /^[a-z2-9]{5}-[a-z2-9]{5}$/);
  const stored = await s.ctx.db.query(
    `SELECT code_hash FROM auth.mfa_recovery_codes r JOIN auth.users u ON u.id = r.user_id WHERE u.email = $1`,
    [email],
  );
  assert.equal(stored.rowCount, 10);
  assert.ok(!stored.rows.some((r) => codes.some((c) => r.code_hash.includes(c.replace('-', '')))), 'only hashes');

  // A new password sign-in is aal1; an aal1 session can't make new codes.
  const signIn = async () =>
    (await call('POST', '/auth/v1/token?grant_type=password', undefined, { email, password })).json()
      .access_token as string;
  let fresh = await signIn();
  assert.equal(claimsOf(fresh).aal, 'aal1');
  assert.equal((await call('POST', '/auth/v1/factors/recovery-codes', fresh)).json().error, 'insufficient_aal');
  assert.equal((await call('POST', '/auth/v1/factors/recovery', fresh, { code: 'aaaaa-bbbbb' })).statusCode, 422);

  // Typed with spaces and capitals: still the code. The session becomes aal2.
  const used = await call('POST', '/auth/v1/factors/recovery', fresh, {
    code: ` ${codes[0].toUpperCase().replace('-', ' ')} `,
  });
  assert.equal(used.statusCode, 200, used.body);
  assert.equal(used.json().recovery_codes_remaining, 9);
  const upgraded = claimsOf(used.json().access_token);
  assert.equal(upgraded.aal, 'aal2');
  assert.equal(upgraded.session_id, claimsOf(fresh).session_id, 'the same session, upgraded');
  assert.ok(upgraded.amr.some((a: { method: string }) => a.method === 'mfa/recovery'));
  assert.equal((await call('GET', '/rest/v1/vault', used.json().access_token)).json().length, 1);
  const left = (await call('GET', '/auth/v1/factors/recovery-codes', used.json().access_token)).json();
  assert.deepEqual([left.total, left.remaining], [10, 9]);

  // A spent code doesn't work again.
  fresh = await signIn();
  const again = await call('POST', '/auth/v1/factors/recovery', fresh, { code: codes[0] });
  assert.equal(again.json().error, 'mfa_verification_failed');

  // New codes replace the old ones.
  const renewed = (await call('POST', '/auth/v1/factors/recovery-codes', used.json().access_token)).json().codes;
  fresh = await signIn();
  assert.equal((await call('POST', '/auth/v1/factors/recovery', fresh, { code: codes[1] })).statusCode, 422);

  // Removing the last factor ends MFA: the codes no longer give aal2.
  assert.equal((await call('DELETE', `/auth/v1/factors/${id}`, used.json().access_token)).statusCode, 204);
  fresh = await signIn();
  assert.equal((await call('POST', '/auth/v1/factors/recovery', fresh, { code: renewed[0] })).statusCode, 422);

  const trail = await s.ctx.db.query(
    `SELECT payload->>'action' AS action FROM auth.audit_log_entries WHERE payload->>'actor_username' = $1`,
    [email],
  );
  const actions = trail.rows.map((r) => r.action);
  assert.ok(actions.includes('recovery_codes_generated') && actions.includes('recovery_code_used'), String(actions));
});
