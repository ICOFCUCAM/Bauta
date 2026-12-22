import { test } from 'node:test';
import assert from 'node:assert/strict';
import sharp from 'sharp';
import { parseTransform } from '../../src/images/service.js';
import { sniff, transform, type Job } from '../../src/images/worker.js';

const img = (w: number, h: number) => sharp({ create: { width: w, height: h, channels: 3, background: '#3a7' } });
const job = (input: Buffer, extra: Partial<Job> = {}): Job => ({
  id: 1,
  input,
  resize: 'cover',
  quality: 80,
  format: 'origin',
  maxPixels: 40_000_000,
  ...extra,
});

test('formats are identified by magic bytes; everything else is refused before decoding', async () => {
  assert.equal(sniff(await img(4, 4).png().toBuffer()), 'png');
  assert.equal(sniff(await img(4, 4).jpeg().toBuffer()), 'jpeg');
  assert.equal(sniff(await img(4, 4).webp().toBuffer()), 'webp');
  assert.equal(sniff(await img(4, 4).gif().toBuffer()), 'gif');
  assert.equal(sniff(await img(16, 16).avif().toBuffer()), 'avif');
  const svg = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><image href="file:///etc/passwd"/></svg>');
  for (const bad of [
    svg,
    Buffer.from('%PDF-1.7 ...........'),
    Buffer.from('<html><script>x</script></html>'),
    Buffer.alloc(3),
  ]) {
    assert.equal(sniff(bad), null);
    const r = await transform(job(bad));
    assert.equal(r.ok, false);
  }
});

test('resize, fit modes and format conversion', async () => {
  const src = await img(800, 400).png().toBuffer();
  const cover = await transform(job(src, { width: 200, height: 200, format: 'webp' }));
  assert.ok(cover.ok && cover.width === 200 && cover.height === 200 && cover.format === 'webp');
  const contain = await transform(job(src, { width: 200, height: 200, resize: 'contain' }));
  assert.ok(contain.ok && contain.width === 200 && contain.height === 100 && contain.format === 'png');
  const noUpscale = await transform(job(src, { width: 2000 }));
  assert.ok(noUpscale.ok && noUpscale.width === 800);
  const meta = await sharp((cover as { output: Buffer }).output).metadata();
  assert.equal(meta.format, 'webp');
});

test('EXIF metadata is stripped and orientation applied first', async () => {
  // A 300x100 image tagged "rotate 90°" with identifying EXIF.
  const src = await img(300, 100)
    .jpeg()
    .withMetadata({ orientation: 6 })
    .withExif({ IFD0: { Artist: 'Jane Doe', Copyright: 'private', ImageDescription: 'home address' } })
    .toBuffer();
  assert.ok((await sharp(src).metadata()).exif);
  const r = await transform(job(src, { width: 50 }));
  assert.ok(r.ok);
  const out = await sharp((r as { output: Buffer }).output).metadata();
  assert.equal(out.exif, undefined);
  assert.equal(out.orientation, undefined);
  assert.equal(out.width, 50);
  assert.equal(out.height, 150); // rotated upright before resizing
});

test('decompression bombs are refused', async () => {
  const bomb = await img(8000, 8000).png({ compressionLevel: 9 }).toBuffer(); // small file, 64 Mpx
  assert.ok(bomb.length < 1_000_000);
  const r = await transform(job(bomb, { width: 10, maxPixels: 40_000_000 }));
  assert.deepEqual(r, { id: 1, ok: false, error: 'image is too large to transform' });
});

test('transform parameters are bounded', () => {
  assert.deepEqual(parseTransform({}), {
    width: undefined,
    height: undefined,
    resize: 'cover',
    quality: 80,
    format: 'origin',
  });
  assert.deepEqual(parseTransform({ width: '300', format: 'avif', quality: '50', resize: 'contain' }), {
    width: 300,
    height: undefined,
    resize: 'contain',
    quality: 50,
    format: 'avif',
  });
  for (const bad of [
    { width: '0' },
    { width: '2501' },
    { height: '1.5' },
    { quality: '10' },
    { format: 'svg' },
    { resize: 'stretch' },
  ]) {
    assert.throws(() => parseTransform(bad), JSON.stringify(bad));
  }
});

test('media jobs are limited; a copy that fails leaves no temporary file behind', async () => {
  const { MediaTools } = await import('../../src/images/video.js');
  const { PassThrough } = await import('node:stream');
  const { mkdtemp, readdir } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const dir = await mkdtemp(`${tmpdir()}/media-`);
  const tools = new MediaTools('/nonexistent/ffmpeg', dir, () => 1e9);
  (tools as unknown as { isAvailable: () => Promise<boolean> }).isAvailable = async () => true;
  const streams: InstanceType<typeof PassThrough>[] = [];
  const hang = async () => {
    const s = new PassThrough();
    // The timer below can destroy a source before the job attaches its own error handler.
    s.on('error', () => {});
    s.write('partial bytes');
    streams.push(s);
    return s;
  };
  // Two run, sixteen wait; the next one is refused instead of starting another copy.
  const jobs = Array.from({ length: MediaTools.MAX_JOBS + MediaTools.MAX_WAITING }, () =>
    tools.probe(hang, 10).catch((e: Error) => e),
  );
  await new Promise((r) => setTimeout(r, 50));
  assert.equal(streams.length, MediaTools.MAX_JOBS, 'only two copies started');
  await assert.rejects(tools.probe(hang, 10), (e: { status?: number }) => e.status === 503);
  // Every source fails mid-copy: each job ends, and no partial copy is left on disk.
  const fail = setInterval(() => {
    for (const s of streams.splice(0)) s.destroy(new Error('source went away'));
  }, 5);
  await Promise.all(jobs);
  clearInterval(fail);
  assert.deepEqual(await readdir(dir), []);
});
