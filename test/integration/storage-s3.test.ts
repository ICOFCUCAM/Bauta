import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { readdir, rm } from 'node:fs/promises';
import { randomBytes } from 'node:crypto';
import sharp from 'sharp';
import { loadConfig } from '../../src/config.js';
import { createServer, type Server } from '../../src/server.js';
import { S3Backend } from '../../src/storage/backends.js';
import { freshServer, newIp } from './helpers.js';
import { startFakeS3, type FakeS3 } from './fake-s3.js';

/**
 * Storage with files in an S3-compatible bucket (design 05): the whole storage API, image
 * transformations, and backups/restores. Uses TEST_S3_ENDPOINT (a real S3 implementation, in CI)
 * when set, otherwise an in-process S3 server that checks every request's signature.
 */
const DB = 'stopalava_test_storage_s3';
const STORAGE_DIR = `/tmp/stopalava-test-storage-${DB}`;
let fake: FakeS3 | undefined;
let s: Server;
let service: string;
let s3env: Record<string, string>;
let backend: S3Backend;
const prefix = `run-${randomBytes(4).toString('hex')}/`;

before(async () => {
  await rm(STORAGE_DIR, { recursive: true, force: true });
  if (process.env.TEST_S3_ENDPOINT) {
    s3env = {
      S3_ENDPOINT: process.env.TEST_S3_ENDPOINT,
      S3_BUCKET: process.env.TEST_S3_BUCKET ?? 'stopalava-test',
      S3_ACCESS_KEY_ID: process.env.TEST_S3_ACCESS_KEY_ID ?? 'test',
      S3_SECRET_ACCESS_KEY: process.env.TEST_S3_SECRET_ACCESS_KEY ?? 'test',
    };
  } else {
    fake = await startFakeS3();
    s3env = {
      S3_ENDPOINT: fake.url,
      S3_BUCKET: fake.bucket,
      S3_ACCESS_KEY_ID: fake.accessKeyId,
      S3_SECRET_ACCESS_KEY: fake.secretAccessKey,
    };
  }
  s = await freshServer(DB, { STORAGE_BACKEND: 's3', S3_REGION: 'us-east-1', S3_PREFIX: prefix, ...s3env });
  service = await s.ctx.jwt.serviceKey;
  const cfg = loadConfig();
  backend = new S3Backend(
    {
      endpoint: cfg.storage.s3.endpoint,
      region: cfg.storage.s3.region,
      bucket: cfg.storage.s3.bucket,
      accessKeyId: cfg.storage.s3.accessKeyId,
      secretAccessKey: cfg.storage.s3.secretAccessKey,
      forcePathStyle: true,
    },
    prefix,
  );
});

after(async () => {
  await s?.close();
  for (const k of [
    'STORAGE_BACKEND',
    'S3_ENDPOINT',
    'S3_BUCKET',
    'S3_ACCESS_KEY_ID',
    'S3_SECRET_ACCESS_KEY',
    'S3_REGION',
    'S3_PREFIX',
  ])
    delete process.env[k];
  await fake?.close();
});

const api = (method: string, url: string, payload?: unknown, headers: Record<string, string> = {}) =>
  s.app.inject({
    method: method as 'GET',
    url,
    payload: payload as string,
    headers: { apikey: service, ...headers },
    remoteAddress: newIp(),
  });

const keys = async () => {
  const out: string[] = [];
  for await (const o of backend.list()) out.push(`${o.bucket}/${o.id}`);
  return out.sort();
};

test('upload, download, info, move, copy and delete with files in S3', async () => {
  assert.equal((await api('POST', '/storage/v1/bucket', { id: 'docs' })).statusCode, 200);
  assert.equal((await api('POST', '/storage/v1/bucket', { id: 'archive' })).statusCode, 200);
  const up = await api('POST', '/storage/v1/object/docs/reports/q1.txt', 'quarterly numbers', {
    'content-type': 'text/plain',
  });
  assert.equal(up.statusCode, 200, up.body);
  const id = JSON.parse(up.body).Id;
  assert.deepEqual(await keys(), [`docs/${id}`], 'stored in the bucket under its id');
  if (fake) assert.ok(fake.objects.has(`${prefix}docs/${id}`));

  const get = await api('GET', '/storage/v1/object/docs/reports/q1.txt');
  assert.equal(get.statusCode, 200);
  assert.equal(get.body, 'quarterly numbers');
  assert.equal(get.headers['content-type'], 'text/plain');

  const mv = await api('POST', '/storage/v1/object/move', {
    bucketId: 'docs',
    sourceKey: 'reports/q1.txt',
    destinationBucket: 'archive',
    destinationKey: '2026/q1.txt',
  });
  assert.equal(mv.statusCode, 200, mv.body);
  assert.deepEqual(await keys(), [`archive/${id}`]);
  const cp = await api('POST', '/storage/v1/object/copy', {
    bucketId: 'archive',
    sourceKey: '2026/q1.txt',
    destinationKey: 'copy.txt',
  });
  assert.equal(cp.statusCode, 200, cp.body);
  assert.equal((await api('GET', '/storage/v1/object/archive/copy.txt')).body, 'quarterly numbers');
  assert.equal((await keys()).length, 2);

  assert.equal((await api('DELETE', '/storage/v1/object/archive/copy.txt')).statusCode, 204);
  assert.equal((await keys()).length, 1);
  // Nothing lands on the local disk except the (regenerable) image cache.
  const local = existsSync(STORAGE_DIR) ? (await readdir(STORAGE_DIR)).filter((n) => n !== '.transforms') : [];
  assert.deepEqual(local, []);
});

test('image transformations read the original from S3', async () => {
  await api('POST', '/storage/v1/bucket', { id: 'images', public: true });
  const png = await sharp({ create: { width: 400, height: 300, channels: 3, background: '#3a7' } })
    .png()
    .toBuffer();
  assert.equal(
    (await api('POST', '/storage/v1/object/images/photo.png', png, { 'content-type': 'image/png' })).statusCode,
    200,
  );
  const r = await s.app.inject({ url: '/storage/v1/render/image/public/images/photo.png?width=100&format=webp' });
  assert.equal(r.statusCode, 200, r.body);
  const meta = await sharp(r.rawPayload).metadata();
  assert.equal(meta.width, 100);
  assert.equal(meta.format, 'webp');
});

test('backups archive the S3 objects; an in-place restore puts the bucket back exactly', async () => {
  const before = await keys();
  const b = await s.backups.create('manual');
  assert.equal(b.state, 'completed', b.error);
  assert.equal(b.manifest!.storage.files, before.length);
  assert.equal(b.verification?.status, 'passed', JSON.stringify(b.verification));
  assert.ok(b.verification!.details.some((d) => d.includes(`holds all ${before.length} files`)));

  // Damage: delete a file and add a stray one.
  const [bucket, id] = before[0].split('/');
  await backend.delete(bucket, id);
  await backend.put('images', 'stray-object', Buffer.from('stray'), 'text/plain');
  const r = await s.backups.restore(b.id, { mode: 'in_place', confirm: b.id });
  assert.ok(r.safety_backup);
  assert.deepEqual(await keys(), before, 'deleted files are back, stray ones gone');
  assert.equal((await api('GET', '/storage/v1/object/archive/2026/q1.txt')).body, 'quarterly numbers');
});

test('deleting a bucket removes its objects from S3', async () => {
  await api('DELETE', '/storage/v1/object/archive/2026/q1.txt');
  assert.equal((await api('DELETE', '/storage/v1/bucket/archive')).statusCode, 204);
  assert.ok(!(await keys()).some((k) => k.startsWith('archive/')));
});

test('the server refuses to start with wrong S3 credentials, saying why', async () => {
  const saved = process.env.S3_SECRET_ACCESS_KEY;
  process.env.S3_SECRET_ACCESS_KEY = 'wrong-secret';
  try {
    if (!fake) return; // a permissive S3 implementation may accept any credentials
    await assert.rejects(createServer(loadConfig(), { logger: false }), /Object storage \(s3:\/\/.*\) is not usable/);
  } finally {
    process.env.S3_SECRET_ACCESS_KEY = saved;
  }
});

test('copy-storage copies every file from S3 to the disk, checking checksums, and can be re-run', async () => {
  const { runServerCommand } = await import('../../src/ops/commands.js');
  const lines: string[] = [];
  const io = { out: (l: string) => lines.push(l), err: (l: string) => lines.push(`ERR ${l}`) };
  const objects = (await keys()).length;
  assert.ok(objects > 0);

  assert.equal(await runServerCommand('copy-storage', ['s3', 'fs'], io), 0, lines.join('\n'));
  assert.ok(
    lines.some((l) => l.startsWith(`${objects} copied`)),
    lines.join('\n'),
  );
  const fs = new (await import('../../src/storage/backends.js')).FsBackend(STORAGE_DIR);
  const onDisk: string[] = [];
  for await (const o of fs.list()) onDisk.push(`${o.bucket}/${o.id}`);
  assert.deepEqual(onDisk.sort(), await keys());

  lines.length = 0;
  assert.equal(await runServerCommand('copy-storage', ['s3', 'fs'], io), 0);
  assert.ok(
    lines.some((l) => l.startsWith(`0 copied`) && l.includes(`${objects} already there`)),
    lines.join('\n'),
  );

  // A file lost from the source is reported, and the command fails.
  const [bucket, id] = (await keys())[0].split('/');
  const saved = (await backend.read(bucket, id))!;
  await fs.delete(bucket, id);
  await backend.delete(bucket, id);
  lines.length = 0;
  assert.equal(await runServerCommand('copy-storage', ['s3', 'fs'], io), 1);
  assert.ok(
    lines.some((l) => l.startsWith('ERR missing from the source')),
    lines.join('\n'),
  );
  // Put it back for the next test.
  await backend.put(bucket, id, saved, 'application/octet-stream');

  assert.equal(await runServerCommand('copy-storage', ['s3', 's3'], io), 2);
});

test('diagnostics report whether the bucket is usable', async () => {
  const { diagnose } = await import('../../src/ops/diagnostics.js');
  const good = (await diagnose(loadConfig())).find((c) => c.id === 'object-storage');
  assert.equal(good?.status, 'ok', JSON.stringify(good));
  if (!fake) return;
  const bad = (
    await diagnose({
      ...loadConfig(),
      storage: { ...loadConfig().storage, s3: { ...loadConfig().storage.s3, bucket: 'nope' } },
    })
  ).find((c) => c.id === 'object-storage');
  assert.equal(bad?.status, 'fail');
  assert.match(bad!.detail!, /NoSuchBucket|does not exist/);
});
