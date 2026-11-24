import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { existsSync } from 'node:fs';
import { readFile, rm } from 'node:fs/promises';
import { createServer as httpServer, type IncomingMessage, type Server as HttpServer } from 'node:http';
import path from 'node:path';
import type { Server } from '../../src/server.js';
import { freshServer, newIp } from './helpers.js';
import { startFakeS3, type FakeS3 } from './fake-s3.js';

/**
 * Storage background work and imports (design 06): lifecycle rules, replication, CDN purges,
 * importing from URLs, an S3 bucket, and another project's Storage API (Supabase-compatible).
 */
const DB = 'stopalava_test_storage_workers';
const REPLICA = '/tmp/stopalava-test-replica-workers';
let s: Server;
let service: string;
let cdnHits: { path: string; headers: IncomingMessage['headers']; body: string }[] = [];
let cdn: HttpServer;
let files: HttpServer;
let filesUrl: string;
let fake: FakeS3;

const listen = async (srv: HttpServer) => {
  await new Promise<void>((r) => srv.listen(0, '127.0.0.1', () => r()));
  return `http://127.0.0.1:${(srv.address() as { port: number }).port}`;
};

before(async () => {
  await rm(REPLICA, { recursive: true, force: true });
  cdn = httpServer((req, res) => {
    let body = '';
    req.on('data', (d) => (body += d));
    req.on('end', () => {
      cdnHits.push({ path: req.url!, headers: req.headers, body });
      res.writeHead(200, { 'content-type': 'application/json' }).end('{"success":true}');
    });
  });
  const cdnUrl = await listen(cdn);
  files = httpServer((req, res) => {
    if (req.url === '/photos/cat.txt') res.writeHead(200, { 'content-type': 'text/plain' }).end('a cat');
    else if (req.url === '/redirect') res.writeHead(302, { location: '/photos/cat.txt' }).end();
    else res.writeHead(404).end();
  });
  filesUrl = await listen(files);
  fake = await startFakeS3('source-bucket');
  s = await freshServer(DB, {
    STORAGE_REPLICA_BACKEND: 'fs',
    STORAGE_REPLICA_DIR: REPLICA,
    STORAGE_CDN_PROVIDER: 'webhook',
    STORAGE_CDN_URL: 'https://cdn.example.com',
    STORAGE_CDN_API_URL: `${cdnUrl}/purge`,
    STORAGE_CDN_TOKEN: 'purge-secret',
    // Imports fetch from this machine in tests.
    WEBHOOK_ALLOW_PRIVATE_NETWORKS: 'true',
  });
  service = await s.ctx.jwt.serviceKey;
});

after(async () => {
  await s.close();
  cdn.close();
  files.close();
  await fake.close();
});

const req = (
  method: 'GET' | 'POST' | 'PUT' | 'DELETE',
  url: string,
  payload?: unknown,
  headers: Record<string, string> = {},
) =>
  s.app.inject({
    method,
    url,
    headers: { apikey: service, ...headers },
    payload: payload as string,
    remoteAddress: newIp(),
  });
const upload = (bucket: string, name: string, body: string) =>
  req('POST', `/storage/v1/object/${bucket}/${name}`, body, { 'content-type': 'text/plain', 'x-upsert': 'true' });
const age = (bucket: string, name: string, days: number) =>
  s.ctx.db.query(
    `UPDATE storage.objects SET updated_at = now() - make_interval(days => $3) WHERE bucket_id = $1 AND name = $2`,
    [bucket, name, days],
  );

test('lifecycle rules delete and move old files, skip locked ones, and expire old versions', async () => {
  await req('POST', '/storage/v1/bucket', { id: 'uploads', versioning: true });
  await req('POST', '/storage/v1/bucket', { id: 'cold' });
  for (const n of ['tmp/old.txt', 'tmp/new.txt', 'tmp/held.txt', 'reports/2020.txt']) await upload('uploads', n, n);
  await age('uploads', 'tmp/old.txt', 40);
  await age('uploads', 'tmp/held.txt', 40);
  await age('uploads', 'reports/2020.txt', 400);
  await req('PUT', '/storage/v1/object/retention/uploads/tmp/held.txt', { legal_hold: true });

  const del = (
    await req('POST', '/admin/v1/storage/lifecycle', {
      name: 'tmp cleanup',
      bucket_id: 'uploads',
      prefix: 'tmp/',
      action: 'delete',
      after_days: 30,
    })
  ).json();
  const mv = (
    await req('POST', '/admin/v1/storage/lifecycle', {
      name: 'archive',
      bucket_id: 'uploads',
      prefix: 'reports/',
      action: 'move',
      target_bucket: 'cold',
      after_days: 365,
    })
  ).json();
  const preview = (await req('POST', `/admin/v1/storage/lifecycle/${del.id}/preview`)).json();
  assert.deepEqual(preview.sample, ['tmp/old.txt'], 'held files are not candidates');

  const run = (await req('POST', '/admin/v1/storage/lifecycle/run')).json();
  assert.equal(run.ran, true);
  assert.equal(run.results[del.id].done, 1);
  assert.equal(run.results[mv.id].done, 1);
  assert.equal((await req('GET', '/storage/v1/object/uploads/tmp/old.txt')).statusCode, 404);
  assert.equal((await req('GET', '/storage/v1/object/uploads/tmp/new.txt')).statusCode, 200);
  assert.equal((await req('GET', '/storage/v1/object/uploads/tmp/held.txt')).statusCode, 200);
  assert.equal((await req('GET', '/storage/v1/object/cold/reports/2020.txt')).body, 'reports/2020.txt');
  const rules = (await req('GET', '/admin/v1/storage/lifecycle')).json();
  assert.ok(rules.every((r: { last_run_at: string | null }) => r.last_run_at));

  // The deleted file was kept as a version (versioned bucket); expire it.
  await s.ctx.db.query(`UPDATE storage.object_versions SET replaced_at = now() - interval '10 days'`);
  const exp = (
    await req('POST', '/admin/v1/storage/lifecycle', {
      name: 'versions',
      bucket_id: 'uploads',
      action: 'expire_versions',
      after_days: 7,
    })
  ).json();
  const run2 = (await req('POST', '/admin/v1/storage/lifecycle/run')).json();
  assert.ok(run2.results[exp.id].done >= 1);
  assert.equal((await s.ctx.db.query(`SELECT count(*)::int AS n FROM storage.object_versions`)).rows[0].n, 0);
  // Rules are validated.
  assert.equal(
    (
      await req('POST', '/admin/v1/storage/lifecycle', {
        name: 'x',
        bucket_id: 'uploads',
        action: 'move',
        after_days: 1,
      })
    ).statusCode,
    400,
  );
});

test('replication copies changes in replicated buckets to the replica, and resync fills it', async () => {
  await req('POST', '/storage/v1/bucket', { id: 'replicated', replicate: true, public: true });
  const up = (await upload('replicated', 'a.txt', 'replicate me')).json();
  await s.replication!.drain();
  const file = path.join(REPLICA, 'replicated', up.Id);
  assert.equal(await readFile(file, 'utf8'), 'replicate me');
  // Overwrite: the new file is copied and the old one removed.
  const up2 = (await upload('replicated', 'a.txt', 'second')).json();
  await s.replication!.drain();
  assert.ok(!existsSync(file));
  assert.equal(await readFile(path.join(REPLICA, 'replicated', up2.Id), 'utf8'), 'second');
  await req('DELETE', '/storage/v1/object/replicated/a.txt');
  await s.replication!.drain();
  assert.ok(!existsSync(path.join(REPLICA, 'replicated', up2.Id)));
  // Other buckets are not replicated, until a bucket is switched on and resynced.
  const other = (await upload('cold', 'later.txt', 'later')).json();
  await s.replication!.drain();
  assert.ok(!existsSync(path.join(REPLICA, 'cold', other.Id)));
  await req('PUT', '/storage/v1/bucket/cold', { replicate: true });
  const r = (await req('POST', '/admin/v1/storage/replication/resync')).json();
  assert.ok(r.queued >= 2);
  await s.replication!.drain();
  assert.equal(await readFile(path.join(REPLICA, 'cold', other.Id), 'utf8'), 'later');
  const st = (await req('GET', '/admin/v1/storage/settings')).json();
  assert.equal(st.replication.pending, 0);
});

test('CDN purges: changes to public files are sent to the CDN, signed', async () => {
  cdnHits = [];
  await upload('replicated', 'logo.png', 'v1');
  await upload('replicated', 'logo.png', 'v2');
  await s.cdn.drain();
  assert.ok(cdnHits.length >= 1);
  const body = JSON.parse(cdnHits.at(-1)!.body);
  assert.ok(body.urls.includes('https://cdn.example.com/storage/v1/object/public/replicated/logo.png'));
  assert.ok(body.prefixes.includes('https://cdn.example.com/storage/v1/render/image/public/replicated/logo.png'));
  assert.ok(body.tags.some((t: string) => t.startsWith('object-')));
  const h = cdnHits.at(-1)!.headers;
  const want = createHmac('sha256', 'purge-secret')
    .update(`${h['x-stopalava-timestamp']}.${cdnHits.at(-1)!.body}`)
    .digest('hex');
  assert.equal(h['x-stopalava-signature'], `v1=${want}`);
  // Private buckets are never purged (never cached publicly).
  cdnHits = [];
  await upload('uploads', 'private.txt', 'x');
  await s.cdn.drain();
  assert.equal(cdnHits.length, 0);
  // Manual purge of a bucket.
  assert.equal((await req('POST', '/admin/v1/storage/cdn/purge', { bucket: 'replicated' })).statusCode, 200);
  await s.cdn.drain();
  assert.ok(
    JSON.parse(cdnHits.at(-1)!.body).prefixes.includes('https://cdn.example.com/storage/v1/object/public/replicated/'),
  );
});

const waitJob = async (id: string) => {
  for (let i = 0; i < 100; i++) {
    const j = (await req('GET', `/admin/v1/storage/imports/${id}`)).json();
    if (j.status !== 'running') return j;
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error('import did not finish');
};

test('imports from URLs (with redirects) and from an S3 bucket; credentials are never stored', async () => {
  await req('POST', '/storage/v1/bucket', { id: 'imported' });
  let r = await req('POST', '/admin/v1/storage/imports', {
    type: 'url',
    bucket: 'imported',
    files: [
      { url: `${filesUrl}/photos/cat.txt`, name: 'cat.txt' },
      { url: `${filesUrl}/redirect`, name: 'via-redirect.txt' },
      { url: `${filesUrl}/missing`, name: 'missing.txt' },
    ],
  });
  assert.equal(r.statusCode, 202, r.body);
  let job = await waitJob(r.json().id);
  assert.equal(job.progress.files, 2);
  assert.equal(job.progress.failed, 1);
  assert.equal((await req('GET', '/storage/v1/object/imported/cat.txt')).body, 'a cat');
  assert.equal((await req('GET', '/storage/v1/object/imported/via-redirect.txt')).body, 'a cat');

  fake.objects.set('photos/one.jpg', { body: Buffer.from('jpg-1'), type: 'image/jpeg' });
  fake.objects.set('photos/two.png', { body: Buffer.from('png-2'), type: 'image/png' });
  fake.objects.set('other/x.txt', { body: Buffer.from('x'), type: 'text/plain' });
  const body = {
    type: 's3',
    endpoint: fake.url,
    bucket: 'source-bucket',
    prefix: 'photos/',
    access_key_id: fake.accessKeyId,
    secret_access_key: fake.secretAccessKey,
    target_bucket: 'imported',
    target_prefix: 'from-s3/',
  };
  r = await req('POST', '/admin/v1/storage/imports', body);
  job = await waitJob(r.json().id);
  assert.equal(job.status, 'completed', JSON.stringify(job));
  assert.equal(job.progress.files, 2);
  assert.ok(!JSON.stringify(job.params).includes(fake.secretAccessKey), 'the secret is not in the jobs table');
  const got = await req('GET', '/storage/v1/object/imported/from-s3/one.jpg');
  assert.equal(got.body, 'jpg-1');
  assert.equal(got.headers['content-type'], 'image/jpeg');
  // A second run copies nothing new.
  job = await waitJob((await req('POST', '/admin/v1/storage/imports', body)).json().id);
  assert.equal(job.progress.files, 0);
  assert.equal(job.progress.skipped, 2);
  // With upsert, a file changed at the source is copied again, even when its size didn't change.
  fake.objects.set('photos/one.jpg', { body: Buffer.from('jpg-9'), type: 'image/jpeg' });
  job = await waitJob((await req('POST', '/admin/v1/storage/imports', { ...body, upsert: true })).json().id);
  assert.equal(job.progress.files, 1, JSON.stringify(job.progress));
  assert.equal(job.progress.skipped, 1);
  assert.equal((await req('GET', '/storage/v1/object/imported/from-s3/one.jpg')).body, 'jpg-9');
});

test('imports refuse private addresses unless allowed', async () => {
  const { guardedFetch } = await import('../../src/storage/outbound.js');
  const strict = guardedFetch(false, false);
  await assert.rejects(strict(`${filesUrl}/photos/cat.txt`), /private|internal/);
  await assert.rejects(strict('http://169.254.169.254/latest/meta-data'), /private|internal/);
});

test('migrating a whole project’s Storage from a Supabase-compatible API', async () => {
  // The source: a second server, whose API is Supabase-compatible.
  const src = await freshServer('stopalava_test_storage_source', {
    STORAGE_DIR: '/tmp/stopalava-test-storage-source',
    STORAGE_REPLICA_BACKEND: '',
    STORAGE_CDN_PROVIDER: 'none',
  });
  try {
    const key = await src.ctx.jwt.serviceKey;
    const call = (method: 'POST' | 'PUT', url: string, payload: unknown, headers: Record<string, string> = {}) =>
      src.app.inject({ method, url, headers: { apikey: key, ...headers }, payload: payload as string });
    await call('POST', '/storage/v1/bucket', {
      id: 'avatars',
      public: true,
      allowed_mime_types: ['image/*', 'text/plain'],
    });
    await call('POST', '/storage/v1/bucket', { id: 'docs' });
    await call('POST', '/storage/v1/object/avatars/u1/me.txt', 'me', { 'content-type': 'text/plain' });
    await call('POST', '/storage/v1/object/docs/a/b/c.txt', 'deep', {
      'content-type': 'text/plain',
      'cache-control': 'max-age=60',
    });
    const srcUrl = await src.app.listen({ port: 0, host: '127.0.0.1' });

    const r = await req('POST', '/admin/v1/storage/imports', { type: 'supabase', url: srcUrl, service_key: key });
    const job = await waitJob(r.json().id);
    assert.equal(job.status, 'completed', JSON.stringify(job));
    assert.deepEqual(job.progress.buckets_created.sort(), ['avatars', 'docs']);
    assert.ok(!JSON.stringify(job.params).includes(key));
    const avatars = (await req('GET', '/storage/v1/bucket/avatars')).json();
    assert.equal(avatars.public, true);
    assert.deepEqual(avatars.allowed_mime_types, ['image/*', 'text/plain']);
    assert.equal((await req('GET', '/storage/v1/object/public/avatars/u1/me.txt')).body, 'me');
    const deep = await req('GET', '/storage/v1/object/docs/a/b/c.txt');
    assert.equal(deep.body, 'deep');
  } finally {
    await src.close();
  }
});
