import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import type { Server } from '../../src/server.js';
import { loadConfig } from '../../src/config.js';
import { groupOf, parseGroupLimits } from '../../src/sentinel/identity-limits.js';
import { freshServer, newIp } from './helpers.js';

// M6.8: rate limits per API key, per user and per route group, on top of Sentinel's per-address limit.
let s: Server;
let anon: string;
let service: string;

before(async () => {
  s = await freshServer('bauta_test_identity_limits', {
    RATE_LIMIT_PER_KEY: '30',
    RATE_LIMIT_PER_USER: '8',
    RATE_LIMIT_GROUPS: 'storage:5',
    SENTINEL_RATE_LIMIT_PER_MIN: '100000',
  });
  anon = await s.ctx.jwt.anonKey;
  service = await s.ctx.jwt.serviceKey;
  await s.ctx.db.query(
    `CREATE TABLE public.notes (id serial PRIMARY KEY); GRANT SELECT ON public.notes TO anon, authenticated;`,
  );
  await s.ctx.schema.load();
});

after(async () => {
  await s?.close();
});

const req = (url: string, headers: Record<string, string>) => s.app.inject({ url, headers, remoteAddress: newIp() }); // a new address each time: Sentinel's limit never applies

test('the group list is checked and routes map to groups', () => {
  assert.deepEqual(parseGroupLimits('rest:600, storage = 30'), { rest: 600, storage: 30 });
  assert.throws(() => parseGroupLimits('admin:5'), /group:number/);
  assert.throws(() => loadConfig({ ...process.env, RATE_LIMIT_GROUPS: 'rest' }), /RATE_LIMIT_GROUPS: "rest"/);
  assert.equal(groupOf('/rest/v1/:table'), 'rest');
  assert.equal(groupOf('/storage/v1/object/*'), 'storage');
  assert.equal(groupOf('/admin/v1/settings'), null);
});

test('a signed-in user is limited across addresses; a forged token spends nothing', async () => {
  const signup = await s.app.inject({
    method: 'POST',
    url: '/auth/v1/signup',
    remoteAddress: newIp(),
    headers: { apikey: service }, // the service key is not limited, so sign-up spends no anon allowance
    payload: { email: 'limited@example.com', password: 'correct horse battery staple' },
  });
  assert.equal(signup.statusCode, 200, signup.body);
  const user = { apikey: service, authorization: `Bearer ${signup.json().access_token}` };
  // A forged token for the same user fails verification and is not counted against them.
  const forged = { apikey: service, authorization: `Bearer ${signup.json().access_token.slice(0, -4)}AAAA` };
  for (let i = 0; i < 20; i++) assert.equal((await req('/rest/v1/notes', forged)).statusCode, 401);
  const codes: number[] = [];
  for (let i = 0; i < 9; i++) codes.push((await req('/rest/v1/notes', user)).statusCode);
  assert.deepEqual(codes, [200, 200, 200, 200, 200, 200, 200, 200, 429]);
  const r = await req('/rest/v1/notes', user);
  assert.equal(r.statusCode, 429);
  assert.equal(r.json().code, 'rate_limited');
  assert.match(r.json().message, /from this user: at most 8 a minute/);
  assert.equal(r.headers['ratelimit-limit'], '8');
  assert.equal(r.headers['ratelimit-remaining'], '0');
  assert.ok(Number(r.headers['retry-after']) >= 1);
});

test('the anon key is limited per key across addresses; the service key is not; route groups', async () => {
  const codes: number[] = [];
  for (let i = 0; i < 31; i++) codes.push((await req('/rest/v1/notes', { apikey: anon })).statusCode);
  assert.equal(codes.filter((c) => c === 200).length, 30);
  assert.equal(codes.at(-1), 429);
  const r = await req('/rest/v1/notes', { apikey: anon });
  assert.match(r.json().message, /with this API key/);
  // The service key is a server credential: limited per address by Sentinel only.
  for (let i = 0; i < 40; i++) assert.equal((await req('/rest/v1/notes', { apikey: service })).statusCode, 200);
  // Storage has its own, tighter limit per caller; with no key the caller is the address.
  const ip = newIp();
  const storage: number[] = [];
  for (let i = 0; i < 6; i++)
    storage.push((await s.app.inject({ url: '/storage/v1/bucket', remoteAddress: ip })).statusCode);
  assert.equal(storage.at(-1), 429);
  assert.ok(
    storage.slice(0, 5).every((c) => c !== 429),
    storage.join(','),
  );
  const after = await s.app.inject({ url: '/storage/v1/bucket', remoteAddress: ip });
  assert.match(after.json().message, /to the storage API: at most 5 a minute/);
  // Other groups and addresses are unaffected.
  assert.notEqual((await s.app.inject({ url: '/storage/v1/bucket', remoteAddress: newIp() })).statusCode, 429);
});

test('admin access tokens: a made-up one never gets through; a real one is exempt from these limits', async () => {
  // CodeQL flagged that the exemption looked at the prefix only. A made-up "stp_pat_…" token is refused
  // before any handler anyway; the exemption now also looks the token up.
  const ip = newIp();
  const fake = { authorization: 'Bearer stp_pat_madeupmadeupmadeupmadeup' };
  for (let i = 0; i < 6; i++)
    assert.equal((await s.app.inject({ url: '/storage/v1/bucket', headers: fake, remoteAddress: ip })).statusCode, 401);
  const created = await s.app.inject({
    method: 'POST',
    url: '/admin/v1/tokens',
    headers: { apikey: service, authorization: `Bearer ${service}` },
    payload: { name: 'limits', scopes: ['storage:read'] },
    remoteAddress: newIp(),
  });
  assert.equal(created.statusCode, 201, created.body);
  const real = { authorization: `Bearer ${created.json().token}` };
  const ip2 = newIp();
  for (let i = 0; i < 8; i++)
    assert.notEqual(
      (await s.app.inject({ url: '/storage/v1/bucket', headers: real, remoteAddress: ip2 })).statusCode,
      429,
    );
});
