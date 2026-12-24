import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { PART_SIZE, S3Client } from '../../src/storage/s3.js';
import { startFakeS3 } from './fake-s3.js';

// The S3 client's multipart path (used for off-site backups over PART_SIZE): a stream larger
// than one part goes up in parts, is completed in order, and comes back byte for byte; a stream
// that fails half-way aborts its upload.
async function* chunks(data: Buffer, size = 1024 * 1024, failAfter?: number) {
  for (let i = 0; i < data.length; i += size) {
    if (failAfter !== undefined && i >= failAfter) throw new Error('the source failed');
    yield data.subarray(i, i + size);
  }
}

test('a stream over one part is uploaded in parts and reads back the same', async () => {
  const s3 = await startFakeS3('multipart');
  try {
    const client = new S3Client({
      endpoint: s3.url,
      region: 'us-east-1',
      bucket: s3.bucket,
      accessKeyId: s3.accessKeyId,
      secretAccessKey: s3.secretAccessKey,
      forcePathStyle: true,
    });
    const data = randomBytes(2 * PART_SIZE + 12345);
    await client.putStream('big/file.bin', chunks(data));
    assert.deepEqual(s3.multipartCompleted, ['big/file.bin']);
    assert.equal(s3.openUploads(), 0);
    assert.ok(s3.objects.get('big/file.bin')!.body.equals(data), 'the parts were joined in order');
    assert.equal(await client.size('big/file.bin'), data.length);

    // A small stream is a single PUT.
    await client.putStream('small.bin', chunks(randomBytes(1000)));
    assert.deepEqual(s3.multipartCompleted, ['big/file.bin']);
    assert.equal(s3.objects.get('small.bin')!.body.length, 1000);

    // A source that fails after the first part: the error surfaces and the upload is aborted.
    await assert.rejects(client.putStream('broken.bin', chunks(data, 1024 * 1024, PART_SIZE + 1)), /the source failed/);
    assert.equal(s3.objects.has('broken.bin'), false);
    assert.equal(s3.openUploads(), 0, 'the started upload was aborted');
  } finally {
    await s3.close();
  }
});
