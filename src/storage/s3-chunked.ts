import { createHash, createHmac } from 'node:crypto';
import { crc32 } from 'node:zlib';
import { S3ApiError } from './s3-errors.js';

/**
 * Decoding of S3 "aws-chunked" request bodies (what AWS SDKs send for uploads), with verification:
 *  - STREAMING-AWS4-HMAC-SHA256-PAYLOAD[-TRAILER]: every chunk is signed, chained from the request
 *    signature, so a body can't be altered or truncated; the trailer is signed too.
 *  - STREAMING-UNSIGNED-PAYLOAD-TRAILER: chunks are not signed, but the trailer carries a checksum
 *    (x-amz-checksum-crc32, -crc32c, -sha1, -sha256) of the whole body, verified here.
 * Plain bodies are checked against x-amz-content-sha256 (or Content-MD5).
 */

const EMPTY = createHash('sha256').update('').digest('hex');

/** CRC-32C (Castagnoli), which node:zlib doesn't provide. */
const CRC32C_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0x82f63b78 ^ (c >>> 1) : c >>> 1;
    t[i] = c >>> 0;
  }
  return t;
})();
export function crc32c(buf: Buffer, prev = 0): number {
  let c = ~prev >>> 0;
  for (const b of buf) c = CRC32C_TABLE[(c ^ b) & 0xff] ^ (c >>> 8);
  return ~c >>> 0;
}

/** A running checksum named as in x-amz-checksum-<name>; null for algorithms not verified here. */
export function checksum(name: string) {
  const u32 = (n: number) => {
    const b = Buffer.alloc(4);
    b.writeUInt32BE(n >>> 0);
    return b.toString('base64');
  };
  switch (name) {
    case 'crc32': {
      let v = 0;
      return { update: (b: Buffer) => void (v = crc32(b, v)), digest: () => u32(v) };
    }
    case 'crc32c': {
      let v = 0;
      return { update: (b: Buffer) => void (v = crc32c(b, v)), digest: () => u32(v) };
    }
    case 'sha1':
    case 'sha256': {
      const h = createHash(name);
      return { update: (b: Buffer) => void h.update(b), digest: () => h.digest('base64') };
    }
    default:
      return null;
  }
}

export interface ChunkSigning {
  amzDate: string;
  scope: string;
  signingKey: Buffer;
  seedSignature: string;
}

/**
 * Decode an aws-chunked stream. `signing` set: verify every chunk signature (and the trailer
 * signature, if any). `trailerChecksum`: the x-amz-checksum-* algorithm announced in x-amz-trailer.
 */
export async function* decodeChunked(
  input: AsyncIterable<Buffer | Uint8Array>,
  opts: { signing?: ChunkSigning; trailerChecksum?: string },
): AsyncGenerator<Buffer> {
  const it = input[Symbol.asyncIterator]();
  let buf = Buffer.alloc(0);
  let done = false;
  const fill = async (n: number) => {
    while (buf.length < n && !done) {
      const r = await it.next();
      if (r.done) done = true;
      else buf = Buffer.concat([buf, Buffer.from(r.value)]);
    }
    return buf.length >= n;
  };
  const line = async (): Promise<string> => {
    for (;;) {
      const i = buf.indexOf('\r\n');
      if (i >= 0) {
        const l = buf.subarray(0, i).toString('latin1');
        buf = buf.subarray(i + 2);
        return l;
      }
      if (buf.length > 64 * 1024) throw new S3ApiError(400, 'IncompleteBody', 'Malformed chunk header');
      if (done || !(await fill(buf.length + 1))) throw new S3ApiError(400, 'IncompleteBody', 'The body ended early');
    }
  };
  const sum = opts.trailerChecksum ? checksum(opts.trailerChecksum) : null;
  let previous = opts.signing?.seedSignature ?? '';
  const sign = (s: ChunkSigning, kind: string, hash: string) =>
    createHmac('sha256', s.signingKey)
      .update([kind, s.amzDate, s.scope, previous, ...(kind.endsWith('PAYLOAD') ? [EMPTY] : []), hash].join('\n'))
      .digest('hex');

  for (;;) {
    const header = await line();
    const [hex, ...ext] = header.split(';');
    const size = parseInt(hex, 16);
    if (!/^[0-9a-fA-F]+$/.test(hex) || !Number.isSafeInteger(size))
      throw new S3ApiError(400, 'IncompleteBody', 'Malformed chunk size');
    if (!(await fill(size + (size > 0 ? 2 : 0)))) throw new S3ApiError(400, 'IncompleteBody', 'The body ended early');
    const data = Buffer.from(buf.subarray(0, size));
    buf = buf.subarray(size + (size > 0 ? 2 : 0));
    if (opts.signing) {
      const sig = /chunk-signature=([0-9a-f]{64})/.exec(ext.join(';'))?.[1];
      const want = sign(opts.signing, 'AWS4-HMAC-SHA256-PAYLOAD', createHash('sha256').update(data).digest('hex'));
      if (sig !== want) throw new S3ApiError(403, 'SignatureDoesNotMatch', 'A chunk signature does not match');
      previous = want;
    }
    if (size === 0) break;
    sum?.update(data);
    yield data;
  }
  // Trailing headers, until an empty line (or the end of the body).
  const trailers: string[] = [];
  while (!(done && buf.length === 0)) {
    const l = await line().catch(() => '');
    if (l === '') break;
    trailers.push(l);
  }
  const values = Object.fromEntries(
    trailers.map((t) => {
      const i = t.indexOf(':');
      return [t.slice(0, i).trim().toLowerCase(), t.slice(i + 1).trim()];
    }),
  );
  if (opts.signing && trailers.length) {
    const signed = trailers
      .filter((t) => !t.toLowerCase().startsWith('x-amz-trailer-signature'))
      .map((t) => `${t.slice(0, t.indexOf(':')).trim().toLowerCase()}:${t.slice(t.indexOf(':') + 1).trim()}\n`)
      .join('');
    const want = sign(opts.signing, 'AWS4-HMAC-SHA256-TRAILER', createHash('sha256').update(signed).digest('hex'));
    if (values['x-amz-trailer-signature'] !== want)
      throw new S3ApiError(403, 'SignatureDoesNotMatch', 'The trailer signature does not match');
  }
  if (opts.trailerChecksum) {
    const got = values[`x-amz-checksum-${opts.trailerChecksum}`];
    if (!got)
      throw new S3ApiError(400, 'InvalidRequest', `The x-amz-checksum-${opts.trailerChecksum} trailer is missing`);
    if (sum && sum.digest() !== got)
      throw new S3ApiError(400, 'BadDigest', `The ${opts.trailerChecksum} checksum of the body does not match`);
  }
}

/** Verify a plain body as it streams: x-amz-content-sha256 (hex) and/or Content-MD5 (base64). */
export async function* verifyPlain(
  input: AsyncIterable<Buffer | Uint8Array>,
  expect: { sha256?: string; md5?: string; checksum?: { name: string; value: string } },
): AsyncGenerator<Buffer> {
  const sha = expect.sha256 ? createHash('sha256') : null;
  const md5 = expect.md5 ? createHash('md5') : null;
  const extra = expect.checksum ? checksum(expect.checksum.name) : null;
  for await (const chunk of input) {
    const c = Buffer.from(chunk);
    sha?.update(c);
    md5?.update(c);
    extra?.update(c);
    yield c;
  }
  if (sha && sha.digest('hex') !== expect.sha256)
    throw new S3ApiError(400, 'XAmzContentSHA256Mismatch', 'The body does not match x-amz-content-sha256');
  if (md5 && md5.digest('base64') !== expect.md5)
    throw new S3ApiError(400, 'BadDigest', 'The body does not match Content-MD5');
  if (extra && extra.digest() !== expect.checksum!.value)
    throw new S3ApiError(400, 'BadDigest', `The body does not match x-amz-checksum-${expect.checksum!.name}`);
}
