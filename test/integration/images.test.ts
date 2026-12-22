import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import path from 'node:path';
import sharp from 'sharp';
import type { Server } from '../../src/server.js';
import { freshServer, newIp } from './helpers.js';
import { createClient } from '../../packages/client/src/index.js';

let s: Server;
let service: string;
let anon: string;
let alice: Record<string, string>;
let bob: Record<string, string>;

const png = (w: number, h: number, color = '#c33') =>
  sharp({ create: { width: w, height: h, channels: 3, background: color } })
    .png()
    .toBuffer();

before(async () => {
  s = await freshServer('bauta_test_images', { STORAGE_DIR: '/tmp/bauta-test-images' });
  service = await s.ctx.jwt.serviceKey;
  anon = await s.ctx.jwt.anonKey;
  const user = async (email: string) => {
    const r = await s.app.inject({
      method: 'POST',
      url: '/auth/v1/signup',
      headers: { apikey: anon },
      payload: { email, password: 'images passphrase' },
    });
    return { apikey: anon, authorization: `Bearer ${r.json().access_token}` };
  };
  alice = await user('alice.img@example.com');
  bob = await user('bob.img@example.com');
  for (const [id, pub] of [
    ['photos', true],
    ['private', false],
  ] as const) {
    await s.app.inject({
      method: 'POST',
      url: '/storage/v1/bucket',
      headers: { apikey: service },
      payload: { id, public: pub },
    });
  }
  const up = (bucket: string, name: string, body: Buffer, type: string, headers = alice) =>
    s.app.inject({
      method: 'POST',
      url: `/storage/v1/object/${bucket}/${name}`,
      headers: { ...headers, 'content-type': type },
      payload: body,
    });
  assert.equal((await up('photos', 'banner.png', await png(1200, 600), 'image/png')).statusCode, 200);
  assert.equal((await up('private', 'alice/me.png', await png(500, 500, '#36c'), 'image/png')).statusCode, 200);
  await up('photos', 'logo.svg', Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"/>'), 'image/svg+xml');
  const svgAsPng = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"/>');
  // Sentinel refuses an SVG named as a PNG; store one anyway (detect mode) to test the renderer's own check.
  assert.equal((await up('photos', 'disguised.png', svgAsPng, 'image/png')).statusCode, 422);
  s.ctx.cfg.sentinel.uploads.checks = 'detect';
  assert.equal((await up('photos', 'disguised.png', svgAsPng, 'image/png')).statusCode, 200);
  s.ctx.cfg.sentinel.uploads.checks = 'block';
});

after(async () => {
  await s.close();
  delete process.env.STORAGE_DIR;
});

const get = (url: string, headers: Record<string, string> = {}) =>
  s.app.inject({ url, remoteAddress: newIp(), headers });
const meta = (b: Buffer | string) => sharp(Buffer.isBuffer(b) ? b : Buffer.from(b, 'binary')).metadata();

test('public render: resize and convert, then serve from cache with ETags', async () => {
  const r = await get('/storage/v1/render/image/public/photos/banner.png?width=300&format=webp&quality=70');
  assert.equal(r.statusCode, 200, r.body);
  assert.equal(r.headers['content-type'], 'image/webp');
  assert.equal(r.headers['x-transform-cache'], 'miss');
  assert.match(String(r.headers['cache-control']), /public/);
  const m = await meta(r.rawPayload);
  assert.deepEqual([m.format, m.width, m.height], ['webp', 300, 150]);

  const again = await get('/storage/v1/render/image/public/photos/banner.png?width=300&format=webp&quality=70');
  assert.equal(again.headers['x-transform-cache'], 'hit');
  const notModified = await get('/storage/v1/render/image/public/photos/banner.png?width=300&format=webp&quality=70', {
    'if-none-match': String(r.headers.etag),
  });
  assert.equal(notModified.statusCode, 304);
});

test('private images go through RLS', async () => {
  const mine = await get('/storage/v1/render/image/authenticated/private/alice/me.png?width=64&height=64', alice);
  assert.equal(mine.statusCode, 200);
  assert.equal((await meta(mine.rawPayload)).width, 64);
  assert.match(String(mine.headers['cache-control']), /no-store/);
  assert.equal(
    (await get('/storage/v1/render/image/authenticated/private/alice/me.png?width=64', bob)).statusCode,
    404,
  );
  assert.equal((await get('/storage/v1/render/image/public/private/alice/me.png?width=64')).statusCode, 404);
});

test('signed render URLs fix their parameters; tampering is ignored or rejected', async () => {
  const signed = await s.app.inject({
    method: 'POST',
    url: '/storage/v1/object/sign/private/alice/me.png',
    headers: alice,
    payload: { expiresIn: 60, transform: { width: 100, format: 'jpeg' } },
  });
  const url = signed.json().signedURL as string;
  assert.match(url, /^\/storage\/v1\/render\/image\/sign\/private\/alice\/me\.png\?token=/);
  const tampered = await get(`${url}&width=2500&format=png`);
  assert.equal(tampered.statusCode, 200);
  const m = await meta(tampered.rawPayload);
  assert.deepEqual([m.format, m.width], ['jpeg', 100]); // the signature wins
  const plain = await s.app.inject({
    method: 'POST',
    url: '/storage/v1/object/sign/private/alice/me.png',
    headers: alice,
    payload: { expiresIn: 60 },
  });
  const plainToken = new URL(plain.json().signedURL, 'http://x').searchParams.get('token');
  assert.equal((await get(`/storage/v1/render/image/sign/private/alice/me.png?token=${plainToken}`)).statusCode, 403);
});

test('SVG and disguised files are never decoded; bad parameters are rejected', async () => {
  const svg = await get('/storage/v1/render/image/public/photos/logo.svg?width=100');
  assert.equal(svg.statusCode, 422);
  const disguised = await get('/storage/v1/render/image/public/photos/disguised.png?width=100');
  assert.equal(disguised.statusCode, 422);
  assert.match(disguised.json().message, /unsupported image format/);
  assert.equal((await get('/storage/v1/render/image/public/photos/banner.png?width=99999')).statusCode, 400);
  assert.equal((await get('/storage/v1/render/image/public/photos/banner.png?format=svg')).statusCode, 400);
});

test('a crashed worker is replaced and the server keeps serving', async () => {
  const before = s.images.workerPids.filter(Boolean);
  assert.ok(before.length > 0);
  for (const pid of before) process.kill(pid!, 'SIGKILL');
  await new Promise((r) => setTimeout(r, 200));
  const r = await get('/storage/v1/render/image/public/photos/banner.png?width=120');
  assert.equal(r.statusCode, 200);
  assert.equal((await get('/health')).statusCode, 200);
  const after = s.images.workerPids.filter(Boolean);
  assert.ok(
    after.some((p) => !before.includes(p)),
    'a fresh worker was started',
  );
});

test('deleting an image removes its cached variants', async () => {
  await get('/storage/v1/render/image/authenticated/private/alice/me.png?width=32', alice);
  const id = (await s.ctx.db.query(`SELECT id FROM storage.objects WHERE name = 'alice/me.png'`)).rows[0].id;
  const dir = path.join('/tmp/bauta-test-images', '.transforms', 'private', id);
  assert.ok(existsSync(dir));
  assert.equal(
    (await s.app.inject({ method: 'DELETE', url: '/storage/v1/object/private/alice/me.png', headers: alice }))
      .statusCode,
    204,
  );
  assert.ok(!existsSync(dir));
});

test('client: public URLs, authenticated downloads and signed URLs with transforms', async () => {
  await s.app.listen({ port: 0, host: '127.0.0.1' });
  const base = `http://127.0.0.1:${(s.app.server.address() as { port: number }).port}`;
  const c = createClient(base, anon);
  await c.auth.signInWithPassword({ email: 'alice.img@example.com', password: 'images passphrase' });
  await c.storage.from('private').upload('alice/pic.png', await png(400, 200), { contentType: 'image/png' });

  const pub = c.storage.from('photos').getPublicUrl('banner.png', { transform: { width: 100, format: 'webp' } });
  assert.match(pub, /\/storage\/v1\/render\/image\/public\/photos\/banner\.png\?width=100&format=webp$/);
  const m1 = await meta(Buffer.from(await (await fetch(pub)).arrayBuffer()));
  assert.deepEqual([m1.format, m1.width], ['webp', 100]);

  const dl = await c.storage
    .from('private')
    .download('alice/pic.png', { transform: { width: 40, height: 40, resize: 'contain' } });
  assert.equal(dl.error, null);
  const m2 = await meta(Buffer.from(await dl.data!.arrayBuffer()));
  assert.deepEqual([m2.width, m2.height], [40, 20]);

  const signed = await c.storage
    .from('private')
    .createSignedUrl('alice/pic.png', 60, { transform: { width: 80, format: 'avif' } });
  const m3 = await meta(Buffer.from(await (await fetch(signed.data!.signedUrl)).arrayBuffer()));
  assert.deepEqual([m3.format, m3.width], ['heif', 80]); // AVIF is reported as heif by libvips
});
