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
