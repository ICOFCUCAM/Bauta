import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import pg from 'pg';
import type { Server } from '../../src/server.js';
import { freshServer, newIp } from './helpers.js';
import { base32Encode, SecretBox } from '../../src/auth/mfa.js';
import { sourceClient } from '../../src/auth/import-supabase.js';

/**
 * Moving users from Supabase: a database shaped like a Supabase project's `auth` schema (enums,
 * digit-only phones, plain-text refresh tokens, bcrypt passwords from pgcrypto) is imported, and
 * the users then sign in, refresh their Supabase sessions and keep their MFA on BautaBase.
 */
const ADMIN_URL = process.env.TEST_ADMIN_DATABASE_URL ?? 'postgres://postgres@127.0.0.1:5432/postgres';
const SRC = 'bauta_test_supabase_source';
let s: Server;
let service: string;
let src: pg.Client;
let srcUrl: string;
const ALICE = '11111111-1111-4111-8111-111111111111';
const BOB = '22222222-2222-4222-8222-222222222222';
const CAROL = '33333333-3333-4333-8333-333333333333';
const DAVE = '44444444-4444-4444-8444-444444444444';
const EVE = '55555555-5555-4555-8555-555555555555';
const GONE = '66666666-6666-4666-8666-666666666666';
const SESSION = '77777777-7777-4777-8777-777777777777';
const TOTP_SECRET = Buffer.from('12345678901234567890');

before(async () => {
  const admin = new pg.Client({ connectionString: ADMIN_URL });
  await admin.connect();
  await admin.query(`DROP DATABASE IF EXISTS ${SRC} WITH (FORCE)`);
  await admin.query(`CREATE DATABASE ${SRC}`);
  await admin.end();
  const u = new URL(ADMIN_URL);
  u.pathname = `/${SRC}`;
  u.searchParams.set('sslmode', 'disable');
  srcUrl = u.toString();
  src = new pg.Client({ connectionString: srcUrl });
  await src.connect();
  // The parts of Supabase's auth schema that the import reads (GoTrue's own column names and types).
  await src.query(`
    CREATE EXTENSION IF NOT EXISTS pgcrypto;
    CREATE SCHEMA auth;
    CREATE TYPE auth.aal_level AS ENUM ('aal1', 'aal2', 'aal3');
    CREATE TYPE auth.factor_type AS ENUM ('totp', 'webauthn', 'phone');
    CREATE TYPE auth.factor_status AS ENUM ('unverified', 'verified');
    CREATE TABLE auth.users (
      instance_id uuid, id uuid PRIMARY KEY, aud varchar(255), role varchar(255), email varchar(255),
      encrypted_password varchar(255), email_confirmed_at timestamptz, invited_at timestamptz,
      confirmation_token varchar(255), last_sign_in_at timestamptz, raw_app_meta_data jsonb,
      raw_user_meta_data jsonb, is_super_admin bool, created_at timestamptz, updated_at timestamptz,
      phone text, phone_confirmed_at timestamptz, banned_until timestamptz, deleted_at timestamptz,
      is_sso_user bool NOT NULL DEFAULT false, is_anonymous bool NOT NULL DEFAULT false,
      confirmed_at timestamptz GENERATED ALWAYS AS (LEAST(email_confirmed_at, phone_confirmed_at)) STORED);
    CREATE TABLE auth.identities (
      provider_id text NOT NULL, user_id uuid NOT NULL, identity_data jsonb NOT NULL, provider text NOT NULL,
      last_sign_in_at timestamptz, created_at timestamptz, updated_at timestamptz, email text,
      id uuid PRIMARY KEY DEFAULT gen_random_uuid());
    CREATE TABLE auth.mfa_factors (
      id uuid PRIMARY KEY, user_id uuid NOT NULL, friendly_name text, factor_type auth.factor_type NOT NULL,
      status auth.factor_status NOT NULL, created_at timestamptz NOT NULL, updated_at timestamptz NOT NULL,
      secret text, phone text);
    CREATE TABLE auth.sessions (
      id uuid PRIMARY KEY, user_id uuid NOT NULL, created_at timestamptz, updated_at timestamptz,
      aal auth.aal_level, not_after timestamptz, user_agent text, ip inet);
    CREATE TABLE auth.refresh_tokens (
      instance_id uuid, id bigserial PRIMARY KEY, token varchar(255), user_id varchar(255), revoked bool,
      created_at timestamptz, updated_at timestamptz, parent varchar(255), session_id uuid);
  `);
  const meta = { provider: 'email', providers: ['email'] };
  await src.query(
    `INSERT INTO auth.users (id, aud, role, email, encrypted_password, email_confirmed_at, raw_app_meta_data,
                             raw_user_meta_data, created_at, updated_at, phone, phone_confirmed_at, deleted_at)
     VALUES ($1, 'authenticated', 'authenticated', 'Alice@Example.com', crypt('alice-secret-pw', gen_salt('bf', 6)),
             now(), $6, '{"name":"Alice"}', '2024-01-02', '2024-01-03', NULL, NULL, NULL),
            ($2, 'authenticated', 'manager', NULL, crypt('bob-secret-pw', gen_salt('bf', 6)), NULL, $6, '{}',
             now(), now(), '4712345678', now(), NULL),
            ($3, 'authenticated', 'manager', 'carol@example.com', crypt('x', gen_salt('bf', 4)), now(), $6, '{}',
             now(), now(), NULL, NULL, NULL),
            ($4, 'authenticated', 'authenticated', 'dave@example.com', NULL, now(),
             '{"provider":"google","providers":["google"]}', '{}', now(), now(), NULL, NULL, NULL),
            ($5, 'authenticated', 'authenticated', 'eve@example.com', crypt('eve-secret-pw', gen_salt('bf', 6)),
             now(), $6, '{}', now(), now(), NULL, NULL, NULL),
            ($7, 'authenticated', 'authenticated', 'gone@example.com', NULL, now(), $6, '{}', now(), now(),
             NULL, NULL, now())`,
    [ALICE, BOB, CAROL, DAVE, EVE, JSON.stringify(meta), GONE],
  );
  await src.query(
    `INSERT INTO auth.identities (provider_id, user_id, identity_data, provider, email, created_at)
     VALUES ($1::text, $1::uuid, jsonb_build_object('sub', $1::text, 'email', 'alice@example.com'), 'email', 'alice@example.com', now()),
            ('g-1234', $2::uuid, '{"sub":"g-1234","email":"dave@example.com"}', 'google', 'dave@example.com', now())`,
    [ALICE, DAVE],
  );
  await src.query(
    `INSERT INTO auth.mfa_factors (id, user_id, friendly_name, factor_type, status, created_at, updated_at, secret)
     VALUES (gen_random_uuid(), $1, 'phone app', 'totp', 'verified', now(), now(), $2),
            (gen_random_uuid(), $1, 'half done', 'totp', 'unverified', now(), now(), $2)`,
    [EVE, base32Encode(TOTP_SECRET)],
  );
  await src.query(
    `INSERT INTO auth.sessions (id, user_id, created_at, aal, user_agent, ip) VALUES ($1, $2, now(), 'aal1', 'test-agent', '10.1.2.3');
     INSERT INTO auth.refresh_tokens (token, user_id, revoked, created_at, session_id)
     VALUES ('old-rotated-tok', $2, true, now(), $1), ('alice-live-tok', $2, false, now(), $1)`
      .replace(/\$1/g, `'${SESSION}'`)
      .replace(/\$2/g, `'${ALICE}'`),
  );

  s = await freshServer('bauta_test_auth_import', { WEBHOOK_ALLOW_PRIVATE_NETWORKS: 'true' });
  service = await s.ctx.jwt.serviceKey;
  // Someone already here with Carol's email: reported, never overwritten.
  await s.ctx.db.query(`INSERT INTO auth.users (email, email_confirmed_at) VALUES ('carol@example.com', now())`);
});

after(async () => {
  await s.close();
  await src.end();
});

const call = (method: 'GET' | 'POST', url: string, payload?: object, key = service) =>
  s.app.inject({
    method,
    url,
    headers: { apikey: key, authorization: `Bearer ${key}` },
    remoteAddress: newIp(),
    ...(payload ? { payload } : {}),
  });

async function runImport(body: object) {
  const r = await call('POST', '/admin/v1/auth/imports', { type: 'supabase', database_url: srcUrl, ...body });
  assert.equal(r.statusCode, 202, r.body);
  for (let i = 0; i < 100; i++) {
    const job = (await call('GET', `/admin/v1/auth/imports/${r.json().id}`)).json();
    if (job.status !== 'running') return job;
    await new Promise((res) => setTimeout(res, 100));
  }
  throw new Error('import did not finish');
}

test('a dry run reports what would happen and writes nothing', async () => {
  const job = await runImport({ dry_run: true, sessions: true });
  assert.equal(job.status, 'done', job.error);
  assert.equal(job.report.users_seen, 6);
  assert.equal(job.report.users_imported, 4);
  assert.equal(job.report.users_deleted_skipped, 1);
  assert.deepEqual(
    job.report.conflicts.map((c: { id: string }) => c.id),
    [CAROL],
  );
  assert.equal(job.source.host.includes('@'), false);
  assert.equal(JSON.stringify(job).includes(new URL(srcUrl).password || '\u0000'), false);
  const { rows } = await s.ctx.db.query(`SELECT count(*)::int AS n FROM auth.users WHERE id = $1`, [ALICE]);
  assert.equal(rows[0].n, 0);
});

test('users, identities, MFA and sessions arrive with their ids; the passwords work', async () => {
  const job = await runImport({ sessions: true });
  assert.equal(job.status, 'done', job.error);
  const r = job.report;
  assert.equal(r.users_imported, 4);
  assert.equal(r.users_without_password, 1); // Dave signs in with Google
  assert.equal(r.identities_imported, 2);
  assert.equal(r.factors_imported, 1); // the unverified factor is not copied
  assert.equal(r.sessions_imported, 1); // the rotated token is not copied
  assert.ok(r.warnings.some((w: string) => w.includes('"manager"')));

  const users = (
    await s.ctx.db.query(
      `SELECT id, email, phone, role, user_metadata, app_metadata, created_at FROM auth.users WHERE id = ANY($1) ORDER BY id`,
      [[ALICE, BOB, DAVE, EVE, GONE]],
    )
  ).rows;
  assert.deepEqual(
    users.map((u) => u.id),
    [ALICE, BOB, DAVE, EVE],
  );
  assert.equal(users[0].email, 'alice@example.com');
  assert.equal(users[0].user_metadata.name, 'Alice');
  assert.equal(users[0].created_at.toISOString().slice(0, 10), '2024-01-02');
  assert.equal(users[1].phone, '+4712345678');
  assert.equal(users[1].role, 'authenticated'); // "manager" doesn't exist here
  assert.equal(
    (await s.ctx.db.query(`SELECT user_id FROM auth.identities WHERE provider = 'google' AND provider_id = 'g-1234'`))
      .rows[0].user_id,
    DAVE,
  );

  // Alice signs in with her Supabase password; it is rehashed with scrypt on the way.
  const signIn = (email: string, password: string) =>
    s.app.inject({
      method: 'POST',
      url: '/auth/v1/token?grant_type=password',
      headers: { apikey: service },
      payload: { email, password },
      remoteAddress: newIp(),
    });
  assert.equal((await signIn('alice@example.com', 'wrong-password')).statusCode, 400);
  const ok = await signIn('alice@example.com', 'alice-secret-pw');
  assert.equal(ok.statusCode, 200, ok.body);
  assert.equal(ok.json().user.id, ALICE);
  const hash = (await s.ctx.db.query(`SELECT password_hash FROM auth.users WHERE id = $1`, [ALICE])).rows[0]
    .password_hash;
  assert.match(hash, /^scrypt\$/);
  assert.equal((await signIn('alice@example.com', 'alice-secret-pw')).statusCode, 200);

  // Her session from Supabase refreshes on BautaBase; reusing the token afterwards ends the session.
  const refresh = (token: string) =>
    s.app.inject({
      method: 'POST',
      url: '/auth/v1/token?grant_type=refresh_token',
      headers: { apikey: service },
      payload: { refresh_token: token },
      remoteAddress: newIp(),
    });
  assert.equal((await refresh('old-rotated-tok')).statusCode, 401);
  const fresh = await refresh('alice-live-tok');
  assert.equal(fresh.statusCode, 200, fresh.body);
  assert.equal(fresh.json().user.id, ALICE);
  assert.equal((await refresh('alice-live-tok')).statusCode, 401);

  // Eve's authenticator app keeps working: the secret was re-encrypted with BautaBase's key.
  const f = (await s.ctx.db.query(`SELECT secret_enc, status FROM auth.mfa_factors WHERE user_id = $1`, [EVE])).rows;
  assert.equal(f.length, 1);
  assert.equal(f[0].status, 'verified');
  assert.deepEqual(new SecretBox(s.ctx.cfg.jwtSecret).open(f[0].secret_enc), TOTP_SECRET);
});

test('running it again skips users already here', async () => {
  const job = await runImport({});
  assert.equal(job.status, 'done', job.error);
  assert.equal(job.report.users_imported, 0);
  assert.equal(job.report.users_existing, 4);
  const list = (await call('GET', '/admin/v1/auth/imports')).json();
  assert.ok(list.length >= 3);
});

test('wrong sources are refused at once; private hosts need WEBHOOK_ALLOW_PRIVATE_NETWORKS', async () => {
  const bad = await call('POST', '/admin/v1/auth/imports', { database_url: 'https://example.com' });
  assert.equal(bad.statusCode, 400);
  const wrongDb = new URL(srcUrl);
  wrongDb.pathname = '/postgres';
  const notSupabase = await call('POST', '/admin/v1/auth/imports', { database_url: wrongDb.toString() });
  assert.equal(notSupabase.statusCode, 400);
  assert.equal(notSupabase.json().error, 'not_supabase');
  await assert.rejects(
    sourceClient(srcUrl, { ...s.ctx.cfg, webhooks: { ...s.ctx.cfg.webhooks, allowPrivateNetworks: false } }),
    (e: { code?: string }) => e.code === 'private_source',
  );
  // Reading users needs users:read, importing users:write.
  const t = await call('POST', '/admin/v1/tokens', { name: 'reader', scopes: ['users:read'] });
  const reader = t.json().token as string;
  assert.equal((await call('GET', '/admin/v1/auth/imports', undefined, reader)).statusCode, 200);
  assert.equal((await call('POST', '/admin/v1/auth/imports', { database_url: srcUrl }, reader)).statusCode, 403);
});

test('bauta auth import-supabase runs an import and prints the report', async () => {
  const { importSupabaseUsers } = await import('../../src/cli/users.js');
  const out: string[] = [];
  const io = { out: (l: string) => out.push(l), err: () => {} };
  const t = {
    kind: 'remote' as const,
    url: '',
    key: service,
    request: async <T>(method: string, path: string, body?: unknown) => {
      const r = await s.app.inject({
        method: method as 'GET' | 'POST',
        url: path,
        headers: { apikey: service, authorization: `Bearer ${service}` },
        remoteAddress: newIp(),
        ...(body ? { payload: body as object } : {}),
      });
      if (r.statusCode >= 400) throw new Error(r.body);
      return r.json() as T;
    },
  };
  const job = await importSupabaseUsers(io, t, srcUrl, { dryRun: true }, () => new Promise((r) => setTimeout(r, 50)));
  assert.equal(job.status, 'done');
  const text = out.join('\n');
  assert.match(text, /Dry run: nothing was written/);
  assert.match(text, /Already here \(skipped\)\s+4/);
  await assert.rejects(importSupabaseUsers(io, t, undefined, {}), /SUPABASE_DB_URL/);
});
