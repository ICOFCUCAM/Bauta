import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import type { Server } from '../../src/server.js';
import { freshServer, newIp } from './helpers.js';

let s: Server;
let anon: string;
let service: string;
let alice: Record<string, string>;
let bob: Record<string, string>;

before(async () => {
  s = await freshServer('stopalava_test_storage2');
  anon = await s.ctx.jwt.anonKey;
  service = await s.ctx.jwt.serviceKey;
  const user = async (email: string) => {
    const r = await s.app.inject({
      method: 'POST',
      url: '/auth/v1/signup',
      headers: { apikey: anon },
      payload: { email, password: 'storage passphrase' },
    });
    return { apikey: anon, authorization: `Bearer ${r.json().access_token}` };
  };
  alice = await user('alice.s@example.com');
  bob = await user('bob.s@example.com');
  for (const [id, pub] of [
    ['docs', false],
    ['archive', false],
    ['assets', true],
  ] as const) {
    await s.app.inject({
      method: 'POST',
      url: '/storage/v1/bucket',
      headers: { apikey: service },
      payload: { id, public: pub },
    });
  }
});

after(async () => {
  await s.close();
});

const req = (method: 'GET' | 'POST' | 'PUT', url: string, headers: Record<string, string>, payload?: unknown) =>
  s.app.inject({ method, url, headers, payload: payload as string, remoteAddress: newIp() });
const upload = (bucket: string, name: string, body: string, headers: Record<string, string>, extra = {}) =>
  req('POST', `/storage/v1/object/${bucket}/${name}`, { ...headers, 'content-type': 'text/plain', ...extra }, body);

test('move and copy within and across buckets, respecting ownership', async () => {
  await upload('docs', 'a/one.txt', 'hello', alice);
  const moved = await req('POST', '/storage/v1/object/move', alice, {
    bucketId: 'docs',
    sourceKey: 'a/one.txt',
    destinationKey: 'a/renamed.txt',
  });
  assert.equal(moved.statusCode, 200, moved.body);
  assert.equal((await req('GET', '/storage/v1/object/docs/a/renamed.txt', alice)).body, 'hello');
  assert.equal((await req('GET', '/storage/v1/object/docs/a/one.txt', alice)).statusCode, 404);

  const across = await req('POST', '/storage/v1/object/move', alice, {
    bucketId: 'docs',
    sourceKey: 'a/renamed.txt',
    destinationBucket: 'archive',
    destinationKey: '2026/renamed.txt',
  });
  assert.equal(across.json().Key, 'archive/2026/renamed.txt');
  assert.equal((await req('GET', '/storage/v1/object/archive/2026/renamed.txt', alice)).body, 'hello');

  const copy = await req('POST', '/storage/v1/object/copy', alice, {
    bucketId: 'archive',
    sourceKey: '2026/renamed.txt',
    destinationBucket: 'docs',
    destinationKey: 'copy.txt',
  });
  assert.equal(copy.statusCode, 200, copy.body);
  assert.equal((await req('GET', '/storage/v1/object/docs/copy.txt', alice)).body, 'hello');
  assert.equal((await req('GET', '/storage/v1/object/archive/2026/renamed.txt', alice)).body, 'hello'); // source kept

  // Bob can't move or copy Alice's files (RLS hides them).
  const steal = await req('POST', '/storage/v1/object/copy', bob, {
    bucketId: 'docs',
    sourceKey: 'copy.txt',
    destinationKey: 'mine.txt',
  });
  assert.equal(steal.statusCode, 404);
  const hijack = await req('POST', '/storage/v1/object/move', bob, {
    bucketId: 'docs',
    sourceKey: 'copy.txt',
    destinationKey: 'x.txt',
  });
  assert.equal(hijack.statusCode, 404);
  const clash = await req('POST', '/storage/v1/object/copy', alice, {
    bucketId: 'docs',
    sourceKey: 'copy.txt',
    destinationKey: 'copy.txt',
  });
  assert.equal(clash.statusCode, 409);
});

test('object info and download options', async () => {
  await upload('docs', 'report.pdf', '%PDF-1.4', alice, { 'content-type': 'application/pdf' });
  const info = await req('GET', '/storage/v1/object/info/docs/report.pdf', alice);
  assert.equal(info.json().mime_type, 'application/pdf');
  assert.equal(info.json().size, 8);
  const inline = await req('GET', '/storage/v1/object/docs/report.pdf', alice);
  assert.match(String(inline.headers['content-disposition']), /^inline/);
  const dl = await req('GET', '/storage/v1/object/docs/report.pdf?download=Q3 report.pdf', alice);
  assert.equal(dl.headers['content-disposition'], 'attachment; filename="Q3 report.pdf"');
  assert.equal((await req('GET', '/storage/v1/object/info/docs/report.pdf', bob)).statusCode, 404);
});

test('per-object Cache-Control on public objects', async () => {
  await upload('assets', 'logo.svg', '<svg/>', alice, {
    'content-type': 'image/svg+xml',
    'cache-control': 'max-age=31536000',
  });
  const r = await req('GET', '/storage/v1/object/public/assets/logo.svg', {});
  assert.equal(r.headers['cache-control'], 'public, max-age=31536000');
  assert.match(String(r.headers['content-disposition']), /^attachment/); // SVG can carry script: never inline
  const bad = await upload('assets', 'x.txt', 'x', alice, { 'cache-control': 'max-age=1\r\nX-Evil: 1' });
  assert.equal(bad.statusCode, 400);
});

test('signed upload URLs: authorized at signing, single target, owner preserved', async () => {
  const signed = await req('POST', '/storage/v1/object/upload/sign/docs/uploads/photo.txt', alice);
  assert.equal(signed.statusCode, 200, signed.body);
  const { url } = signed.json();

  // Anyone holding the URL can upload: no credentials.
  const put = await req('PUT', url, { 'content-type': 'text/plain' }, 'uploaded via link');
  assert.equal(put.statusCode, 200, put.body);
  assert.equal((await req('GET', '/storage/v1/object/docs/uploads/photo.txt', alice)).body, 'uploaded via link'); // owned by Alice

  // The token is bound to its path.
  const other = await req('PUT', url.replace('photo.txt', 'other.txt'), { 'content-type': 'text/plain' }, 'x');
  assert.equal(other.statusCode, 403);
  // Without x-upsert, a second upload to the same path conflicts.
  assert.equal((await req('PUT', url, { 'content-type': 'text/plain' }, 'again')).statusCode, 409);

  // Anonymous callers can't sign uploads into a bucket they can't write to.
  const anonSign = await req('POST', '/storage/v1/object/upload/sign/docs/hack.txt', { apikey: anon });
  assert.equal(anonSign.statusCode, 403);
});

test('signed upload URLs with x-upsert: only the object the signer may update, and only once', async () => {
  await upload('docs', 'shared/report.txt', 'alice original', alice);

  // Bob may insert in this bucket but not update Alice's object: no overwrite URL for him.
  const bobSign = await req('POST', '/storage/v1/object/upload/sign/docs/shared/report.txt', {
    ...bob,
    'x-upsert': 'true',
  });
  assert.equal(bobSign.statusCode, 403, bobSign.body);
  assert.equal((await req('GET', '/storage/v1/object/docs/shared/report.txt', alice)).body, 'alice original');

  // Alice may: her URL overwrites her object once.
  const aliceSign = await req('POST', '/storage/v1/object/upload/sign/docs/shared/report.txt', {
    ...alice,
    'x-upsert': 'true',
  });
  assert.equal(aliceSign.statusCode, 200, aliceSign.body);
  const { url } = aliceSign.json();
  assert.equal((await req('PUT', url, { 'content-type': 'text/plain' }, 'alice v2')).statusCode, 200);
  assert.equal((await req('GET', '/storage/v1/object/docs/shared/report.txt', alice)).body, 'alice v2');
  const replay = await req('PUT', url, { 'content-type': 'text/plain' }, 'replayed');
  assert.equal(replay.statusCode, 409, replay.body);
  assert.equal((await req('GET', '/storage/v1/object/docs/shared/report.txt', alice)).body, 'alice v2');

  // An upsert URL for a name that is free can't later replace an object someone else created there.
  const early = await req('POST', '/storage/v1/object/upload/sign/docs/shared/race.txt', {
    ...bob,
    'x-upsert': 'true',
  });
  assert.equal(early.statusCode, 200, early.body);
  await upload('docs', 'shared/race.txt', 'alice got here first', alice);
  const late = await req('PUT', early.json().url, { 'content-type': 'text/plain' }, 'bob overwrite');
  assert.equal(late.statusCode, 409, late.body);
  assert.equal((await req('GET', '/storage/v1/object/docs/shared/race.txt', alice)).body, 'alice got here first');
});

test('bucket settings can be updated by the service role only', async () => {
  const upd = await req(
    'PUT',
    '/storage/v1/bucket/docs',
    { apikey: service },
    { file_size_limit: 4, allowed_mime_types: ['text/plain'] },
  );
  assert.equal(upd.statusCode, 200, upd.body);
  assert.equal((await upload('docs', 'big.txt', 'too long', alice)).statusCode, 413);
  assert.equal((await upload('docs', 'p.png', 'png', alice, { 'content-type': 'image/png' })).statusCode, 415);
  assert.equal((await req('PUT', '/storage/v1/bucket/docs', alice, { public: true })).statusCode, 403);
  const log = await req('GET', '/sentinel/v1/audit-log?action=bucket.update', { apikey: service });
  assert.equal(log.json().length, 1);
});
