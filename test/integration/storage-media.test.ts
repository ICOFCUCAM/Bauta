import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFile, rm } from 'node:fs/promises';
import sharp from 'sharp';
import type { Server } from '../../src/server.js';
import { freshServer, newIp } from './helpers.js';
import { startFakeS3, type FakeS3 } from './fake-s3.js';

/** Image presets and format negotiation, video thumbnails, and off-site backups (design 06). */
const DB = 'bauta_test_storage_media';
let s: Server;
let service: string;
let fake: FakeS3;
const hasFfmpeg = (() => {
  try {
    execFileSync('ffmpeg', ['-version'], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
})();

before(async () => {
  fake = await startFakeS3('offsite');
  s = await freshServer(DB, {
    BACKUP_S3_ENDPOINT: fake.url,
    BACKUP_S3_BUCKET: 'offsite',
    BACKUP_S3_ACCESS_KEY_ID: fake.accessKeyId,
    BACKUP_S3_SECRET_ACCESS_KEY: fake.secretAccessKey,
    BACKUP_S3_PREFIX: 'project-a',
    BACKUP_VERIFY: 'false',
  });
  service = await s.ctx.jwt.serviceKey;
  await req('POST', '/storage/v1/bucket', { id: 'pics', public: true });
  const png = await sharp({ create: { width: 400, height: 300, channels: 3, background: '#2a6' } })
    .png()
    .toBuffer();
  await req('POST', '/storage/v1/object/pics/photo.png', png, { 'content-type': 'image/png' });
});

after(async () => {
  await s.close();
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

test('format=auto serves AVIF or WebP when the browser accepts it, and varies on Accept', async () => {
  const url = '/storage/v1/render/image/public/pics/photo.png?width=100&format=auto';
  let r = await req('GET', url, undefined, { accept: 'image/avif,image/webp,*/*' });
  assert.equal(r.headers['content-type'], 'image/avif');
  assert.equal(r.headers.vary, 'Accept');
  r = await req('GET', url, undefined, { accept: 'image/webp,*/*' });
  assert.equal(r.headers['content-type'], 'image/webp');
  r = await req('GET', url, undefined, { accept: 'image/png' });
  assert.equal(r.headers['content-type'], 'image/png');
});

test('presets name a transformation; a bucket can be limited to its presets', async () => {
  let r = await req('PUT', '/storage/v1/presets/thumb', {
    params: { width: 64, height: 64, resize: 'cover', format: 'webp' },
    description: 'Square thumbnails',
  });
  assert.equal(r.statusCode, 200, r.body);
  assert.equal((await req('PUT', '/storage/v1/presets/bad', { params: { width: 99999 } })).statusCode, 400);
  assert.equal((await req('PUT', '/storage/v1/presets/bad', { params: { rotate: 90 } })).statusCode, 400);
  r = await req('GET', '/storage/v1/render/image/public/pics/photo.png?preset=thumb');
  assert.equal(r.statusCode, 200, r.body);
  const meta = await sharp(r.rawPayload).metadata();
  assert.deepEqual([meta.width, meta.height, meta.format], [64, 64, 'webp']);
  // Explicit parameters override the preset.
  r = await req('GET', '/storage/v1/render/image/public/pics/photo.png?preset=thumb&format=png');
  assert.equal(r.headers['content-type'], 'image/png');
  assert.equal((await req('GET', '/storage/v1/render/image/public/pics/photo.png?preset=nope')).statusCode, 400);

  await req('PUT', '/storage/v1/bucket/pics', { transform_presets_only: true });
  assert.equal((await req('GET', '/storage/v1/render/image/public/pics/photo.png?width=37')).statusCode, 400);
  assert.equal((await req('GET', '/storage/v1/render/image/public/pics/photo.png?preset=thumb')).statusCode, 200);
  await req('PUT', '/storage/v1/bucket/pics', { transform_presets_only: false });
  assert.equal((await req('GET', '/storage/v1/presets')).json()[0].name, 'thumb');
});

test('video thumbnails and media metadata (ffmpeg)', { skip: !hasFfmpeg && 'ffmpeg is not installed' }, async () => {
  const file = '/tmp/bauta-test-clip.mp4';
  execFileSync('ffmpeg', [
    '-y',
    '-loglevel',
    'error',
    '-f',
    'lavfi',
    '-i',
    'testsrc=duration=3:size=320x240:rate=10',
    '-pix_fmt',
    'yuv420p',
    file,
  ]);
  const clip = await readFile(file);
  await rm(file, { force: true });
  await req('POST', '/storage/v1/object/pics/clip.mp4', clip, { 'content-type': 'video/mp4' });
  let r = await req('GET', '/storage/v1/render/image/public/pics/clip.mp4?width=160&format=jpeg&time=2');
  assert.equal(r.statusCode, 200, r.body);
  const meta = await sharp(r.rawPayload).metadata();
  assert.deepEqual([meta.width, meta.height, meta.format], [160, 120, 'jpeg']);
  // A time past the end falls back to the first frame.
  assert.equal((await req('GET', '/storage/v1/render/image/public/pics/clip.mp4?width=80&time=500')).statusCode, 200);
  r = await req('GET', '/storage/v1/object/metadata/pics/clip.mp4');
  assert.equal(r.statusCode, 200, r.body);
  const m = r.json();
  assert.ok(Math.abs(m.duration - 3) < 0.2);
  assert.deepEqual([m.video.width, m.video.height], [320, 240]);
  // Not media: refused. A file that only claims to be a video: unreadable, not a crash.
  assert.equal((await req('GET', '/storage/v1/object/metadata/pics/photo.png')).statusCode, 415);
  await req('POST', '/storage/v1/object/pics/fake.mp4', '#EXTM3U\n#EXT-X-MEDIA-SEQUENCE:0\nfile:///etc/passwd\n', {
    'content-type': 'video/mp4',
  });
  r = await req('GET', '/storage/v1/render/image/public/pics/fake.mp4?width=50');
  assert.equal(r.statusCode, 422, r.body);
});

test('off-site backups: copied after each backup, listed, fetched back after losing the local copy', async () => {
  const b = await s.backups.create('manual');
  assert.equal(b.state, 'completed', b.error);
  assert.ok(b.offsite && !b.offsite.error, JSON.stringify(b.offsite));
  assert.match(b.offsite!.location, /s3:\/\/offsite\/project-a\//);
  const keys = [...fake.objects.keys()]
    .filter((k) => k.startsWith(`project-a/${b.id}/`))
    .map((k) => k.split('/').pop())
    .sort();
  assert.ok(
    keys.includes('status.json') && keys.includes('manifest.json') && keys.includes('database.dump'),
    keys.join(','),
  );

  const listed = (await req('GET', '/admin/v1/backups/offsite')).json();
  assert.ok(listed.backups.some((x: { id: string; local: boolean }) => x.id === b.id && x.local));

  // The server's disk is lost: only the off-site copy remains.
  await rm(`/tmp/bauta-test-backups-${DB}/${b.id}`, { recursive: true, force: true });
  assert.equal((await req('GET', `/admin/v1/backups/${b.id}`)).statusCode, 404);
  const fetched = await req('POST', `/admin/v1/backups/${b.id}/fetch`);
  assert.equal(fetched.statusCode, 200, fetched.body);
  assert.equal(fetched.json().state, 'completed');
  const v = await s.backups.verify(b.id);
  assert.equal(v.status, 'passed', JSON.stringify(v));

  // Deleting a backup deletes its off-site copy too.
  await s.backups.remove(b.id);
  assert.ok(![...fake.objects.keys()].some((k) => k.startsWith(`project-a/${b.id}/`)));
});

test('off-site copies are read back and checked; a damaged copy is reported (M2.3)', async () => {
  const b = await s.backups.create('manual');
  assert.equal(b.state, 'completed', b.error);
  // The check runs in the background after the 202: wait for one newer than the last seen, or a
  // slow runner can still be shown the previous check.
  let seen: string | undefined;
  const latest = async () => {
    for (let i = 0; i < 100; i++) {
      const [v] = (await req('GET', '/admin/v1/backups/offsite/verifications')).json();
      if (v?.finished_at && v.id !== seen) {
        seen = v.id;
        return v;
      }
      await new Promise((r) => setTimeout(r, 100));
    }
    throw new Error('the check did not finish');
  };
  // The schedule has never run here, so the first tick starts one straight away.
  const verifier = (
    s.ctx.auditor as unknown as { offsiteVerifier: import('../../src/backup/offsite-verify.js').OffsiteVerifier }
  ).offsiteVerifier;
  const scheduled = await verifier.tick();
  assert.equal(scheduled?.kind, 'scheduled');
  assert.equal(scheduled?.ok, true, JSON.stringify(scheduled));
  seen = scheduled?.id;
  assert.equal(await verifier.tick(), null, 'not due again until the next @weekly time');
  const first = await req('POST', '/admin/v1/backups/offsite/verify');
  assert.equal(first.statusCode, 202, first.body);
  const ok = await latest();
  assert.equal(ok.ok, true, JSON.stringify(ok));
  assert.equal(ok.kind, 'manual');
  assert.ok(ok.checked.backups >= 1 && ok.checked.files >= 2 && ok.checked.bytes > 0, JSON.stringify(ok.checked));
  const status = (await req('GET', '/admin/v1/backups/offsite')).json();
  assert.equal(status.verify_schedule, '@weekly');
  assert.equal(status.verifications[0].id, ok.id);

  // Someone (or something) changes one byte of the off-site dump: same size, different content.
  const key = `project-a/${b.id}/database.dump`;
  const o = fake.objects.get(key)!;
  const body = Buffer.from(o.body);
  body[Math.floor(body.length / 2)] ^= 0xff;
  fake.objects.set(key, { ...o, body });
  await req('POST', '/admin/v1/backups/offsite/verify');
  const bad = await latest();
  assert.equal(bad.ok, false);
  assert.ok(
    bad.problems.some(
      (p: { what: string; detail: string }) =>
        p.what === `backup ${b.id}/database.dump` && /does not match/.test(p.detail),
    ),
    JSON.stringify(bad.problems),
  );
  // A file gone from the bucket is reported too.
  fake.objects.delete(`project-a/${b.id}/manifest.json`);
  await req('POST', '/admin/v1/backups/offsite/verify');
  const gone = await latest();
  assert.ok(gone.problems.some((p: { detail: string }) => /manifest\.json is missing/.test(p.detail)));
  // Sentinel's posture check reports it.
  const findings = await s.ctx.auditor.audit();
  const f = findings.find((x: { id: string }) => x.id === 'offsite-copies-damaged');
  assert.ok(f && f.level === 'high', JSON.stringify(findings.map((x: { id: string }) => x.id)));
  const logged = await s.ctx.db.query(`SELECT 1 FROM bauta.audit_log WHERE action = 'backup.offsite.verify'`);
  assert.ok(logged.rowCount! >= 3);
  await s.backups.remove(b.id);
});
