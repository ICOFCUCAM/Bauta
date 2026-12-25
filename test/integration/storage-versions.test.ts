import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import {
  DeleteObjectCommand,
  GetObjectCommand,
  HeadObjectCommand,
  ListObjectVersionsCommand,
  PutObjectCommand,
  S3Client,
} from '@aws-sdk/client-s3';
import type { Server } from '../../src/server.js';
import { freshServer, newIp } from './helpers.js';

// M6.9: locks follow object versions; S3 ListObjectVersions and versionId; a version count limit.
let s: Server;
let base: string;
let service: string;
let s3: S3Client;

before(async () => {
  s = await freshServer('bauta_test_storage_versions');
  service = await s.ctx.jwt.serviceKey;
  for (const payload of [
    { id: 'docs', versioning: true },
    { id: 'kept', versioning: true, retention_mode: 'compliance', retention_days: 1 },
    { id: 'few', versioning: true, max_versions: 2 },
  ]) {
    const r = await s.app.inject({ method: 'POST', url: '/storage/v1/bucket', headers: { apikey: service }, payload });
    assert.equal(r.statusCode, 200, r.body);
  }
  base = await s.app.listen({ port: 0, host: '127.0.0.1' });
  const k = await s.app.inject({
    method: 'POST',
    url: '/admin/v1/storage/s3-keys',
    headers: { apikey: service },
    payload: { description: 'versions' },
  });
  s3 = new S3Client({
    endpoint: `${base}/storage/v1/s3`,
    region: 'us-east-1',
    forcePathStyle: true,
    credentials: { accessKeyId: k.json().access_key_id, secretAccessKey: k.json().secret_access_key },
  });
});

after(async () => {
  s3?.destroy();
  await s.close();
});

const req = (method: 'GET' | 'PUT' | 'POST' | 'DELETE', url: string, payload?: unknown, headers = {}) =>
  s.app.inject({
    method,
    url,
    headers: { apikey: service, ...headers },
    remoteAddress: newIp(),
    ...(payload === undefined ? {} : { payload: payload as object }),
  });
const text = async (body: unknown) =>
  Buffer.from(await (body as { transformToByteArray(): Promise<Uint8Array> }).transformToByteArray()).toString();
const put = (Bucket: string, Key: string, Body: string) =>
  s3.send(new PutObjectCommand({ Bucket, Key, Body, ContentType: 'text/plain' }));

test('S3: versionId on put, get, head and list; delete one version for good', async () => {
  const v1 = (await put('docs', 'a.txt', 'one')).VersionId!;
  const v2 = (await put('docs', 'a.txt', 'two')).VersionId!;
  const v3 = (await put('docs', 'a.txt', 'three')).VersionId!;
  await put('docs', 'b.txt', 'bee');
  assert.ok(v1 && v2 && v3 && new Set([v1, v2, v3]).size === 3);

  assert.equal(await text((await s3.send(new GetObjectCommand({ Bucket: 'docs', Key: 'a.txt' }))).Body), 'three');
  const old = await s3.send(new GetObjectCommand({ Bucket: 'docs', Key: 'a.txt', VersionId: v1 }));
  assert.equal(await text(old.Body), 'one');
  assert.equal(old.VersionId, v1);
  const head = await s3.send(new HeadObjectCommand({ Bucket: 'docs', Key: 'a.txt', VersionId: v2 }));
  assert.equal(head.ContentLength, 3);
  assert.equal((await s3.send(new GetObjectCommand({ Bucket: 'docs', Key: 'a.txt' }))).VersionId, v3);

  const list = await s3.send(new ListObjectVersionsCommand({ Bucket: 'docs' }));
  assert.deepEqual(
    list.Versions!.map(
      (v) =>
        `${v.Key} ${v.VersionId === v3 ? 'v3' : v.VersionId === v2 ? 'v2' : v.VersionId === v1 ? 'v1' : 'b'} ${v.IsLatest}`,
    ),
    ['a.txt v3 true', 'a.txt v2 false', 'a.txt v1 false', 'b.txt b true'],
  );
  // Pages: two at a time, resuming inside a key.
  const p1 = await s3.send(new ListObjectVersionsCommand({ Bucket: 'docs', MaxKeys: 2 }));
  assert.equal(p1.IsTruncated, true);
  assert.deepEqual(
    p1.Versions!.map((v) => v.VersionId),
    [v3, v2],
  );
  const p2 = await s3.send(
    new ListObjectVersionsCommand({
      Bucket: 'docs',
      MaxKeys: 2,
      KeyMarker: p1.NextKeyMarker,
      VersionIdMarker: p1.NextVersionIdMarker,
    }),
  );
  assert.deepEqual(p2.Versions!.map((v) => v.VersionId)[0], v1);
  assert.equal(p2.Versions!.length, 2);
  assert.equal(p2.IsTruncated, false);
  const prefixed = await s3.send(new ListObjectVersionsCommand({ Bucket: 'docs', Prefix: 'b' }));
  assert.deepEqual(
    prefixed.Versions!.map((v) => v.Key),
    ['b.txt'],
  );

  // Deleting a previous version removes it for good; the current one stays.
  await s3.send(new DeleteObjectCommand({ Bucket: 'docs', Key: 'a.txt', VersionId: v2 }));
  await assert.rejects(
    s3.send(new GetObjectCommand({ Bucket: 'docs', Key: 'a.txt', VersionId: v2 })),
    /NoSuchVersion|does not exist/,
  );
  assert.equal(await text((await s3.send(new GetObjectCommand({ Bucket: 'docs', Key: 'a.txt' }))).Body), 'three');
  // Deleting the current version by id removes the object and leaves no copy of that version.
  await s3.send(new DeleteObjectCommand({ Bucket: 'docs', Key: 'a.txt', VersionId: v3 }));
  await assert.rejects(s3.send(new GetObjectCommand({ Bucket: 'docs', Key: 'a.txt' })), /NoSuchKey|does not exist/);
  const left = await s3.send(new ListObjectVersionsCommand({ Bucket: 'docs', Prefix: 'a' }));
  assert.deepEqual(
    left.Versions!.map((v) => v.VersionId),
    [v1],
  );
  // A malformed id is refused; an unknown one is a 204, as in S3.
  await assert.rejects(
    s3.send(new GetObjectCommand({ Bucket: 'docs', Key: 'a.txt', VersionId: 'nope' })),
    /Invalid version id/,
  );
  await s3.send(
    new DeleteObjectCommand({ Bucket: 'docs', Key: 'a.txt', VersionId: '00000000-0000-4000-8000-000000000000' }),
  );
});

test('locks follow versions: overwriting keeps the locked contents, which nobody can delete', async () => {
  const first = (await put('kept', 'contract.pdf', 'signed v1')).VersionId!;
  // Compliance retention on the current object: before M6.9 this overwrite was refused. Now the
  // locked contents become a version and keep their lock.
  const second = (await put('kept', 'contract.pdf', 'signed v2')).VersionId!;
  const versions = (await req('GET', '/storage/v1/object/versions/kept/contract.pdf')).json();
  assert.equal(versions.current.id, second);
  assert.equal(versions.versions[0].id, first);
  assert.ok(new Date(versions.versions[0].retain_until).getTime() > Date.now(), 'the lock moved with the version');

  // The locked version can't be deleted, by REST, S3 or SQL, even with the governance bypass.
  const r = await req('DELETE', `/storage/v1/object/version/${first}`, undefined, {
    'x-bypass-governance-retention': 'true',
  });
  assert.equal(r.statusCode, 423, r.body);
  await assert.rejects(
    s3.send(new DeleteObjectCommand({ Bucket: 'kept', Key: 'contract.pdf', VersionId: first })),
    /retained until/,
  );
  await assert.rejects(s.ctx.db.query(`DELETE FROM storage.object_versions WHERE id = $1`, [first]), /retained until/);
  // Compliance: the date only moves later.
  const shorter = await req('PUT', `/storage/v1/object/version/${first}/retention`, {
    retain_until: new Date().toISOString(),
  });
  assert.equal(shorter.statusCode, 423, shorter.body);
  const later = new Date(Date.now() + 3 * 86400_000).toISOString();
  const extended = await req('PUT', `/storage/v1/object/version/${first}/retention`, { retain_until: later });
  assert.equal(extended.statusCode, 200, extended.body);
  // The current version is locked too: deleting it by id is refused and changes nothing.
  await assert.rejects(
    s3.send(new DeleteObjectCommand({ Bucket: 'kept', Key: 'contract.pdf', VersionId: second })),
    /retained until/,
  );
  assert.equal(
    await text((await s3.send(new GetObjectCommand({ Bucket: 'kept', Key: 'contract.pdf' }))).Body),
    'signed v2',
  );
  // A bucket with locked versions can't be dropped either.
  await assert.rejects(s.ctx.db.query(`DELETE FROM storage.buckets WHERE id = 'kept'`), /retained until/);
});

test('legal hold on a version, governance bypass, lifecycle and the version count limit', async () => {
  const v1 = (await put('docs', 'held.txt', 'evidence')).VersionId!;
  await put('docs', 'held.txt', 'newer');
  // A legal hold on a previous version blocks deleting it until it is lifted.
  assert.equal((await req('PUT', `/storage/v1/object/version/${v1}/retention`, { legal_hold: true })).statusCode, 200);
  assert.equal((await req('DELETE', `/storage/v1/object/version/${v1}`)).statusCode, 423);
  // Lifecycle expiry skips it.
  await s.ctx.db.query(`UPDATE storage.object_versions SET replaced_at = now() - interval '40 days' WHERE id = $1`, [
    v1,
  ]);
  const rule = await req('POST', '/admin/v1/storage/lifecycle', {
    name: 'expire held',
    bucket_id: 'docs',
    prefix: 'held',
    action: 'expire_versions',
    after_days: 30,
  });
  assert.ok([200, 201].includes(rule.statusCode), rule.body);
  {
    await s.lifecycle.runAll();
    assert.equal(
      (await s.ctx.db.query(`SELECT count(*)::int AS n FROM storage.object_versions WHERE id = $1`, [v1])).rows[0].n,
      1,
    );
  }
  assert.equal((await req('PUT', `/storage/v1/object/version/${v1}/retention`, { legal_hold: false })).statusCode, 200);
  assert.equal((await req('DELETE', `/storage/v1/object/version/${v1}`)).statusCode, 204);

  // Governance retention on a version: refused, unless bypassed by the service role (audited).
  const g1 = (await put('docs', 'gov.txt', 'g1')).VersionId!;
  await put('docs', 'gov.txt', 'g2');
  await s.ctx.db.query(
    `UPDATE storage.buckets SET retention_mode = 'governance', retention_days = 1 WHERE id = 'docs'`,
  );
  await s.ctx.db.query(`UPDATE storage.object_versions SET retain_until = now() + interval '1 day' WHERE id = $1`, [
    g1,
  ]);
  assert.equal((await req('DELETE', `/storage/v1/object/version/${g1}`)).statusCode, 423);
  const bypass = await req('DELETE', `/storage/v1/object/version/${g1}`, undefined, {
    'x-bypass-governance-retention': 'true',
  });
  assert.equal(bypass.statusCode, 204, bypass.body);
  const audited = await s.ctx.db.query(
    `SELECT detail FROM bauta.audit_log WHERE action = 'object.delete_version' AND target = 'docs/gov.txt'`,
  );
  assert.equal(audited.rows[0].detail.bypassed_governance, true);
  await s.ctx.db.query(`UPDATE storage.buckets SET retention_mode = NULL, retention_days = NULL WHERE id = 'docs'`);

  // max_versions: 2 previous versions are kept per object, the oldest go on the next run.
  for (const body of ['1', '2', '3', '4', '5']) await put('few', 'f.txt', body);
  assert.equal(
    (await s.ctx.db.query(`SELECT count(*)::int AS n FROM storage.object_versions WHERE bucket_id = 'few'`)).rows[0].n,
    4,
  );
  await s.lifecycle.runAll();
  const kept = await s.ctx.db.query(
    `SELECT version FROM storage.object_versions WHERE bucket_id = 'few' ORDER BY version`,
  );
  assert.deepEqual(
    kept.rows.map((r) => r.version),
    [3, 4],
  );
  const bad = await req('PUT', '/storage/v1/bucket/few', { max_versions: 0 });
  assert.equal(bad.statusCode, 400);
});

test('previous versions need an access key or the service role', async () => {
  const anon = await s.ctx.jwt.anonKey;
  const r = await s.app.inject({
    method: 'PUT',
    url: '/storage/v1/object/version/00000000-0000-4000-8000-000000000000/retention',
    headers: { apikey: anon },
    payload: { legal_hold: true },
    remoteAddress: newIp(),
  });
  assert.ok([401, 403].includes(r.statusCode), r.body);
});
