import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { decryptStream, deriveKey, encryptStream, MAGIC } from '../../src/backup/crypto.js';

async function through(data: Buffer, t: NodeJS.ReadWriteStream, chunk = 1000): Promise<Buffer> {
  const parts: Buffer[] = [];
  const src = Readable.from(
    (function* () {
      for (let i = 0; i < data.length; i += chunk) yield data.subarray(i, i + chunk);
    })(),
  );
  await pipeline(src, t, async (s: AsyncIterable<string | Buffer>) => {
    for await (const c of s) parts.push(Buffer.from(c));
  });
  return Buffer.concat(parts);
}

test('encrypt then decrypt returns the original, in any chunking', async () => {
  const key = await deriveKey('a long backup passphrase', randomBytes(16));
  for (const size of [0, 1, 15, 16, 17, 100_000]) {
    const data = randomBytes(size);
    const enc = await through(data, encryptStream(key), 333);
    assert.ok(enc.subarray(0, MAGIC.length).equals(MAGIC));
    assert.equal(enc.length, data.length + MAGIC.length + 12 + 16);
    for (const chunk of [1, 7, 4096])
      assert.ok((await through(enc, decryptStream(key), chunk)).equals(data), `size ${size}`);
  }
});

test('a modified file, a truncated file or the wrong key is refused', async () => {
  const salt = randomBytes(16);
  const key = await deriveKey('a long backup passphrase', salt);
  const enc = await through(Buffer.from('customer records '.repeat(100)), encryptStream(key));
  const flipped = Buffer.from(enc);
  flipped[40] ^= 1;
  await assert.rejects(through(flipped, decryptStream(key)), /failed authentication/);
  await assert.rejects(through(enc.subarray(0, enc.length - 5), decryptStream(key)), /failed authentication/);
  const wrong = await deriveKey('another passphrase!!', salt);
  await assert.rejects(through(enc, decryptStream(wrong)), /failed authentication/);
  await assert.rejects(
    through(Buffer.from('plain text, not encrypted'), decryptStream(key)),
    /not a Stopalava encrypted/,
  );
});
