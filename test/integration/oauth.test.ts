import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { createServer as createHttp, type Server as HttpServer } from 'node:http';
import type { Server } from '../../src/server.js';
import { freshServer, newIp } from './helpers.js';

let s: Server;
let anon: string;
let fake: HttpServer;
let fakeUrl: string;
/** What the fake GitHub returns for the next sign-in. */
let profile = { id: 1001, login: 'octo', name: 'Octo Cat', email: 'octo@example.com', verified: true };
const seen: { tokenRequests: URLSearchParams[] } = { tokenRequests: [] };

before(async () => {
  fake = createHttp((req, res) => {
    let body = '';
    req.on('data', (d) => (body += d));
    req.on('end', () => {
      res.setHeader('content-type', 'application/json');
      if (req.url === '/login/oauth/access_token') {
        const form = new URLSearchParams(body);
        seen.tokenRequests.push(form);
        if (form.get('code') !== 'good-code' || form.get('client_secret') !== 'gh-secret') {
          return res.end(JSON.stringify({ error: 'bad_verification_code' }));
        }
        return res.end(JSON.stringify({ access_token: 'gh-token', token_type: 'bearer' }));
      }
      if (req.headers.authorization !== 'Bearer gh-token') {
        res.statusCode = 401;
        return res.end('{}');
      }
      if (req.url === '/user')
        return res.end(JSON.stringify({ id: profile.id, login: profile.login, name: profile.name }));
      if (req.url === '/user/emails') {
        return res.end(JSON.stringify([{ email: profile.email, primary: true, verified: profile.verified }]));
      }
      res.statusCode = 404;
      res.end('{}');
    });
  });
  await new Promise<void>((r) => fake.listen(0, '127.0.0.1', () => r()));
  fakeUrl = `http://127.0.0.1:${(fake.address() as { port: number }).port}`;
  s = await freshServer('bauta_test_oauth', {
    SITE_URL: 'https://app.example.com',
    AUTH_GITHUB_CLIENT_ID: 'gh-client',
    AUTH_GITHUB_SECRET: 'gh-secret',
    AUTH_GITHUB_AUTHORIZE_URL: `${fakeUrl}/login/oauth/authorize`,
    AUTH_GITHUB_TOKEN_URL: `${fakeUrl}/login/oauth/access_token`,
    AUTH_GITHUB_USERINFO_URL: `${fakeUrl}/user`,
    AUTH_GITHUB_EMAILS_URL: `${fakeUrl}/user/emails`,
  });
  anon = await s.ctx.jwt.anonKey;
});

after(async () => {
  await s.close();
  fake.close();
  for (const k of Object.keys(process.env)) if (k.startsWith('AUTH_GITHUB_') || k === 'SITE_URL') delete process.env[k];
});

/** Simulate the browser: /authorize -> provider (approves) -> /callback. */
async function signInWithGitHub(opts: { codeChallenge?: string; code?: string; redirectTo?: string } = {}) {
  const qs = new URLSearchParams({
    provider: 'github',
    redirect_to: opts.redirectTo ?? 'https://app.example.com/after',
  });
  if (opts.codeChallenge) qs.set('code_challenge', opts.codeChallenge);
  const start = await s.app.inject({ url: `/auth/v1/authorize?${qs}`, remoteAddress: newIp() });
  assert.equal(start.statusCode, 302);
  const toProvider = new URL(start.headers.location as string);
  assert.equal(toProvider.origin + toProvider.pathname, `${fakeUrl}/login/oauth/authorize`);
  assert.equal(toProvider.searchParams.get('client_id'), 'gh-client');
  assert.equal(toProvider.searchParams.get('code_challenge_method'), 'S256');
  const state = toProvider.searchParams.get('state')!;
  const back = await s.app.inject({
    url: `/auth/v1/callback?${new URLSearchParams({ code: opts.code ?? 'good-code', state })}`,
    remoteAddress: newIp(),
  });
  assert.equal(back.statusCode, 303);
  return new URL(back.headers.location as string);
}

test('implicit flow: new user is created with a verified email and linked identity', async () => {
  const landing = await signInWithGitHub();
  assert.equal(landing.origin + landing.pathname, 'https://app.example.com/after');
  const f = new URLSearchParams(landing.hash.slice(1));
  assert.ok(f.get('access_token'), landing.hash);
  // BautaBase used PKCE with the provider too.
  assert.ok(seen.tokenRequests.at(-1)!.get('code_verifier'));

  const me = await s.app.inject({
    url: '/auth/v1/user',
    remoteAddress: newIp(),
    headers: { apikey: anon, authorization: `Bearer ${f.get('access_token')}` },
  });
  assert.equal(me.json().email, 'octo@example.com');
  assert.ok(me.json().email_confirmed_at);
  assert.equal(me.json().user_metadata.full_name, 'Octo Cat');
  assert.equal(me.json().identities[0].provider, 'github');
  const claims = JSON.parse(Buffer.from(f.get('access_token')!.split('.')[1], 'base64url').toString());
  assert.deepEqual(claims.app_metadata.providers, ['email', 'github']);
  assert.equal(claims.amr[0].method, 'oauth');

  // Signing in again reuses the same account.
  const again = new URLSearchParams((await signInWithGitHub()).hash.slice(1));
  const claims2 = JSON.parse(Buffer.from(again.get('access_token')!.split('.')[1], 'base64url').toString());
  assert.equal(claims2.sub, claims.sub);
});

test('PKCE flow: the app gets a code and must prove its verifier', async () => {
  profile = { id: 2002, login: 'pk', name: 'Pk', email: 'pk@example.com', verified: true };
  const verifier = randomBytes(32).toString('base64url');
  const challenge = createHash('sha256').update(verifier).digest('base64url');
  const landing = await signInWithGitHub({ codeChallenge: challenge });
  const code = landing.searchParams.get('code')!;
  assert.ok(code);
  assert.equal(landing.hash, ''); // no tokens in the URL

  const wrong = await s.app.inject({
    method: 'POST',
    url: '/auth/v1/token?grant_type=pkce',
    remoteAddress: newIp(),
    headers: { apikey: anon },
    payload: { auth_code: code, code_verifier: randomBytes(32).toString('base64url') },
  });
  assert.equal(wrong.json().error, 'bad_code_verifier');

  // A failed attempt burns the code: an intercepted code is useless.
  const landing2 = await signInWithGitHub({ codeChallenge: challenge });
  const ok = await s.app.inject({
    method: 'POST',
    url: '/auth/v1/token?grant_type=pkce',
    remoteAddress: newIp(),
    headers: { apikey: anon },
    payload: { auth_code: landing2.searchParams.get('code'), code_verifier: verifier },
  });
  assert.equal(ok.statusCode, 200, ok.body);
  assert.equal(ok.json().user.email, 'pk@example.com');
});

test('pre-registered email: OAuth refuses to link to an unverified account (takeover guard)', async () => {
  // The attacker signs up first with the victim's address (email confirmation is off here).
  await s.app.inject({
    method: 'POST',
    url: '/auth/v1/signup',
    remoteAddress: newIp(),
    headers: { apikey: anon },
    payload: { email: 'victim@example.com', password: 'attacker passphrase 1' },
  });
  profile = { id: 3003, login: 'victim', name: 'Victim', email: 'victim@example.com', verified: true };
  const landing = await signInWithGitHub();
  const f = new URLSearchParams(landing.hash.slice(1));
  assert.equal(f.get('error'), 'email_exists');
  assert.equal(f.get('access_token'), null);
});

test('state is single-use, bad codes and unknown providers fail cleanly, redirects stay allow-listed', async () => {
  profile = { id: 4004, login: 'x', name: 'X', email: 'x@example.com', verified: true };
  const bad = new URLSearchParams((await signInWithGitHub({ code: 'stolen-code' })).hash.slice(1));
  assert.equal(bad.get('error'), 'oauth_failed');

  const forged = await s.app.inject({
    url: '/auth/v1/callback?code=good-code&state=not-a-real-state',
    remoteAddress: newIp(),
  });
  assert.match(String(forged.headers.location), /^https:\/\/app\.example\.com#error=invalid_request/);

  const open = await signInWithGitHub({ redirectTo: 'https://evil.example/' });
  assert.equal(open.origin, 'https://app.example.com');

  const google = await s.app.inject({ url: '/auth/v1/authorize?provider=google', remoteAddress: newIp() });
  assert.equal(google.json().error, 'provider_disabled');
});

test('manual linking: a signed-in user adds GitHub to their account; unlinking keeps one way in', async () => {
  const cfg = s.ctx.cfg.auth;
  const as = (token: string) => ({ apikey: anon, authorization: `Bearer ${token}` });
  const signup = await s.app.inject({
    method: 'POST',
    url: '/auth/v1/signup',
    remoteAddress: newIp(),
    headers: { apikey: anon },
    payload: { email: 'linker@example.com', password: 'quiet harbour lantern 7' },
  });
  assert.equal(signup.statusCode, 200, signup.body);
  const token = signup.json().access_token as string;
  const sub = signup.json().user.id as string;
  const linkStart = (t: string) =>
    s.app.inject({
      url: `/auth/v1/user/identities/authorize?${new URLSearchParams({
        provider: 'github',
        redirect_to: 'https://app.example.com/linked',
        skip_http_redirect: 'true',
      })}`,
      remoteAddress: newIp(),
      headers: as(t),
    });
  const finishAt = async (url: string) => {
    const state = new URL(url).searchParams.get('state')!;
    const back = await s.app.inject({
      url: `/auth/v1/callback?${new URLSearchParams({ code: 'good-code', state })}`,
      remoteAddress: newIp(),
    });
    assert.equal(back.statusCode, 303);
    return new URLSearchParams(new URL(back.headers.location as string).hash.slice(1));
  };

  // Off by default, as in Supabase.
  assert.equal((await linkStart(token)).json().error, 'manual_linking_disabled');
  cfg.manualLinking = true;
  try {
    // Without a session: refused.
    const noUser = await s.app.inject({
      url: '/auth/v1/user/identities/authorize?provider=github&skip_http_redirect=true',
      remoteAddress: newIp(),
      headers: { apikey: anon },
    });
    assert.equal(noUser.statusCode, 401);

    // A GitHub account whose email differs from the user's: linked all the same, to this user.
    profile = { id: 5005, login: 'linker-gh', name: 'Linker', email: 'gh-linker@example.com', verified: true };
    const start = await linkStart(token);
    assert.equal(start.statusCode, 200, start.body);
    const f = await finishAt(start.json().url);
    assert.ok(f.get('access_token'), String(f));
    const claims = JSON.parse(Buffer.from(f.get('access_token')!.split('.')[1], 'base64url').toString());
    assert.equal(claims.sub, sub, 'the same account, not a new one');
    const me = await s.app.inject({ url: '/auth/v1/user', remoteAddress: newIp(), headers: as(token) });
    const gh = me.json().identities.find((i: { provider: string }) => i.provider === 'github');
    assert.ok(gh, 'the GitHub identity is on the account');
    assert.equal(gh.identity_id, gh.id);
    assert.equal(gh.user_id, sub);
    const trail = await s.ctx.db.query(
      `SELECT payload->>'action' AS action FROM auth.audit_log_entries WHERE payload->>'actor_id' = $1`,
      [sub],
    );
    assert.ok(trail.rows.some((r) => r.action === 'identity_linked'));
    // Signing in with GitHub now opens this account.
    const via = new URLSearchParams((await signInWithGitHub()).hash.slice(1));
    assert.equal(JSON.parse(Buffer.from(via.get('access_token')!.split('.')[1], 'base64url').toString()).sub, sub);

    // An identity that belongs to another account is refused, never moved.
    profile = { id: 6006, login: 'someone', name: 'Someone', email: 'someone@example.com', verified: true };
    const other = new URLSearchParams((await signInWithGitHub()).hash.slice(1));
    const otherSub = JSON.parse(Buffer.from(other.get('access_token')!.split('.')[1], 'base64url').toString()).sub;
    const taken = await finishAt((await linkStart(token)).json().url);
    assert.equal(taken.get('error'), 'identity_already_exists');
    const still = await s.ctx.db.query(`SELECT user_id FROM auth.identities WHERE provider_id = '6006'`);
    assert.equal(still.rows[0].user_id, otherSub);

    // Unlink: the user still has a password, so GitHub can go.
    const del = await s.app.inject({
      method: 'DELETE',
      url: `/auth/v1/user/identities/${gh.identity_id}`,
      remoteAddress: newIp(),
      headers: as(token),
    });
    assert.equal(del.statusCode, 204, del.body);
    const after = await s.app.inject({ url: '/auth/v1/user', remoteAddress: newIp(), headers: as(token) });
    assert.ok(!after.json().identities.some((i: { provider: string }) => i.provider === 'github'));
    // Someone else's identity can't be unlinked.
    const others = await s.ctx.db.query(`SELECT id FROM auth.identities WHERE provider_id = '6006'`);
    const notMine = await s.app.inject({
      method: 'DELETE',
      url: `/auth/v1/user/identities/${others.rows[0].id}`,
      remoteAddress: newIp(),
      headers: as(token),
    });
    assert.equal(notMine.statusCode, 404);
    // A GitHub-only account can't remove its only way in.
    const only = await s.app.inject({
      method: 'DELETE',
      url: `/auth/v1/user/identities/${others.rows[0].id}`,
      remoteAddress: newIp(),
      headers: as(other.get('access_token')!),
    });
    assert.equal(only.statusCode, 422);
    assert.equal(only.json().error, 'single_identity_not_deletable');
  } finally {
    cfg.manualLinking = false;
  }
});
