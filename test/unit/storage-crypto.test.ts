import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, createHmac, randomBytes } from 'node:crypto';
import { createServer } from 'node:http';
import { decodeHeader, decryptRange, encrypt, Keyring, KmsKeys, LocalKeys, SEGMENT } from '../../src/storage/crypto.js';
import { checksum, crc32c, decodeChunked } from '../../src/storage/s3-chunked.js';
import { parseRange } from '../../src/storage/routes.js';
import { operationOf } from '../../src/storage/logs.js';

const collect = async (it: AsyncIterable<Buffer | Uint8Array>) => {
  const parts: Buffer[] = [];
  for await (const c of it) parts.push(Buffer.from(c));
  return Buffer.concat(parts);
};
const keys = () => new LocalKeys(`k2:${randomBytes(32).toString('base64')},k1:${randomBytes(32).toString('base64')}`);

async function* stream(parts: Buffer[]) {
  for (const p of parts) yield p;
}

/** A reader over a stored buffer, as a backend would give it. */
const reader = (stored: Buffer) => async (start: number, end?: number) =>
  stream([stored.subarray(start, end === undefined ? undefined : end + 1)]);

test('encrypted files decrypt whole and by range, across segment boundaries', async () => {
  const k = keys();
  for (const size of [1, SEGMENT - 1, SEGMENT, SEGMENT + 1, 3 * SEGMENT + 17]) {
    const plain = randomBytes(size);
    const stored = await collect(encrypt(stream([plain]), k));
    assert.equal(decodeHeader(stored).ref, 'local:k2', 'new files use the first key');
    assert.ok((await collect((await decryptRange(reader(stored), k, size))!)).equals(plain), `whole, ${size} bytes`);
    for (const [a, b] of [
      [0, 0],
      [size - 1, size - 1],
      [Math.max(0, SEGMENT - 3), Math.min(size - 1, SEGMENT + 3)],
      [Math.floor(size / 3), Math.floor((2 * size) / 3)],
    ]) {
      const got = await collect((await decryptRange(reader(stored), k, size, { start: a, end: b }))!);
      assert.ok(got.equals(plain.subarray(a, b + 1)), `range ${a}-${b} of ${size}`);
    }
  }
});

test('tampering, truncation and the wrong key are detected', async () => {
  const k = keys();
  const plain = randomBytes(2 * SEGMENT + 5);
  const stored = await collect(encrypt(stream([plain]), k));
  const flipped = Buffer.from(stored);
  flipped[flipped.length - 40] ^= 1;
  await assert.rejects(collect((await decryptRange(reader(flipped), k, plain.length))!));
  // Dropping the last segment: the previous one was not sealed as the last.
  const h = decodeHeader(stored).length;
  const truncated = stored.subarray(0, h + 2 * (SEGMENT + 16));
  await assert.rejects(collect((await decryptRange(reader(truncated), k, 2 * SEGMENT))!));
  await assert.rejects(
    decryptRange(reader(stored), keys(), plain.length),
    /Unsupported state|unable to authenticate|Unknown storage encryption key/,
  );
});

test('key rotation: older keys still decrypt; a keyring falls back to the provider that knows the key', async () => {
  const k1 = randomBytes(32).toString('base64');
  const old = new LocalKeys(`k1:${k1}`);
  const plain = Buffer.from('written with the old key');
  const stored = await collect(encrypt(stream([plain]), old));
  const rotated = new Keyring([new LocalKeys(`k2:${randomBytes(32).toString('base64')},k1:${k1}`)]);
  assert.equal(rotated.activeRef, 'local:k2');
  assert.ok((await collect((await decryptRange(reader(stored), rotated, plain.length))!)).equals(plain));
});

test('AWS KMS data keys: GenerateDataKey and Decrypt, signed for the kms service, cached', async () => {
  const master = randomBytes(32);
  let calls = 0;
  const srv = createServer((req, res) => {
    let body = '';
    req.on('data', (d) => (body += d));
    req.on('end', () => {
      calls++;
      assert.match(String(req.headers.authorization), /\/us-west-2\/kms\/aws4_request/);
      const j = JSON.parse(body);
      // A toy KMS: the "ciphertext blob" is the data key XORed with the master key.
      const xor = (b: Buffer) => Buffer.from(b.map((x, i) => x ^ master[i]));
      res.setHeader('content-type', 'application/x-amz-json-1.1');
      if (req.headers['x-amz-target'] === 'TrentService.GenerateDataKey') {
        const key = randomBytes(32);
        res.end(
          JSON.stringify({
            Plaintext: key.toString('base64'),
            CiphertextBlob: xor(key).toString('base64'),
            KeyId: j.KeyId,
          }),
        );
      } else res.end(JSON.stringify({ Plaintext: xor(Buffer.from(j.CiphertextBlob, 'base64')).toString('base64') }));
    });
  });
  await new Promise<void>((r) => srv.listen(0, '127.0.0.1', () => r()));
  const kms = new KmsKeys({
    keyId: 'alias/storage',
    region: 'us-west-2',
    endpoint: `http://127.0.0.1:${(srv.address() as { port: number }).port}/`,
    accessKeyId: 'AKID',
    secretAccessKey: 'secret',
  });
  try {
    const plain = randomBytes(1000);
    const stored = await collect(encrypt(stream([plain]), kms));
    assert.equal(decodeHeader(stored).ref, 'kms:alias/storage');
    for (let i = 0; i < 3; i++)
      assert.ok((await collect((await decryptRange(reader(stored), kms, 1000))!)).equals(plain));
    assert.equal(calls, 2, 'one GenerateDataKey, one Decrypt (then cached)');
  } finally {
    srv.close();
  }
});

test('CRC-32C matches the standard check value', () => {
  assert.equal(crc32c(Buffer.from('123456789')), 0xe3069283);
  const c = checksum('crc32c')!;
  c.update(Buffer.from('1234'));
  c.update(Buffer.from('56789'));
  assert.equal(Buffer.from(c.digest(), 'base64').readUInt32BE(), 0xe3069283);
});

test('aws-chunked bodies: the signed example from the AWS documentation verifies', async () => {
  // https://docs.aws.amazon.com/AmazonS3/latest/API/sigv4-streaming.html: 66560 bytes of "a" in 64 KiB chunks.
  const hmac = (k: string | Buffer, d: string) => createHmac('sha256', k).update(d).digest();
  const signingKey = hmac(
    hmac(hmac(hmac('AWS4wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY', '20130524'), 'us-east-1'), 's3'),
    'aws4_request',
  );
  const signing = {
    amzDate: '20130524T000000Z',
    scope: '20130524/us-east-1/s3/aws4_request',
    signingKey,
    seedSignature: '4f232c4386841ef735655705268965c44a0e4690baa4adea153f7db9fa80a0a9',
  };
  const sigs = [
    'ad80c730a21e5b8d04586a2213dd63b9a0e99e0e2307b0ade35a65485a288648',
    '0055627c9e194cb4542bae2aa5492e3c1575bbb81b612b7d234b86a503ef5497',
    'b6c6ea8a5354eaf15b3cb7646744f4275b71ea724fed81ceb9323e279d449df9',
  ];
  const body = Buffer.concat([
    Buffer.from(`10000;chunk-signature=${sigs[0]}\r\n`),
    Buffer.alloc(65536, 'a'),
    Buffer.from(`\r\n400;chunk-signature=${sigs[1]}\r\n`),
    Buffer.alloc(1024, 'a'),
    Buffer.from(`\r\n0;chunk-signature=${sigs[2]}\r\n\r\n`),
  ]);
  // Arrives in awkward pieces.
  const pieces = [body.subarray(0, 7), body.subarray(7, 70000), body.subarray(70000)];
  const out = await collect(decodeChunked(stream(pieces), { signing }));
  assert.equal(out.length, 66560);
  assert.ok(out.every((b) => b === 0x61));
  const forged = Buffer.from(body);
  forged[200] = 0x62;
  await assert.rejects(collect(decodeChunked(stream([forged]), { signing })), /chunk signature/);
});

test('aws-chunked bodies with an unsigned payload and a checksum trailer', async () => {
  const data = Buffer.from('hello trailer world');
  const crc = checksum('crc32')!;
  crc.update(data);
  const body = Buffer.from(
    `${data.length.toString(16)}\r\n${data}\r\n0\r\nx-amz-checksum-crc32:${crc.digest()}\r\n\r\n`,
  );
  assert.ok((await collect(decodeChunked(stream([body]), { trailerChecksum: 'crc32' }))).equals(data));
  const bad = Buffer.from(body.toString().replace('hello', 'jello'));
  await assert.rejects(collect(decodeChunked(stream([bad]), { trailerChecksum: 'crc32' })), /checksum/);
  assert.equal(createHash('sha256').update('').digest('hex').length, 64);
});

test('HTTP ranges and storage log operation names', () => {
  assert.deepEqual(parseRange('bytes=0-9', 100), { start: 0, end: 9 });
  assert.deepEqual(parseRange('bytes=90-', 100), { start: 90, end: 99 });
  assert.deepEqual(parseRange('bytes=-10', 100), { start: 90, end: 99 });
  assert.deepEqual(parseRange('bytes=50-500', 100), { start: 50, end: 99 });
  assert.equal(parseRange('bytes=100-', 100), 'unsatisfiable');
  assert.equal(parseRange('bytes=0-1,5-6', 100), null, 'multiple ranges: the whole file');
  assert.equal(parseRange(undefined, 100), null);
  assert.equal(operationOf('GET', '/storage/v1/object/:bucket/*', '/storage/v1/object/b/x'), 'download');
  assert.equal(operationOf('GET', '/storage/v1/s3/*', '/storage/v1/s3/b/?list-type=2'), 's3:ListObjects');
  assert.equal(operationOf('PUT', '/storage/v1/s3/*', '/storage/v1/s3/b/k?partNumber=1&uploadId=x'), 's3:UploadPart');
  assert.equal(
    operationOf('PATCH', '/storage/v1/upload/resumable/:id', '/storage/v1/upload/resumable/x'),
    'resumable:patch',
  );
});
