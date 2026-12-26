import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createServer as createHttp, type Server as HttpServer } from 'node:http';
import sharp from 'sharp';
import { createClient, type SupabaseClient } from '@supabase/supabase-js';
import type { Server } from '../../src/server.js';
import { base32Decode, currentStep, totp } from '../../src/auth/mfa.js';
import { freshServer } from './helpers.js';

/**
 * More of the compatibility lab (M5.1): Supabase's own JavaScript client, unmodified, against
 * BautaBase, for Edge Functions, Presence, OAuth with PKCE, MFA, email one-time codes, resumable (TUS)
 * uploads and image transformations. What these tests cover is what the site may claim (D-24).
 */
const DB = 'bauta_test_supabase_compat_more';
let s: Server;
let url: string;
let anonKey: string;
let serviceKey: string;
let admin: SupabaseClient;
let fake: HttpServer;
let fakeUrl: string;

const memory = () => {
  const m = new Map<string, string>();
  return {
    getItem: (k: string) => m.get(k) ?? null,
    setItem: (k: string, v: string) => void m.set(k, v),
    removeItem: (k: string) => void m.delete(k),
  };
};
const client = (flowType: 'implicit' | 'pkce' = 'implicit') =>
  createClient(url, anonKey, {
    auth: { storage: memory(), autoRefreshToken: false, persistSession: true, flowType, detectSessionInUrl: false },
  });
const png = (w: number, h: number) =>
  sharp({ create: { width: w, height: h, channels: 3, background: '#2a6' } })
    .png()
    .toBuffer();
async function signedIn(email: string) {
  const c = client();
  const { error } = await c.auth.signUp({ email, password: 'correct horse battery staple' });
  assert.equal(error, null);
  return c;
}

before(async () => {
  // A stand-in for GitHub: approves every sign-in.
  fake = createHttp((req, res) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      res.setHeader('content-type', 'application/json');
      if (req.url === '/login/oauth/access_token') {
        const form = new URLSearchParams(body);
        if (form.get('code') !== 'good-code') return res.end(JSON.stringify({ error: 'bad_verification_code' }));
        return res.end(JSON.stringify({ access_token: 'gh-token', token_type: 'bearer' }));
      }
      if (req.url === '/user') return res.end(JSON.stringify({ id: 4242, login: 'octo', name: 'Octo Cat' }));
      if (req.url === '/user/emails')
        return res.end(JSON.stringify([{ email: 'octo@example.com', primary: true, verified: true }]));
      res.statusCode = 404;
      res.end('{}');
    });
  });
  await new Promise<void>((r) => fake.listen(0, '127.0.0.1', () => r()));
  fakeUrl = `http://127.0.0.1:${(fake.address() as { port: number }).port}`;
  s = await freshServer(DB, {
    AUTH_EMAIL_CONFIRM: 'false',
    SITE_URL: 'https://app.example.com',
    FUNCTIONS_DIR: '/tmp/bauta-test-functions-compat',
    AUTH_GITHUB_CLIENT_ID: 'gh-client',
    AUTH_GITHUB_SECRET: 'gh-secret',
    AUTH_GITHUB_AUTHORIZE_URL: `${fakeUrl}/login/oauth/authorize`,
    AUTH_GITHUB_TOKEN_URL: `${fakeUrl}/login/oauth/access_token`,
    AUTH_GITHUB_USERINFO_URL: `${fakeUrl}/user`,
    AUTH_GITHUB_EMAILS_URL: `${fakeUrl}/user/emails`,
  });
  await s.app.listen({ port: 0, host: '127.0.0.1' });
  url = `http://127.0.0.1:${(s.app.server.address() as { port: number }).port}`;
  anonKey = await s.ctx.jwt.anonKey;
  serviceKey = await s.ctx.jwt.serviceKey;
  admin = createClient(url, serviceKey, { auth: { persistSession: false, autoRefreshToken: false } });
});

after(async () => {
  await s?.close();
  fake?.close();
  for (const k of Object.keys(process.env))
    if (k.startsWith('AUTH_GITHUB_') || k === 'SITE_URL' || k === 'FUNCTIONS_DIR') delete process.env[k];
});

test('functions.invoke: a JSON body, the caller’s token, headers, and errors as FunctionsHttpError', async () => {
  const put = await fetch(`${url}/admin/v1/functions/hello`, {
    method: 'PUT',
    headers: { apikey: serviceKey, 'content-type': 'application/json' },
    body: JSON.stringify({
      source: `Deno.serve(async (req) => {
        const { name } = await req.json();
        if (name === 'fail') return Response.json({ error: 'no' }, { status: 418 });
        return Response.json({ hello: name, auth: req.headers.get('authorization') ? 'yes' : 'no', x: req.headers.get('x-trace') });
      });`,
    }),
  });
  assert.equal(put.status, 200, await put.text());
  const c = await signedIn('fn-user@example.com');
  const { data, error } = await c.functions.invoke('hello', { body: { name: 'Ada' }, headers: { 'x-trace': 't1' } });
  assert.equal(error, null);
  assert.deepEqual(data, { hello: 'Ada', auth: 'yes', x: 't1' });
  const bad = await c.functions.invoke('hello', { body: { name: 'fail' } });
  assert.equal(bad.error?.name, 'FunctionsHttpError');
  assert.equal((bad.error as { context: Response }).context.status, 418);
});

test('presence: track, sync with both members, untrack', async () => {
  const a = client();
  const b = client();
  const room = 'presence-room';
  const chA = a.channel(room, { config: { presence: { key: 'alice' } } });
  const chB = b.channel(room, { config: { presence: { key: 'bob' } } });
  // supabase-js wants presence callbacks before subscribe().
  const both = new Promise<Record<string, unknown[]>>((resolve) =>
    chA.on('presence', { event: 'sync' }, () => {
      const st = chA.presenceState();
      if (st.alice && st.bob) resolve(st);
    }),
  );
  const left = new Promise<void>((resolve) =>
    chA.on('presence', { event: 'leave' }, ({ key }) => key === 'bob' && resolve()),
  );
  const subscribed = (ch: ReturnType<SupabaseClient['channel']>) =>
    new Promise<void>((resolve) => ch.subscribe((st) => st === 'SUBSCRIBED' && resolve()));
  await subscribed(chA);
  await subscribed(chB);
  await chA.track({ status: 'editing' });
  await chB.track({ status: 'reading' });
  const st = await Promise.race([
    both,
    new Promise<never>((_, rej) => setTimeout(() => rej(new Error('no presence sync with both')), 5000)),
  ]);
  assert.equal((st.bob[0] as { status: string }).status, 'reading');
  await chB.untrack();
  await Promise.race([left, new Promise((_, rej) => setTimeout(() => rej(new Error('no leave')), 5000))]);
  await a.removeAllChannels();
  await b.removeAllChannels();
});

test('OAuth with PKCE: signInWithOAuth, the provider round trip, exchangeCodeForSession', async () => {
  const c = client('pkce');
  const { data, error } = await c.auth.signInWithOAuth({
    provider: 'github',
    options: { redirectTo: 'https://app.example.com/after', skipBrowserRedirect: true },
  });
  assert.equal(error, null);
  const authorize = new URL(data.url!);
  assert.ok(authorize.searchParams.get('code_challenge'), 'supabase-js sent a PKCE challenge');
  // The browser: BautaBase → the provider (approves) → BautaBase's callback → the app with ?code=.
  const toProvider = await fetch(authorize, { redirect: 'manual' });
  assert.equal(toProvider.status, 302);
  const state = new URL(toProvider.headers.get('location')!).searchParams.get('state')!;
  const back = await fetch(`${url}/auth/v1/callback?${new URLSearchParams({ code: 'good-code', state })}`, {
    redirect: 'manual',
  });
  const landing = new URL(back.headers.get('location')!);
  assert.equal(landing.origin + landing.pathname, 'https://app.example.com/after');
  const code = landing.searchParams.get('code');
  assert.ok(code, landing.href);
  const ex = await c.auth.exchangeCodeForSession(code);
  assert.equal(ex.error, null);
  assert.equal(ex.data.user?.email, 'octo@example.com');
  assert.equal((await c.auth.getUser()).data.user?.identities?.[0]?.provider, 'github');
  // Known difference, recorded in docs/supabase-comparison.md: Supabase sets
  // app_metadata.provider to the first sign-in method ('github'); BautaBase's token says 'email'
  // when the account has an email, and lists 'github' in app_metadata.providers.
  const claims = JSON.parse(Buffer.from(ex.data.session!.access_token.split('.')[1], 'base64url').toString());
  assert.ok(claims.app_metadata.providers.includes('github'));
  // A code works once.
  const again = await client('pkce').auth.exchangeCodeForSession(code);
  assert.ok(again.error);
});

test('MFA: enroll a TOTP factor, challenge and verify, assurance level 2, unenroll', async () => {
  const c = await signedIn('mfa-user@example.com');
  const en = await c.auth.mfa.enroll({ factorType: 'totp', friendlyName: 'phone' });
  assert.equal(en.error, null);
  assert.match(en.data!.totp.uri, /^otpauth:\/\/totp\//);
  const code = totp(base32Decode(en.data!.totp.secret), currentStep());
  const v = await c.auth.mfa.challengeAndVerify({ factorId: en.data!.id, code });
  assert.equal(v.error, null);
  const aal = await c.auth.mfa.getAuthenticatorAssuranceLevel();
  assert.equal(aal.data?.currentLevel, 'aal2');
  const factors = await c.auth.mfa.listFactors();
  assert.equal(factors.data?.totp.length, 1);
  assert.equal(factors.data?.totp[0].status, 'verified');
  // Known difference, recorded in docs/supabase-comparison.md: Supabase answers unenroll with
  // 200 and {"id": …}; BautaBase answers 204 with no body, which supabase-js 2.x reports as an error
  // although the factor is removed. Changing the response is a public API change for the owner.
  await c.auth.mfa.unenroll({ factorId: en.data!.id });
  assert.equal((await c.auth.mfa.listFactors()).data?.totp.length, 0, 'the factor is removed');
});

test('email one-time code: signInWithOtp, then verifyOtp', async () => {
  const c = client();
  const sent = await c.auth.signInWithOtp({ email: 'otp-user@example.com' });
  assert.equal(sent.error, null);
  const mail = s.ctx.auth.mailer.outbox.filter((m) => m.to === 'otp-user@example.com').at(-1)!;
  const token = /code: (\d{6})/.exec(mail.text)![1];
  const wrong = await c.auth.verifyOtp({ email: 'otp-user@example.com', token: '000000', type: 'email' });
  assert.ok(wrong.error);
  const ok = await c.auth.verifyOtp({ email: 'otp-user@example.com', token, type: 'email' });
  assert.equal(ok.error, null);
  assert.equal(ok.data.user?.email, 'otp-user@example.com');
  assert.equal((await c.auth.getUser()).data.user?.email, 'otp-user@example.com');
});

test('resumable upload (TUS, as tus-js-client sends it) in two chunks, then downloaded with supabase-js', async () => {
  assert.equal((await admin.storage.createBucket('uploads', { public: false })).error, null);
  const body = Buffer.alloc(300_000, 7);
  body.write('resumable', 0);
  const meta = (o: Record<string, string>) =>
    Object.entries(o)
      .map(([k, v]) => `${k} ${Buffer.from(v).toString('base64')}`)
      .join(',');
  const auth = { authorization: `Bearer ${serviceKey}`, apikey: serviceKey, 'tus-resumable': '1.0.0' };
  const create = await fetch(`${url}/storage/v1/upload/resumable`, {
    method: 'POST',
    headers: {
      ...auth,
      'upload-length': String(body.length),
      'x-upsert': 'true',
      'upload-metadata': meta({
        bucketName: 'uploads',
        objectName: 'big/file.bin',
        contentType: 'application/octet-stream',
      }),
    },
  });
  assert.equal(create.status, 201, await create.clone().text());
  const location = new URL(create.headers.get('location')!, url).href;
  let offset = 0;
  for (const chunk of [body.subarray(0, 200_000), body.subarray(200_000)]) {
    const r = await fetch(location, {
      method: 'PATCH',
      headers: { ...auth, 'upload-offset': String(offset), 'content-type': 'application/offset+octet-stream' },
      body: chunk,
    });
    assert.equal(r.status, 204, await r.text());
    offset = Number(r.headers.get('upload-offset'));
    // Resuming asks where the upload stands (tus-js-client after a dropped connection).
    if (offset < body.length) {
      const head = await fetch(location, { method: 'HEAD', headers: auth });
      assert.equal(head.headers.get('upload-offset'), String(offset));
    }
  }
  assert.equal(offset, body.length);
  const got = await admin.storage.from('uploads').download('big/file.bin');
  assert.equal(got.error, null);
  assert.ok(Buffer.from(await got.data!.arrayBuffer()).equals(body));
});

test('image transformations: getPublicUrl and createSignedUrl with transform, download with transform', async () => {
  assert.equal((await admin.storage.createBucket('photos', { public: true })).error, null);
  const up = await admin.storage.from('photos').upload('banner.png', await png(400, 200), { contentType: 'image/png' });
  assert.equal(up.error, null);
  const pub = admin.storage.from('photos').getPublicUrl('banner.png', { transform: { width: 100, height: 50 } });
  assert.match(pub.data.publicUrl, /\/storage\/v1\/render\/image\/public\/photos\/banner\.png\?/);
  const r = await fetch(pub.data.publicUrl);
  assert.equal(r.status, 200);
  const m = await sharp(Buffer.from(await r.arrayBuffer())).metadata();
  assert.deepEqual([m.width, m.height], [100, 50]);
  const signed = await admin.storage
    .from('photos')
    .createSignedUrl('banner.png', 60, { transform: { width: 80, format: 'origin' } });
  assert.equal(signed.error, null);
  const sr = await fetch(signed.data!.signedUrl);
  assert.equal(sr.status, 200);
  assert.equal((await sharp(Buffer.from(await sr.arrayBuffer())).metadata()).width, 80);
  const dl = await admin.storage.from('photos').download('banner.png', { transform: { width: 40 } });
  assert.equal(dl.error, null);
  assert.equal((await sharp(Buffer.from(await dl.data!.arrayBuffer())).metadata()).width, 40);
});
