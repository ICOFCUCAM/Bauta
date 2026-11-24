import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { readdir, readFile, rm } from 'node:fs/promises';
import path from 'node:path';
import sharp from 'sharp';
import type { Server } from '../../src/server.js';
import { freshServer, newIp } from './helpers.js';

/** The storage platform (design 06): versions, retention, quotas, listing, ranges, CORS, encryption. */
const DB = 'stopalava_test_storage_platform';
const KEY = randomBytes(32).toString('base64');
let s: Server;
let anon: string;
let service: string;
let alice: Record<string, string>;
let aliceId: string;
let bob: Record<string, string>;

before(async () => {
  // Files from an earlier run would be counted below.
  await rm(`/tmp/stopalava-test-storage-${DB}`, { recursive: true, force: true });
  s = await freshServer(DB, { STORAGE_ENCRYPTION_KEYS: `k1:${KEY}`, CORS_ORIGINS: '*' });
  anon = await s.ctx.jwt.anonKey;
  service = await s.ctx.jwt.serviceKey;
  svc.apikey = service;
  const user = async (email: string) => {
    const r = await s.app.inject({
      method: 'POST',
      url: '/auth/v1/signup',
      headers: { apikey: anon },
      payload: { email, password: 'platform passphrase' },
      remoteAddress: newIp(),
    });
    return {
      headers: { apikey: anon, authorization: `Bearer ${r.json().access_token}` },
      id: r.json().user.id as string,
    };
  };
  const a = await user('alice.p@example.com');
  alice = a.headers;
  aliceId = a.id;
  bob = (await user('bob.p@example.com')).headers;
});

after(async () => {
  await s.close();
});

const svc = { apikey: '' };
const req = (
  method: 'GET' | 'POST' | 'PUT' | 'DELETE' | 'HEAD' | 'OPTIONS',
  url: string,
  headers: Record<string, string> = {},
  payload?: unknown,
) =>
  s.app.inject({
    method,
    url,
    headers: Object.keys(headers).length ? headers : { apikey: service },
    payload: payload as string,
    remoteAddress: newIp(),
  });
const upload = (
  bucket: string,
  name: string,
  body: string | Buffer,
  headers: Record<string, string> = svc,
  extra = {},
) => req('POST', `/storage/v1/object/${bucket}/${name}`, { ...headers, 'content-type': 'text/plain', ...extra }, body);
const bucket = (id: string, settings: Record<string, unknown> = {}) =>
  req('POST', '/storage/v1/bucket', svc, { id, ...settings });

test('versioning keeps replaced and deleted files, which can be listed, downloaded and restored', async () => {
  assert.equal((await bucket('history', { versioning: true })).statusCode, 200);
  assert.equal((await upload('history', 'notes.txt', 'first')).statusCode, 200);
  const second = await upload('history', 'notes.txt', 'second', svc, { 'x-upsert': 'true' });
  assert.equal(second.statusCode, 200, second.body);
  assert.equal((await req('GET', '/storage/v1/object/history/notes.txt')).body, 'second');

  let v = (await req('GET', '/storage/v1/object/versions/history/notes.txt')).json();
  assert.equal(v.current.version, 2);
  assert.equal(v.versions.length, 1);
  assert.equal(v.versions[0].reason, 'overwritten');
  assert.equal((await req('GET', `/storage/v1/object/version/${v.versions[0].id}`)).body, 'first');

  // Restore the first version: the second becomes a version in turn.
  const restored = await req('POST', `/storage/v1/object/version/${v.versions[0].id}/restore`);
  assert.equal(restored.statusCode, 200, restored.body);
  assert.equal((await req('GET', '/storage/v1/object/history/notes.txt')).body, 'first');
  v = (await req('GET', '/storage/v1/object/versions/history/notes.txt')).json();
  assert.equal(v.versions.length, 2);

  // Deleting keeps the last contents as a version.
  assert.equal((await req('DELETE', '/storage/v1/object/history/notes.txt')).statusCode, 204);
  v = (await req('GET', '/storage/v1/object/versions/history/notes.txt')).json();
  assert.equal(v.current, null);
  assert.equal(v.versions[0].reason, 'deleted');
  assert.equal((await req('GET', `/storage/v1/object/version/${v.versions[0].id}`)).body, 'first');

  // Usage counts versions.
  const stats = (await s.ctx.db.query(`SELECT * FROM storage.bucket_stats WHERE bucket_id = 'history'`)).rows[0];
  assert.equal(Number(stats.objects), 0);
  assert.equal(Number(stats.versions), 3);

  // Deleting a version removes its file.
  const id = v.versions[0].id;
  assert.equal((await req('DELETE', `/storage/v1/object/version/${id}`)).statusCode, 204);
  assert.equal((await req('GET', `/storage/v1/object/version/${id}`)).statusCode, 404);
});

test('without versioning, an overwrite deletes the old file from storage', async () => {
  await bucket('plain');
  await upload('plain', 'a.txt', 'one');
  const before = (await s.ctx.db.query(`SELECT id FROM storage.objects WHERE name = 'a.txt'`)).rows[0].id;
  await upload('plain', 'a.txt', 'two', svc, { 'x-upsert': 'true' });
  const files = await readdir(path.join(`/tmp/stopalava-test-storage-${DB}`, 'plain'));
  assert.ok(!files.includes(before), 'the replaced file is gone');
  assert.equal(files.length, 1);
});

test('retention: governance can be overridden by the service role, compliance and legal holds cannot', async () => {
  await bucket('records', { retention_mode: 'governance', retention_days: 30 });
  await upload('records', 'invoice.pdf', 'invoice');
  let r = await req('DELETE', '/storage/v1/object/records/invoice.pdf');
  assert.equal(r.statusCode, 423, r.body);
  r = await upload('records', 'invoice.pdf', 'changed', svc, { 'x-upsert': 'true' });
  assert.equal(r.statusCode, 423);
  r = await req('POST', '/storage/v1/object/move', svc, {
    bucketId: 'records',
    sourceKey: 'invoice.pdf',
    destinationKey: 'x.pdf',
  });
  assert.equal(r.statusCode, 423);
  r = await req('DELETE', '/storage/v1/object/records/invoice.pdf', {
    apikey: service,
    'x-bypass-governance-retention': 'true',
  });
  assert.equal(r.statusCode, 204, r.body);
  const audited = await s.ctx.db.query(
    `SELECT detail FROM stopalava.audit_log WHERE action = 'storage.retention_bypass'`,
  );
  assert.equal(audited.rowCount, 1, 'the override is in the audit log');
  assert.equal(audited.rows[0].detail.deleted[0].name, 'invoice.pdf');

  await bucket('vault', { retention_mode: 'compliance', retention_days: 3650 });
  await upload('vault', 'contract.pdf', 'contract');
  r = await req('DELETE', '/storage/v1/object/vault/contract.pdf', {
    apikey: service,
    'x-bypass-governance-retention': 'true',
  });
  assert.equal(r.statusCode, 423, 'compliance ignores the bypass');
  // Retention can be extended, never shortened.
  const later = new Date(Date.now() + 4000 * 86400_000).toISOString();
  assert.equal(
    (await req('PUT', '/storage/v1/object/retention/vault/contract.pdf', svc, { retain_until: later })).statusCode,
    200,
  );
  r = await req('PUT', '/storage/v1/object/retention/vault/contract.pdf', svc, {
    retain_until: new Date().toISOString(),
  });
  assert.equal(r.statusCode, 423);
  // The bucket's compliance setting can't be weakened either.
  r = await req('PUT', '/storage/v1/bucket/vault', svc, { retention_mode: 'governance', retention_days: 1 });
  assert.equal(r.statusCode, 423);
  // Even SQL can't delete it.
  await assert.rejects(s.ctx.db.query(`DELETE FROM storage.objects WHERE bucket_id = 'vault'`), /retained until/);

  // Legal hold: no deletion while it is set, whatever the bucket.
  await upload('plain', 'evidence.txt', 'evidence');
  await req('PUT', '/storage/v1/object/retention/plain/evidence.txt', svc, { legal_hold: true });
  assert.equal((await req('DELETE', '/storage/v1/object/plain/evidence.txt')).statusCode, 423);
  await req('PUT', '/storage/v1/object/retention/plain/evidence.txt', svc, { legal_hold: false });
  assert.equal((await req('DELETE', '/storage/v1/object/plain/evidence.txt')).statusCode, 204);
});

test('quotas: bucket bytes, number of files, and per-user space', async () => {
  await bucket('small', { quota_bytes: 10, quota_objects: 3 });
  assert.equal((await upload('small', 'a', '12345')).statusCode, 200);
  assert.equal((await upload('small', 'b', '12345')).statusCode, 200);
  let r = await upload('small', 'c', '1');
  assert.equal(r.statusCode, 413, r.body);
  assert.equal(r.json().error, 'quota_exceeded');
  // Replacing a file frees its space first.
  assert.equal((await upload('small', 'a', '123', svc, { 'x-upsert': 'true' })).statusCode, 200);
  assert.equal((await upload('small', 'c', '12')).statusCode, 200);
  r = await upload('small', 'd', '');
  assert.ok(r.statusCode === 400 || r.statusCode === 413);
  await req('PUT', '/storage/v1/bucket/small', svc, { quota_bytes: null, quota_objects: 3 });
  r = await upload('small', 'd', 'x');
  assert.equal(r.statusCode, 413);
  assert.match(r.json().message, /maximum of 3 files/);

  await bucket('homes', { user_quota_bytes: 8 });
  // RLS: users can write their own files (default policy objects_owner_all).
  assert.equal((await upload('homes', `${aliceId}/a.txt`, '123456', alice)).statusCode, 200);
  r = await upload('homes', `${aliceId}/b.txt`, '123', alice);
  assert.equal(r.statusCode, 413);
  assert.match(r.json().message, /Your space/);
  assert.equal((await upload('homes', 'bob.txt', '1234567', bob)).statusCode, 200, 'each user has their own space');
});

test('listing: folders, search, type filter and sorting', async () => {
  await bucket('library');
  for (const [name, body, type] of [
    ['books/a.txt', 'aaa', 'text/plain'],
    ['books/b.txt', 'b', 'text/plain'],
    ['books/old/c.txt', 'cc', 'text/plain'],
    ['cover.png', 'png!', 'image/png'],
    ['readme.md', 'readme', 'text/markdown'],
  ])
    await upload('library', name, body, svc, { 'content-type': type });
  const list = async (body: unknown) => (await req('POST', '/storage/v1/object/list/library', svc, body)).json();

  const top = await list({ delimiter: '/' });
  assert.deepEqual(
    top.map((e: { name: string; id: string | null }) => [e.name, e.id === null]),
    [
      ['books', true],
      ['cover.png', false],
      ['readme.md', false],
    ],
  );
  const books = await list({ prefix: 'books/', delimiter: '/' });
  assert.deepEqual(
    books.map((e: { name: string }) => e.name),
    ['old', 'a.txt', 'b.txt'],
  );

  assert.deepEqual(
    (await list({ search: 'A.T' })).map((e: { name: string }) => e.name),
    ['books/a.txt'],
  );
  assert.deepEqual(
    (await list({ type: 'image/' })).map((e: { name: string }) => e.name),
    ['cover.png'],
  );
  const bySize = await list({ sortBy: { column: 'size', order: 'desc' } });
  assert.equal(bySize[0].name, 'readme.md');
  // The default stays compatible: every object under the prefix, full names.
  assert.deepEqual(
    (await list({ prefix: 'books/' })).map((e: { name: string }) => e.name),
    ['books/a.txt', 'books/b.txt', 'books/old/c.txt'],
  );

  // Bulk delete returns what was deleted.
  const del = await req('DELETE', '/storage/v1/object/library', svc, {
    prefixes: ['books/a.txt', 'books/b.txt', 'nope'],
  });
  assert.equal(del.statusCode, 200, del.body);
  assert.deepEqual(
    del
      .json()
      .map((o: { name: string }) => o.name)
      .sort(),
    ['books/a.txt', 'books/b.txt'],
  );
});

test('downloads: ranges, conditional requests, HEAD and CDN cache tags', async () => {
  await bucket('media', { public: true, cache_control: 'max-age=600' });
  const body = Buffer.from('0123456789abcdefghij');
  await upload('media', 'clip.bin', body, svc, { 'content-type': 'application/octet-stream' });
  const url = '/storage/v1/object/public/media/clip.bin';
  let r = await req('GET', url, { range: 'bytes=5-9' });
  assert.equal(r.statusCode, 206);
  assert.equal(r.body, '56789');
  assert.equal(r.headers['content-range'], 'bytes 5-9/20');
  r = await req('GET', url, { range: 'bytes=-3' });
  assert.equal(r.body, 'hij');
  assert.equal((await req('GET', url, { range: 'bytes=50-' })).statusCode, 416);
  r = await req('GET', url);
  assert.equal(r.headers['cache-control'], 'public, max-age=600');
  assert.match(String(r.headers['cache-tag']), /bucket-media,object-[0-9a-f]+/);
  assert.equal((await req('GET', url, { 'if-none-match': String(r.headers.etag) })).statusCode, 304);
  assert.equal((await req('GET', url, { 'if-modified-since': String(r.headers['last-modified']) })).statusCode, 304);
  r = await req('HEAD', url);
  assert.equal(r.statusCode, 200);
  assert.equal(r.headers['content-length'], '20');
  assert.equal(r.body, '');
});

test('per-bucket CORS narrows which sites may use a bucket from a browser', async () => {
  await bucket('app-files', { public: true, cors_origins: ['https://app.example.com'] });
  await upload('app-files', 'x.txt', 'x');
  const url = '/storage/v1/object/public/app-files/x.txt';
  let r = await req('GET', url, { origin: 'https://app.example.com' });
  assert.equal(r.headers['access-control-allow-origin'], 'https://app.example.com');
  r = await req('GET', url, { origin: 'https://evil.example' });
  assert.equal(r.headers['access-control-allow-origin'], undefined);
  r = await req('OPTIONS', url, { origin: 'https://evil.example', 'access-control-request-method': 'GET' });
  assert.equal(r.headers['access-control-allow-origin'], undefined);
  // Percent-encoding the path reaches the same bucket, so the same rule applies.
  for (const encoded of [
    '/%73torage/v1/object/public/app-files/x.txt',
    '/storage/v1/object/public/%61pp-files/x.txt',
  ]) {
    r = await req('GET', encoded, { origin: 'https://evil.example' });
    assert.equal(r.headers['access-control-allow-origin'], undefined, encoded);
  }
  // Other buckets follow CORS_ORIGINS.
  r = await req('GET', '/storage/v1/object/public/media/clip.bin', { origin: 'https://evil.example' });
  assert.equal(r.headers['access-control-allow-origin'], '*');
});

test('encryption: stored bytes are ciphertext; reads, ranges, copies and images still work', async () => {
  await bucket('secret', { encrypted: true });
  const text = Buffer.from('a confidential report '.repeat(10_000)); // several 64 KiB segments
  const up = await upload('secret', 'report.txt', text);
  assert.equal(up.statusCode, 200, up.body);
  const row = (await s.ctx.db.query(`SELECT id, encryption FROM storage.objects WHERE name = 'report.txt'`)).rows[0];
  assert.equal(row.encryption, 'local:k1');
  const stored = await readFile(path.join(`/tmp/stopalava-test-storage-${DB}`, 'secret', row.id));
  assert.ok(!stored.includes('confidential'), 'nothing readable on disk');
  assert.equal(stored.subarray(0, 4).toString(), 'STPE');

  assert.ok((await req('GET', '/storage/v1/object/secret/report.txt')).rawPayload.equals(text));
  const start = 65_530;
  const r = await req('GET', '/storage/v1/object/secret/report.txt', {
    apikey: service,
    range: `bytes=${start}-${start + 99}`,
  });
  assert.equal(r.statusCode, 206);
  assert.ok(r.rawPayload.equals(text.subarray(start, start + 100)), 'a range across a segment boundary');

  // Copy into a plain bucket stays readable (its stored form carries its key).
  await req('POST', '/storage/v1/object/copy', svc, {
    bucketId: 'secret',
    sourceKey: 'report.txt',
    destinationBucket: 'plain',
    destinationKey: 'copy.txt',
  });
  assert.ok((await req('GET', '/storage/v1/object/plain/copy.txt')).rawPayload.equals(text));
  // A plain file copied into the encrypted bucket gets encrypted.
  await upload('plain', 'clear.txt', 'clear text');
  await req('POST', '/storage/v1/object/copy', svc, {
    bucketId: 'plain',
    sourceKey: 'clear.txt',
    destinationBucket: 'secret',
    destinationKey: 'clear.txt',
  });
  assert.equal(
    (await s.ctx.db.query(`SELECT encryption FROM storage.objects WHERE bucket_id = 'secret' AND name = 'clear.txt'`))
      .rows[0].encryption,
    'local:k1',
  );
  assert.equal((await req('GET', '/storage/v1/object/secret/clear.txt')).body, 'clear text');

  // Image transformations decrypt the original.
  const png = await sharp({ create: { width: 64, height: 48, channels: 3, background: '#f00' } })
    .png()
    .toBuffer();
  await upload('secret', 'pic.png', png, svc, { 'content-type': 'image/png' });
  const img = await req('GET', '/storage/v1/render/image/authenticated/secret/pic.png?width=32', { apikey: service });
  assert.equal(img.statusCode, 200, img.body);
  assert.equal((await sharp(img.rawPayload).metadata()).width, 32);
});

test('signed URLs in bulk, and the info endpoint reports version, encryption and retention', async () => {
  const r = await req('POST', '/storage/v1/object/sign/secret', svc, {
    expiresIn: 60,
    paths: ['report.txt', 'missing.txt'],
  });
  assert.equal(r.statusCode, 200, r.body);
  const [ok, missing] = r.json();
  assert.ok(ok.signedURL);
  assert.equal(missing.error, 'Object not found');
  assert.equal((await req('GET', ok.signedURL, {})).statusCode, 200);
  const info = (await req('GET', '/storage/v1/object/info/secret/report.txt')).json();
  assert.equal(info.encrypted, true);
  assert.equal(info.version, 1);
});

test('the storage request log records who did what, and analytics summarise it', async () => {
  await s.storageLog.flush();
  const rows = (await req('GET', '/admin/v1/storage/logs?bucket=secret&operation=download')).json();
  assert.ok(rows.length >= 2, JSON.stringify(rows));
  assert.ok(
    rows.every((x: { bucket_id: string; operation: string }) => x.bucket_id === 'secret' && x.operation === 'download'),
  );
  assert.ok(rows.some((x: { bytes_out: string; status: number }) => Number(x.bytes_out) > 200_000 && x.status === 200));
  const mine = (await req('GET', `/admin/v1/storage/logs?user_id=${aliceId}`)).json();
  assert.ok(mine.length >= 1 && mine.every((x: { user_id: string }) => x.user_id === aliceId));
  const csv = await req('GET', '/admin/v1/storage/logs.csv?bucket=secret');
  assert.equal(csv.statusCode, 200);
  assert.match(csv.body, /^"at","request_id"|^at,request_id/);
  const a = (await req('GET', '/admin/v1/storage/analytics?days=1')).json();
  assert.ok(a.traffic.length >= 1);
  assert.ok(a.usage.some((u: { bucket_id: string }) => u.bucket_id === 'secret'));
  assert.ok(a.top_users.some((u: { email: string }) => u.email === 'alice.p@example.com'));
  assert.ok(a.operations.some((o: { operation: string }) => o.operation === 'upload'));
});

test('the access policy debugger explains decisions and confirms them by trying', async () => {
  await upload('homes', `${aliceId}/private.txt`, 'x', alice);
  const explain = async (body: Record<string, unknown>) =>
    (await req('POST', '/admin/v1/storage/explain', svc, body)).json();
  let r = await explain({ bucket: 'homes', name: `${aliceId}/private.txt`, operation: 'select', user_id: aliceId });
  assert.equal(r.allowed, true, JSON.stringify(r));
  assert.equal(r.confirmed_by_test, true);
  assert.ok(
    r.policies.some(
      (p: { policy: string; using?: { passes: boolean } }) =>
        p.policy === 'objects_owner_all' && p.using?.passes === true,
    ),
  );

  r = await explain({ bucket: 'homes', name: `${aliceId}/private.txt`, operation: 'delete', role: 'anon' });
  assert.equal(r.allowed, false);
  assert.equal(r.confirmed_by_test, false);
  assert.ok(r.reasons.length > 0);

  r = await explain({ bucket: 'homes', name: 'new/file.txt', operation: 'insert', user_id: aliceId });
  assert.equal(r.allowed, true);
  assert.equal(r.confirmed_by_test, true);
});

test('moving into another bucket applies its rules, its encryption and its quota (counted once)', async () => {
  await bucket('move-src');
  await bucket('move-png', { allowed_mime_types: ['image/png'] });
  await bucket('move-enc', { encrypted: true });
  await bucket('move-quota', { quota_bytes: 100 });
  const move = (src: string, dst: string, bucketTo: string) =>
    req('POST', '/storage/v1/object/move', svc, {
      bucketId: 'move-src',
      sourceKey: src,
      destinationBucket: bucketTo,
      destinationKey: dst,
    });

  // The destination's type and size rules.
  await upload('move-src', 'page.html', '<script>alert(1)</script> long body', svc, { 'content-type': 'text/html' });
  assert.equal((await move('page.html', 'page.html', 'move-png')).statusCode, 415);
  assert.equal((await req('GET', '/storage/v1/object/move-src/page.html')).statusCode, 200, 'nothing moved');

  // The destination's encryption: the moved file is stored encrypted, and reads back the same.
  await upload('move-src', 'plain.txt', 'plaintext secret');
  const m = await move('plain.txt', 'plain.txt', 'move-enc');
  assert.equal(m.statusCode, 200, m.body);
  const row = (await s.ctx.db.query(`SELECT id, encryption FROM storage.objects WHERE bucket_id = 'move-enc'`)).rows[0];
  assert.equal(row.encryption, 'local:k1');
  const stored = await readFile(path.join(`/tmp/stopalava-test-storage-${DB}`, 'move-enc', row.id));
  assert.ok(!stored.includes('plaintext secret'));
  assert.equal((await req('GET', '/storage/v1/object/move-enc/plain.txt')).body, 'plaintext secret');
  assert.equal((await req('GET', '/storage/v1/object/move-src/plain.txt')).statusCode, 404);

  // The quota counts a moved object once: 60 bytes fit in 100.
  await upload('move-src', 'sixty.bin', Buffer.alloc(60, 1));
  const q = await move('sixty.bin', 'sixty.bin', 'move-quota');
  assert.equal(q.statusCode, 200, q.body);
});
