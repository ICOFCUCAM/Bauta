import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import type { Server } from '../../src/server.js';
import { freshServer, newIp } from './helpers.js';

/**
 * The SQL editor's auth hook templates (gap batch 9) run as written: the password hook locks a
 * user out after five wrong passwords, and the MFA hook spaces out code attempts.
 */
// The Studio module is plain JS outside the server's type project.
const studioModule: string = '../../studio/app/pages/sql-templates.js';
const { SQL_TEMPLATES } = (await import(studioModule)) as { SQL_TEMPLATES: { id: string; sql: string }[] };

let s: Server;
let anon: string;

const sql = (id: string) => {
  const t = SQL_TEMPLATES.find((x) => x.id === id);
  assert.ok(t, id);
  return t.sql;
};

before(async () => {
  s = await freshServer('bauta_test_hook_templates', {
    AUTH_HOOK_PASSWORD_VERIFICATION_ATTEMPT: 'public.password_verification_attempt_hook',
  });
  anon = await s.ctx.jwt.anonKey;
  await s.ctx.db.query(sql('hook-password-verification'));
  await s.ctx.db.query(sql('hook-mfa-verification'));
});

after(async () => {
  await s?.close();
});

const signIn = (email: string, password: string) =>
  s.app.inject({
    method: 'POST',
    url: '/auth/v1/token?grant_type=password',
    headers: { apikey: anon },
    payload: { email, password },
    remoteAddress: newIp(),
  });

test('password hook: five wrong passwords lock the account, even against the right one', async () => {
  const email = 'lock@example.com';
  const up = await s.app.inject({
    method: 'POST',
    url: '/auth/v1/signup',
    headers: { apikey: anon },
    payload: { email, password: 'correct-horse-9' },
    remoteAddress: newIp(),
  });
  assert.equal(up.statusCode, 200, up.body);
  assert.equal((await signIn(email, 'correct-horse-9')).statusCode, 200, 'the right password works');
  for (let i = 0; i < 5; i++) {
    const r = await signIn(email, `wrong-${i}`);
    assert.equal(r.json().code, 'invalid_credentials', r.body);
  }
  const locked = await signIn(email, 'correct-horse-9');
  assert.equal(locked.statusCode, 400, locked.body);
  assert.equal(locked.json().code, 'hook_rejected');
  assert.match(locked.json().message, /Too many wrong passwords/);

  // After the window, the count starts again and the right password works.
  await s.ctx.db.query(
    `UPDATE public.password_failed_verification_attempts SET last_failed_at = now() - interval '16 minutes'`,
  );
  assert.equal((await signIn(email, 'correct-horse-9')).statusCode, 200);
  const { rows } = await s.ctx.db.query(`SELECT count(*)::int AS n FROM public.password_failed_verification_attempts`);
  assert.equal(rows[0].n, 0, 'a right password clears the failures');
});

test('MFA hook: a code within 2 seconds of a wrong one is refused', async () => {
  const { rows } = await s.ctx.db.query(`SELECT id FROM auth.users LIMIT 1`);
  const event = (valid: boolean) =>
    JSON.stringify({ user_id: rows[0].id, factor_id: '00000000-0000-4000-8000-000000000001', valid });
  const call = async (valid: boolean) =>
    (await s.ctx.db.query(`SELECT public.mfa_verification_attempt_hook($1::jsonb) AS out`, [event(valid)])).rows[0]
      .out as { decision: string; message?: string };
  assert.equal((await call(false)).decision, 'continue', 'a first wrong code is only recorded');
  const soon = await call(true);
  assert.equal(soon.decision, 'reject');
  assert.match(soon.message!, /Wait a moment/);
  await new Promise((done) => setTimeout(done, 2100));
  assert.equal((await call(true)).decision, 'continue');
  assert.equal((await call(true)).decision, 'continue', 'a right code cleared the record');
});
