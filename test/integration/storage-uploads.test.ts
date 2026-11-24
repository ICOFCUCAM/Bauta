import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import {
  AbortMultipartUploadCommand,
  CopyObjectCommand,
  CreateBucketCommand,
  DeleteObjectCommand,
  DeleteObjectsCommand,
  GetObjectCommand,
  HeadObjectCommand,
  ListBucketsCommand,
  ListObjectsV2Command,
  PutObjectCommand,
  S3Client,
} from '@aws-sdk/client-s3';
import { Upload } from '@aws-sdk/lib-storage';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import type { Server } from '../../src/server.js';
import { freshServer, newIp } from './helpers.js';

/** Resumable (TUS) uploads, and the S3-compatible API driven by the official AWS SDK (design 06). */
const DB = 'stopalava_test_storage_uploads';
let s: Server;
let base: string;
let anon: string;
let service: string;
let alice: { headers: Record<string, string>; token: string; id: string };
let bob: { headers: Record<string, string>; token: string; id: string };

before(async () => {
  s = await freshServer(DB, { MAX_UPLOAD_BYTES: String(1024 * 1024) });
  anon = await s.ctx.jwt.anonKey;
  service = await s.ctx.jwt.serviceKey;
  const user = async (email: string) => {
    const r = await s.app.inject({
      method: 'POST',
      url: '/auth/v1/signup',
      headers: { apikey: anon },
      payload: { email, password: 'uploads passphrase' },
      remoteAddress: newIp(),
    });
    const token = r.json().access_token;
    return { headers: { apikey: anon, authorization: `Bearer ${token}` }, token, id: r.json().user.id };
  };
  alice = await user('alice.u@example.com');
  bob = await user('bob.u@example.com');
  for (const id of ['big', 'shared'])
    await s.app.inject({ method: 'POST', url: '/storage/v1/bucket', headers: { apikey: service }, payload: { id } });
  base = await s.app.listen({ port: 0, host: '127.0.0.1' });
});

after(async () => {
  await s.close();
});

const b64 = (v: string) => Buffer.from(v).toString('base64');
const tusCreate = (
  headers: Record<string, string>,
  length: number,
  meta: Record<string, string>,
  extra: Record<string, string> = {},
) =>
  s.app.inject({
    method: 'POST',
    url: '/storage/v1/upload/resumable',
    headers: {
      ...headers,
      'tus-resumable': '1.0.0',
      'upload-length': String(length),
      'upload-metadata': Object.entries(meta)
        .map(([k, v]) => `${k} ${b64(v)}`)
        .join(','),
      ...extra,
    },
    remoteAddress: newIp(),
  });
const patch = (url: string, headers: Record<string, string>, offset: number, body: Buffer) =>
  s.app.inject({
    method: 'PATCH',
    url,
    headers: {
      ...headers,
      'tus-resumable': '1.0.0',
      'upload-offset': String(offset),
      'content-type': 'application/offset+octet-stream',
    },
    payload: body,
    remoteAddress: newIp(),
  });

// ------------------------------------------------------------------------------------- TUS

test('TUS: an upload larger than MAX_UPLOAD_BYTES arrives in chunks, resumes, and becomes one object', async () => {
  const data = randomBytes(2.5 * 1024 * 1024);
  const meta = { bucketName: 'big', objectName: `${alice.id}/video.bin`, contentType: 'application/octet-stream' };
  const c = await tusCreate(alice.headers, data.length, meta);
  assert.equal(c.statusCode, 201, c.body);
  const url = String(c.headers.location);
  assert.match(url, /^\/storage\/v1\/upload\/resumable\/[0-9a-f]{48}$/);
  assert.equal(c.headers['tus-resumable'], '1.0.0');

  const chunk = 1024 * 1024;
  assert.equal((await patch(url, alice.headers, 0, data.subarray(0, chunk))).statusCode, 204);
  // "The connection dropped": ask the server where it stopped.
  const head = await s.app.inject({ method: 'HEAD', url, headers: { ...alice.headers, 'tus-resumable': '1.0.0' } });
  assert.equal(head.headers['upload-offset'], String(chunk));
  assert.equal(head.headers['upload-length'], String(data.length));
  // A client that is behind gets the server's offset back.
  const stale = await patch(url, alice.headers, 0, data.subarray(0, chunk));
  assert.equal(stale.statusCode, 409);
  assert.equal(stale.headers['upload-offset'], String(chunk));
  // Nobody else can see or continue it.
  assert.equal((await patch(url, bob.headers, chunk, data.subarray(chunk))).statusCode, 404);

  assert.equal((await patch(url, alice.headers, chunk, data.subarray(chunk, 2 * chunk))).statusCode, 204);
  const last = await patch(url, alice.headers, 2 * chunk, data.subarray(2 * chunk));
  assert.equal(last.statusCode, 204, last.body);
  assert.equal(last.headers['upload-offset'], String(data.length));

  const got = await s.app.inject({ url: `/storage/v1/object/big/${alice.id}/video.bin`, headers: alice.headers });
  assert.equal(got.statusCode, 200);
  assert.ok(got.rawPayload.equals(data));
  const row = (
    await s.ctx.db.query(`SELECT owner, sha256 FROM storage.objects WHERE name = $1`, [`${alice.id}/video.bin`])
  ).rows[0];
  assert.equal(row.owner, alice.id);
  assert.equal(row.sha256, createHash('sha256').update(data).digest('hex'));
  // The parts are gone.
  assert.equal((await s.ctx.db.query(`SELECT count(*)::int AS n FROM storage.uploads`)).rows[0].n, 0);
});

test('TUS: creation-with-upload, termination, and refusals before any byte is sent', async () => {
  const small = Buffer.from('all at once');
  const c = await s.app.inject({
    method: 'POST',
    url: '/storage/v1/upload/resumable',
    headers: {
      ...alice.headers,
      'tus-resumable': '1.0.0',
      'upload-length': String(small.length),
      'upload-metadata': `bucketName ${b64('big')},objectName ${b64(`${alice.id}/small.txt`)},contentType ${b64('text/plain')}`,
      'content-type': 'application/offset+octet-stream',
    },
    payload: small,
  });
  assert.equal(c.statusCode, 201, c.body);
  assert.equal(c.headers['upload-offset'], String(small.length));
  assert.equal(
    (await s.app.inject({ url: `/storage/v1/object/big/${alice.id}/small.txt`, headers: alice.headers })).body,
    'all at once',
  );

  const t = await tusCreate(alice.headers, 100, { bucketName: 'big', objectName: `${alice.id}/abandoned.bin` });
  const del = await s.app.inject({
    method: 'DELETE',
    url: String(t.headers.location),
    headers: { ...alice.headers, 'tus-resumable': '1.0.0' },
  });
  assert.equal(del.statusCode, 204);
  assert.equal(
    (await s.app.inject({ method: 'HEAD', url: String(t.headers.location), headers: alice.headers })).statusCode,
    404,
  );

  // RLS is checked at creation: anonymous callers can't write here.
  assert.equal((await tusCreate({ apikey: anon }, 10, { bucketName: 'big', objectName: 'x.bin' })).statusCode, 403);
  // Bucket rules too.
  await s.app.inject({
    method: 'PUT',
    url: '/storage/v1/bucket/big',
    headers: { apikey: service },
    payload: { file_size_limit: 1000 },
  });
  assert.equal(
    (await tusCreate(alice.headers, 5000, { bucketName: 'big', objectName: `${alice.id}/huge.bin` })).statusCode,
    413,
  );
  await s.app.inject({
    method: 'PUT',
    url: '/storage/v1/bucket/big',
    headers: { apikey: service },
    payload: { file_size_limit: null },
  });
  // An existing name needs x-upsert.
  assert.equal(
    (await tusCreate(alice.headers, 3, { bucketName: 'big', objectName: `${alice.id}/small.txt` })).statusCode,
    409,
  );
  assert.equal(
    (
      await tusCreate(
        alice.headers,
        3,
        { bucketName: 'big', objectName: `${alice.id}/small.txt` },
        { 'x-upsert': 'true' },
      )
    ).statusCode,
    201,
  );
});

test('expired uploads are cleaned up with their parts', async () => {
  const t = await tusCreate(alice.headers, 10, { bucketName: 'big', objectName: `${alice.id}/stale.bin` });
  const url = String(t.headers.location);
  await patch(url, alice.headers, 0, Buffer.from('12345'));
  await s.ctx.db.query(`UPDATE storage.uploads SET expires_at = now() - interval '1 minute'`);
  assert.ok((await s.uploads.cleanup()) >= 1);
  assert.equal((await s.ctx.db.query(`SELECT count(*)::int AS n FROM storage.upload_parts`)).rows[0].n, 0);
});

// ------------------------------------------------------------------------------------- S3 API

const client = (creds: { accessKeyId: string; secretAccessKey: string; sessionToken?: string }) =>
  new S3Client({
    endpoint: `${base}/storage/v1/s3`,
    region: 'us-east-1',
    forcePathStyle: true,
    credentials: creds,
  });
const text = async (body: unknown) =>
  Buffer.from(await (body as { transformToByteArray(): Promise<Uint8Array> }).transformToByteArray());

let key: { access_key_id: string; secret_access_key: string };

test('S3 API: access keys, buckets, put/get/head, ranges, listing with folders and pages, copy, delete', async () => {
  const k = await s.app.inject({
    method: 'POST',
    url: '/admin/v1/storage/s3-keys',
    headers: { apikey: service },
    payload: { description: 'tests' },
  });
  assert.equal(k.statusCode, 200, k.body);
  key = k.json();
  const s3 = client({ accessKeyId: key.access_key_id, secretAccessKey: key.secret_access_key });

  await s3.send(new CreateBucketCommand({ Bucket: 'from-s3' }));
  const buckets = await s3.send(new ListBucketsCommand({}));
  assert.ok(buckets.Buckets?.some((b) => b.Name === 'from-s3'));

  const put = await s3.send(
    new PutObjectCommand({
      Bucket: 'from-s3',
      Key: 'docs/hello world.txt',
      Body: 'hello from the sdk',
      ContentType: 'text/plain',
    }),
  );
  assert.equal(put.ETag, `"${createHash('md5').update('hello from the sdk').digest('hex')}"`);
  const got = await s3.send(new GetObjectCommand({ Bucket: 'from-s3', Key: 'docs/hello world.txt' }));
  assert.equal((await text(got.Body)).toString(), 'hello from the sdk');
  assert.equal(got.ContentType, 'text/plain');
  const part = await s3.send(
    new GetObjectCommand({ Bucket: 'from-s3', Key: 'docs/hello world.txt', Range: 'bytes=6-9' }),
  );
  assert.equal((await text(part.Body)).toString(), 'from');
  const head = await s3.send(new HeadObjectCommand({ Bucket: 'from-s3', Key: 'docs/hello world.txt' }));
  assert.equal(head.ContentLength, 18);
  // The same file through the REST API.
  assert.equal(
    (await s.app.inject({ url: '/storage/v1/object/from-s3/docs/hello%20world.txt', headers: { apikey: service } }))
      .body,
    'hello from the sdk',
  );

  for (const n of ['a.txt', 'b.txt', 'c.txt', 'docs/nested/d.txt', 'zz/e.txt'])
    await s3.send(new PutObjectCommand({ Bucket: 'from-s3', Key: n, Body: n }));
  const top = await s3.send(new ListObjectsV2Command({ Bucket: 'from-s3', Delimiter: '/' }));
  assert.deepEqual(
    top.Contents?.map((c) => c.Key),
    ['a.txt', 'b.txt', 'c.txt'],
  );
  assert.deepEqual(
    top.CommonPrefixes?.map((p) => p.Prefix),
    ['docs/', 'zz/'],
  );
  // Paging.
  const keys: string[] = [];
  let token: string | undefined;
  do {
    const page = await s3.send(new ListObjectsV2Command({ Bucket: 'from-s3', MaxKeys: 2, ContinuationToken: token }));
    keys.push(...(page.Contents ?? []).map((c) => c.Key!));
    token = page.NextContinuationToken;
  } while (token);
  assert.deepEqual(keys, ['a.txt', 'b.txt', 'c.txt', 'docs/hello world.txt', 'docs/nested/d.txt', 'zz/e.txt']);

  await s3.send(new CopyObjectCommand({ Bucket: 'from-s3', Key: 'copy.txt', CopySource: 'from-s3/a.txt' }));
  assert.equal(
    (await text((await s3.send(new GetObjectCommand({ Bucket: 'from-s3', Key: 'copy.txt' }))).Body)).toString(),
    'a.txt',
  );
  await s3.send(new DeleteObjectCommand({ Bucket: 'from-s3', Key: 'copy.txt' }));
  const del = await s3.send(
    new DeleteObjectsCommand({ Bucket: 'from-s3', Delete: { Objects: [{ Key: 'a.txt' }, { Key: 'b.txt' }] } }),
  );
  assert.deepEqual(del.Deleted?.map((d) => d.Key).sort(), ['a.txt', 'b.txt']);
  await assert.rejects(
    s3.send(new GetObjectCommand({ Bucket: 'from-s3', Key: 'a.txt' })),
    (e: Error) => e.name === 'NoSuchKey',
  );
});

test('S3 API: multipart uploads (lib-storage), aborts, and presigned URLs', async () => {
  const s3 = client({ accessKeyId: key.access_key_id, secretAccessKey: key.secret_access_key });
  const data = randomBytes(11 * 1024 * 1024 + 123);
  const up = new Upload({
    client: s3,
    params: { Bucket: 'from-s3', Key: 'large.bin', Body: data },
    partSize: 5 * 1024 * 1024,
  });
  await up.done();
  const got = await text((await s3.send(new GetObjectCommand({ Bucket: 'from-s3', Key: 'large.bin' }))).Body);
  assert.ok(got.equals(data), 'the parts were assembled in order');
  assert.equal((await s.ctx.db.query(`SELECT count(*)::int AS n FROM storage.uploads`)).rows[0].n, 0);

  // An aborted upload leaves nothing.
  const { CreateMultipartUploadCommand, UploadPartCommand } = await import('@aws-sdk/client-s3');
  const m = await s3.send(new CreateMultipartUploadCommand({ Bucket: 'from-s3', Key: 'aborted.bin' }));
  await s3.send(
    new UploadPartCommand({ Bucket: 'from-s3', Key: 'aborted.bin', UploadId: m.UploadId, PartNumber: 1, Body: 'x' }),
  );
  await s3.send(new AbortMultipartUploadCommand({ Bucket: 'from-s3', Key: 'aborted.bin', UploadId: m.UploadId }));
  assert.equal((await s.ctx.db.query(`SELECT count(*)::int AS n FROM storage.upload_parts`)).rows[0].n, 0);

  // Presigned GET and PUT.
  const getUrl = await getSignedUrl(s3, new GetObjectCommand({ Bucket: 'from-s3', Key: 'c.txt' }), { expiresIn: 60 });
  assert.equal(await (await fetch(getUrl)).text(), 'c.txt');
  const putUrl = await getSignedUrl(s3, new PutObjectCommand({ Bucket: 'from-s3', Key: 'presigned.txt' }), {
    expiresIn: 60,
  });
  assert.equal((await fetch(putUrl, { method: 'PUT', body: 'via a presigned url' })).status, 200);
  assert.equal(
    (await text((await s3.send(new GetObjectCommand({ Bucket: 'from-s3', Key: 'presigned.txt' }))).Body)).toString(),
    'via a presigned url',
  );
  // A tampered URL is refused.
  const res = await fetch(getUrl.replace('c.txt', 'zz%2Fe.txt'));
  assert.equal(res.status, 403);
  assert.match(await res.text(), /SignatureDoesNotMatch/);

  // x-amz-* headers the signer didn't sign are refused: a presigned PUT can't become a CopyObject
  // of something else the key can read, nor a presigned DELETE bypass governance retention.
  const hijack = await getSignedUrl(s3, new PutObjectCommand({ Bucket: 'from-s3', Key: 'hijack.txt' }), {
    expiresIn: 60,
  });
  const copied = await fetch(hijack, { method: 'PUT', headers: { 'x-amz-copy-source': 'from-s3/c.txt' } });
  assert.equal(copied.status, 403);
  assert.match(await copied.text(), /headers present in the request which were not signed: x-amz-copy-source/);
  assert.equal(
    (await s.ctx.db.query(`SELECT count(*)::int AS n FROM storage.objects WHERE name = 'hijack.txt'`)).rows[0].n,
    0,
  );
});

test('S3 API: wrong secrets, read-only and bucket-limited keys, revocation', async () => {
  const bad = client({ accessKeyId: key.access_key_id, secretAccessKey: 'not-the-secret' });
  await assert.rejects(bad.send(new ListBucketsCommand({})), (e: Error) => e.name === 'SignatureDoesNotMatch');

  const ro = (
    await s.app.inject({
      method: 'POST',
      url: '/admin/v1/storage/s3-keys',
      headers: { apikey: service },
      payload: { read_only: true, buckets: ['from-s3'] },
    })
  ).json();
  const s3ro = client({ accessKeyId: ro.access_key_id, secretAccessKey: ro.secret_access_key });
  assert.equal(
    (await text((await s3ro.send(new GetObjectCommand({ Bucket: 'from-s3', Key: 'c.txt' }))).Body)).toString(),
    'c.txt',
  );
  await assert.rejects(
    s3ro.send(new PutObjectCommand({ Bucket: 'from-s3', Key: 'no.txt', Body: 'x' })),
    (e: Error) => e.name === 'AccessDenied',
  );
  await assert.rejects(
    s3ro.send(new ListObjectsV2Command({ Bucket: 'shared' })),
    (e: Error) => e.name === 'AccessDenied',
  );
  const listed = await s3ro.send(new ListBucketsCommand({}));
  assert.deepEqual(
    listed.Buckets?.map((b) => b.Name),
    ['from-s3'],
  );

  await s.app.inject({
    method: 'DELETE',
    url: `/admin/v1/storage/s3-keys/${ro.access_key_id}`,
    headers: { apikey: service },
  });
  await assert.rejects(s3ro.send(new ListBucketsCommand({})), (e: Error) => e.name === 'InvalidAccessKeyId');
});

test('S3 API: a multipart upload belongs to the key that started it', async () => {
  const { CreateMultipartUploadCommand, UploadPartCommand } = await import('@aws-sdk/client-s3');
  const owner = client({ accessKeyId: key.access_key_id, secretAccessKey: key.secret_access_key });
  const scoped = (
    await s.app.inject({
      method: 'POST',
      url: '/admin/v1/storage/s3-keys',
      headers: { apikey: service },
      payload: { buckets: ['shared'] },
    })
  ).json();
  const other = client({ accessKeyId: scoped.access_key_id, secretAccessKey: scoped.secret_access_key });
  const m = await owner.send(new CreateMultipartUploadCommand({ Bucket: 'from-s3', Key: 'owned.bin' }));
  // Another key, even naming a bucket it may use, can't add parts to it.
  await assert.rejects(
    other.send(
      new UploadPartCommand({ Bucket: 'shared', Key: 'owned.bin', UploadId: m.UploadId, PartNumber: 1, Body: 'x' }),
    ),
    (e: Error) => e.name === 'NoSuchUpload',
  );
  // Nor can the owner send a part under another bucket's name.
  await assert.rejects(
    owner.send(
      new UploadPartCommand({ Bucket: 'shared', Key: 'owned.bin', UploadId: m.UploadId, PartNumber: 1, Body: 'x' }),
    ),
    (e: Error) => e.name === 'InvalidRequest',
  );
  await owner.send(new AbortMultipartUploadCommand({ Bucket: 'from-s3', Key: 'owned.bin', UploadId: m.UploadId }));
});

test('S3 API: a user session signs requests as that user, under RLS', async () => {
  const mine = client({ accessKeyId: 'stopalava', secretAccessKey: anon, sessionToken: alice.token });
  await mine.send(new PutObjectCommand({ Bucket: 'shared', Key: `${alice.id}/notes.txt`, Body: 'alice was here' }));
  const row = (
    await s.ctx.db.query(`SELECT owner FROM storage.objects WHERE bucket_id = 'shared' AND name = $1`, [
      `${alice.id}/notes.txt`,
    ])
  ).rows[0];
  assert.equal(row.owner, alice.id);
  const theirs = client({ accessKeyId: 'stopalava', secretAccessKey: anon, sessionToken: bob.token });
  await assert.rejects(
    theirs.send(new GetObjectCommand({ Bucket: 'shared', Key: `${alice.id}/notes.txt` })),
    (e: Error) => e.name === 'NoSuchKey',
  );
  const list = await theirs.send(new ListObjectsV2Command({ Bucket: 'shared' }));
  assert.equal(list.KeyCount, 0, 'RLS hides other users’ files from listings');
  await assert.rejects(
    theirs.send(new CreateBucketCommand({ Bucket: 'mine' })),
    (e: Error) => e.name === 'AccessDenied',
  );
});

test('S3 requests are in the storage log as S3 operations', async () => {
  await s.storageLog.flush();
  const ops = (
    await s.ctx.db.query(`SELECT DISTINCT operation FROM storage.access_log WHERE operation LIKE 's3:%'`)
  ).rows.map((r) => r.operation);
  for (const op of ['s3:PutObject', 's3:GetObject', 's3:ListObjects', 's3:UploadPart', 's3:CompleteMultipartUpload'])
    assert.ok(ops.includes(op), `${op} in ${ops.join(', ')}`);
});
