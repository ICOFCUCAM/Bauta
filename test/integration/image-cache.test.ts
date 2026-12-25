import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, stat } from 'node:fs/promises';
import { randomBytes } from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import sharp from 'sharp';
import { ImageService } from '../../src/images/service.js';

// The rendered-variant cache has a total size limit (M6.10): over it, the least recently used
// variants are removed until it is at 90% of the limit.
const dir = await mkdtemp(path.join(os.tmpdir(), 'bauta-image-cache-'));
after(() => rm(dir, { recursive: true, force: true }));

test('the transform cache stays under its limit and keeps the variants in use', async () => {
  // Noise compresses badly, so each PNG variant is tens of kilobytes.
  const input = await sharp(randomBytes(256 * 256 * 3), { raw: { width: 256, height: 256, channels: 3 } })
    .png()
    .toBuffer();
  const limit = 400 * 1024;
  const images = new ImageService({
    storageDir: dir,
    workers: 1,
    maxPixels: 1e7,
    maxInputBytes: 1e7,
    cacheMaxBytes: limit,
  });
  try {
    const objects = Array.from({ length: 8 }, (_, i) => ({
      bucket_id: 'pics',
      id: `obj-${i}`,
      sha256: `h${i}`,
      size: input.length,
    }));
    const params = { width: 200, resize: 'cover' as const, quality: 90, format: 'png' as const };
    const first = await images.render(objects[0], async () => input, params);
    assert.equal(first.cached, false);
    assert.ok(first.body.length > 30 * 1024, `a variant is ${first.body.length} bytes`);

    const keys = new Map<string, string>();
    for (const o of objects.slice(1)) {
      keys.set(o.id, (await images.render(o, async () => input, params)).etag);
      assert.ok(await stat(path.join(images.variantDir('pics', o.id), keys.get(o.id)!)), 'written');
      // Keep using the first object's variant, so it is the most recently used.
      await new Promise((r) => setTimeout(r, 15));
      assert.equal((await images.render(objects[0], async () => null, params)).cached, true);
      await images.evict();
    }
    const usage = await images.cacheUsage();
    assert.ok(usage.bytes <= limit, `${usage.bytes} bytes cached, limit ${limit}`);
    assert.ok(usage.files < objects.length, 'some variants were evicted');
    assert.equal(usage.max_bytes, limit);

    // The one in use survived; the oldest unused one was removed.
    assert.equal((await images.render(objects[0], async () => null, params)).cached, true);
    const gone = await stat(path.join(images.variantDir('pics', 'obj-1'), keys.get('obj-1')!)).catch(() => null);
    assert.equal(gone, null);
    let loaded = false;
    const again = await images.render(objects[1], async () => ((loaded = true), input), params);
    assert.equal(again.cached, false);
    assert.ok(loaded, 'an evicted variant is rendered again from the original');
  } finally {
    images.stop();
  }
});
