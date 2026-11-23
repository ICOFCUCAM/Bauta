import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import type { Server } from '../../src/server.js';
import { freshServer, newIp } from './helpers.js';
import { createCredential, getAssertion, type Credential } from './webauthn.js';

let s: Server;
let anon: string;
let service: string;

before(async () => {
  s = await freshServer('stopalava_test_passkeys', {
    SITE_URL: 'https://app.example.com',
    AUTH_ANONYMOUS_ENABLED: 'true',
    AUTH_EMAIL_RATE_LIMIT: '0',
  });
  anon = await s.ctx.jwt.anonKey;
  service = await s.ctx.jwt.serviceKey;
});

after(async () => {
  await s.close();
  for (const k of ['SITE_URL', 'AUTH_ANONYMOUS_ENABLED', 'AUTH_EMAIL_RATE_LIMIT']) delete process.env[k];
});

const req = (method: string, url: string, payload?: object, token?: string, ip = newIp()) =>
  s.app.inject({
    method: method as 'POST',
    url,
    payload,
    remoteAddress: ip,
    headers: { apikey: anon, ...(token && { authorization: `Bearer ${token}` }) },
  });
const claimsOf = (jwt: string) => JSON.parse(Buffer.from(jwt.split('.')[1], 'base64url').toString());

async function signUp(email: string) {
  const r = await req('POST', '/auth/v1/signup', { email, password: 'passkey test passphrase' });
  assert.equal(r.statusCode, 200, r.body);
  return r.json();
}

async function register(token: string, opts: Parameters<typeof createCredential>[1] = {}, name = 'Laptop') {
  const o = await req('POST', '/auth/v1/passkeys/registration/options', {}, token);
  assert.equal(o.statusCode, 200, o.body);
  const { credential, response } = createCredential(o.json().options, opts);
  const v = await req(
    'POST',
    '/auth/v1/passkeys/registration/verify',
    { challenge_id: o.json().challenge_id, credential: response, friendly_name: name },
    token,
  );
  return { credential, verify: v, options: o.json().options };
}

async function signIn(cred: Credential, opts: Parameters<typeof getAssertion>[2] = {}, ip = newIp()) {
  const o = await req('POST', '/auth/v1/passkeys/authentication/options', {}, undefined, ip);
  assert.equal(o.statusCode, 200, o.body);
  const assertion = getAssertion(cred, o.json().options, opts);
  const r = await req(
    'POST',
    '/auth/v1/token?grant_type=passkey',
    { challenge_id: o.json().challenge_id, credential: assertion },
    undefined,
    ip,
  );
  return { r, assertion, challengeId: o.json().challenge_id };
}

test('register a passkey, then sign in with it (aal2, no email or password needed)', async () => {
  const { access_token } = await signUp('pia@example.com');
  const { credential, verify, options } = await register(access_token);
  assert.equal(verify.statusCode, 200, verify.body);
  assert.equal(verify.json().friendly_name, 'Laptop');
  assert.equal(verify.json().device_type, 'multiDevice');
  assert.equal(options.rp.id, 'app.example.com');
  assert.equal(options.authenticatorSelection.userVerification, 'required');
  assert.equal(options.attestation, 'none');
  assert.ok(!('public_key' in verify.json()), 'the public key is never returned');

  // The owner is told by email.
  const notice = s.ctx.auth.mailer.outbox.find((m) => m.to === 'pia@example.com' && /passkey/.test(m.subject));
  assert.ok(notice);

  const { r } = await signIn(credential);
  assert.equal(r.statusCode, 200, r.body);
  const c = claimsOf(r.json().access_token);
  assert.equal(c.aal, 'aal2');
  assert.equal(c.amr.at(-1).method, 'passkey');
  assert.equal(c.email, 'pia@example.com');

  const list = await req('GET', '/auth/v1/passkeys', undefined, r.json().access_token);
  assert.equal(list.json().length, 1);
  assert.ok(list.json()[0].last_used_at);
  const me = await req('GET', '/auth/v1/user', undefined, r.json().access_token);
  assert.equal(me.json().passkeys.length, 1);
});

test('phishing sites, other domains, replays and missing user verification are rejected', async () => {
  const { access_token } = await signUp('quinn@example.com');
  const { credential, verify } = await register(access_token);
  assert.equal(verify.statusCode, 200);

  // A look-alike site can't use the passkey: the browser reports its real origin.
  assert.equal(
    (await signIn(credential, { origin: 'https://app-example.com' })).r.json().error,
    'passkey_verification_failed',
  );
  // A passkey made for another domain doesn't work here.
  assert.equal((await signIn(credential, { rpId: 'evil.example.net' })).r.json().error, 'passkey_verification_failed');
  // Presence alone (no biometric or PIN) isn't enough.
  assert.equal((await signIn(credential, { noUv: true })).r.json().error, 'passkey_verification_failed');
  // The authenticator must report the right account.
  const wrongUser = Buffer.from('00000000000000000000000000000000', 'hex').toString('base64url');
  assert.equal((await signIn(credential, { userHandle: wrongUser })).r.json().error, 'invalid_credentials');

  // A captured response can't be replayed: each challenge works once.
  const ok = await signIn(credential);
  assert.equal(ok.r.statusCode, 200, ok.r.body);
  const replay = await req('POST', '/auth/v1/token?grant_type=passkey', {
    challenge_id: ok.challengeId,
    credential: ok.assertion,
  });
  assert.equal(replay.json().error, 'passkey_challenge_expired');

  // Registration also checks the origin.
  const evil = await register(ok.r.json().access_token, { origin: 'https://evil.example.net' });
  assert.equal(evil.verify.json().error, 'passkey_verification_failed');
});

test('a cloned authenticator (counter going backwards) is refused and reported', async () => {
  const { access_token } = await signUp('rex@example.com');
  const { credential } = await register(access_token);
  assert.equal((await signIn(credential)).r.statusCode, 200);
  assert.equal((await signIn(credential)).r.statusCode, 200); // counter now 2
  const clone = await signIn(credential, { counter: 1 });
  assert.equal(clone.r.json().error, 'passkey_verification_failed');
  await s.ctx.sentinel.flush();
  const ev = await s.ctx.db.query(`SELECT * FROM sentinel.events WHERE kind = 'passkey_clone_suspected'`);
  assert.equal(ev.rowCount, 1);
  assert.equal(ev.rows[0].severity, 4);
});

test('adding or removing passkeys on a protected account needs an aal2 session', async () => {
  const { access_token: aal1 } = await signUp('sam@example.com');
  const first = await register(aal1, {}, 'Phone');
  assert.equal(first.verify.statusCode, 200);

  // A password session (aal1) can't add a second passkey or remove one: a stolen
  // password or token isn't enough to take over a passkey-protected account.
  const denied = await req('POST', '/auth/v1/passkeys/registration/options', {}, aal1);
  assert.equal(denied.statusCode, 403);
  assert.equal(denied.json().error, 'insufficient_aal');
  const id = first.verify.json().id;
  assert.equal((await req('DELETE', `/auth/v1/passkeys/${id}`, undefined, aal1)).statusCode, 403);

  const aal2 = (await signIn(first.credential)).r.json().access_token;
  const second = await register(aal2, {}, 'Security key');
  assert.equal(second.verify.statusCode, 200, second.verify.body);

  // The same authenticator can't be registered twice.
  const o = await req('POST', '/auth/v1/passkeys/registration/options', {}, aal2);
  assert.deepEqual(
    o
      .json()
      .options.excludeCredentials.map((c: { id: string }) => c.id)
      .sort(),
    [first.credential.id, second.credential.id].map((b) => b.toString('base64url')).sort(),
  );

  // Rename, then delete.
  const renamed = await req('PATCH', `/auth/v1/passkeys/${id}`, { friendly_name: 'Old phone' }, aal2);
  assert.equal(renamed.json().friendly_name, 'Old phone');
  assert.equal((await req('DELETE', `/auth/v1/passkeys/${id}`, undefined, aal2)).statusCode, 204);
  assert.equal((await signIn(first.credential)).r.json().error, 'invalid_credentials');
});

test('a registration challenge belongs to the user who asked for it', async () => {
  const a = (await signUp('tia@example.com')).access_token;
  const b = (await signUp('uli@example.com')).access_token;
  const o = await req('POST', '/auth/v1/passkeys/registration/options', {}, a);
  const { response } = createCredential(o.json().options);
  const stolen = await req(
    'POST',
    '/auth/v1/passkeys/registration/verify',
    { challenge_id: o.json().challenge_id, credential: response },
    b,
  );
  assert.equal(stolen.json().error, 'passkey_challenge_expired');
});

test('passwordless sign-up: an anonymous user who adds a passkey becomes a permanent user', async () => {
  const anonUser = await req('POST', '/auth/v1/signup', {});
  assert.equal(anonUser.statusCode, 200);
  const { credential, verify } = await register(anonUser.json().access_token);
  assert.equal(verify.statusCode, 200, verify.body);
  const { r } = await signIn(credential);
  assert.equal(claimsOf(r.json().access_token).is_anonymous, false);
});

test('admins can remove a lost passkey (audited); banned users cannot sign in', async () => {
  const { access_token, user } = await signUp('vic@example.com');
  const { credential, verify } = await register(access_token);
  const admin = (method: string, url: string, payload?: object) =>
    s.app.inject({ method: method as 'PUT', url, payload, headers: { apikey: service } });

  const details = await admin('GET', `/auth/v1/admin/users/${user.id}`);
  assert.equal(details.json().passkeys.length, 1);

  await admin('PUT', `/auth/v1/admin/users/${user.id}`, { ban_duration: 3600 });
  assert.equal((await signIn(credential)).r.json().error, 'user_banned');
  await admin('PUT', `/auth/v1/admin/users/${user.id}`, { ban_duration: 'none' });

  const del = await admin('DELETE', `/auth/v1/admin/users/${user.id}/passkeys/${verify.json().id}`);
  assert.equal(del.statusCode, 204);
  const audit = await s.ctx.db.query(`SELECT * FROM stopalava.audit_log WHERE action = 'user.passkey.delete'`);
  assert.equal(audit.rowCount, 1);
  assert.equal((await signIn(credential)).r.json().error, 'invalid_credentials');
});

test('malformed input is rejected cleanly', async () => {
  const opts = await req('POST', '/auth/v1/passkeys/authentication/options', {});
  for (const body of [
    {},
    { challenge_id: opts.json().challenge_id },
    { challenge_id: 'not-a-uuid', credential: { id: 'x' } },
    { challenge_id: opts.json().challenge_id, credential: { id: 'x', response: {} } },
  ]) {
    const r = await req('POST', '/auth/v1/token?grant_type=passkey', body);
    assert.ok([400].includes(r.statusCode), `${JSON.stringify(body)} -> ${r.statusCode} ${r.body}`);
  }
  assert.equal((await req('POST', '/auth/v1/passkeys/registration/options', {})).statusCode, 401);
});
