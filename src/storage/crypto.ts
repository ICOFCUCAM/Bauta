import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto';
import { Readable } from 'node:stream';
import { signV4 } from './s3.js';

/**
 * Encryption of stored files by Stopalava (design 06), on top of whatever the disk or bucket does.
 *
 * Envelope encryption: each file gets a random 256-bit data key, which is wrapped by a key
 * provider (a local key from the environment, or AWS KMS) and stored in the file's header. The
 * contents are split into 64 KiB segments, each sealed with AES-256-GCM (the STREAM construction:
 * nonce = random prefix ‖ segment counter ‖ last-segment flag), so:
 *  - any byte range can be decrypted by reading only the segments it covers (video seeking);
 *  - truncation, reordering or splicing segments between files is detected.
 *
 * Layout: "STPE" ‖ version (1) ‖ header length (u16) ‖ key ref length (u8) ‖ key ref ‖
 *         wrapped key length (u16) ‖ wrapped key ‖ nonce prefix (7) ‖ segments…
 */

export const SEGMENT = 64 * 1024;
const TAG = 16;
const MAGIC = Buffer.from('STPE');

export interface KeyProvider {
  /** A reference to the active key, stored with each file, e.g. "local:k2" or "kms:alias/storage". */
  readonly activeRef: string;
  /** A new data key: the plaintext and its wrapped form. */
  generate(): Promise<{ key: Buffer; wrapped: Buffer; ref: string }>;
  unwrap(ref: string, wrapped: Buffer): Promise<Buffer>;
  /** Can this provider unwrap keys made with `ref`? */
  knows(ref: string): boolean;
}

/** Keys from STORAGE_ENCRYPTION_KEYS ("id:base64,id:base64", the first one is used for new files). */
export class LocalKeys implements KeyProvider {
  private keys = new Map<string, Buffer>();
  readonly activeRef: string;
  constructor(spec: string) {
    const entries = spec
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);
    for (const e of entries) {
      const i = e.indexOf(':');
      const id = e.slice(0, i);
      const key = Buffer.from(e.slice(i + 1), 'base64');
      if (i <= 0 || !/^[A-Za-z0-9_-]{1,32}$/.test(id) || key.length !== 32)
        throw new Error('STORAGE_ENCRYPTION_KEYS: each entry must be <id>:<32 bytes in base64>');
      this.keys.set(id, key);
    }
    if (!this.keys.size) throw new Error('STORAGE_ENCRYPTION_KEYS is empty');
    this.activeRef = `local:${entries[0].slice(0, entries[0].indexOf(':'))}`;
  }
  knows(ref: string) {
    return ref.startsWith('local:') && this.keys.has(ref.slice(6));
  }
  async generate() {
    const key = randomBytes(32);
    return { key, wrapped: this.wrapWith(this.activeRef, key), ref: this.activeRef };
  }
  private kek(ref: string) {
    const k = this.keys.get(ref.slice(6));
    if (!ref.startsWith('local:') || !k) throw new Error(`Unknown storage encryption key ${ref}`);
    return k;
  }
  private wrapWith(ref: string, key: Buffer) {
    const iv = randomBytes(12);
    const c = createCipheriv('aes-256-gcm', this.kek(ref), iv);
    c.setAAD(Buffer.from(ref));
    return Buffer.concat([iv, c.update(key), c.final(), c.getAuthTag()]);
  }
  async unwrap(ref: string, wrapped: Buffer) {
    const d = createDecipheriv('aes-256-gcm', this.kek(ref), wrapped.subarray(0, 12));
    d.setAAD(Buffer.from(ref));
    d.setAuthTag(wrapped.subarray(wrapped.length - TAG));
    return Buffer.concat([d.update(wrapped.subarray(12, wrapped.length - TAG)), d.final()]);
  }
}

export interface KmsConfig {
  keyId: string;
  region: string;
  /** Defaults to https://kms.<region>.amazonaws.com */
  endpoint?: string;
  accessKeyId: string;
  secretAccessKey: string;
}

/**
 * AWS KMS (or a compatible service): data keys come from GenerateDataKey and are unwrapped with
 * Decrypt. Unwrapped keys are cached for five minutes so reading a file doesn't call KMS each time.
 */
export class KmsKeys implements KeyProvider {
  readonly activeRef: string;
  private cache = new Map<string, { key: Buffer; until: number }>();
  constructor(private cfg: KmsConfig) {
    this.activeRef = `kms:${cfg.keyId}`;
  }
  knows(ref: string) {
    return ref.startsWith('kms:');
  }
  private async call(target: string, body: Record<string, unknown>): Promise<Record<string, string>> {
    const url = new URL(this.cfg.endpoint ?? `https://kms.${this.cfg.region}.amazonaws.com/`);
    const payload = Buffer.from(JSON.stringify(body));
    const amzDate = new Date()
      .toISOString()
      .replace(/[-:]/g, '')
      .replace(/\.\d+Z$/, 'Z');
    const payloadHash = createHash('sha256').update(payload).digest('hex');
    const headers: Record<string, string> = {
      host: url.host,
      'content-type': 'application/x-amz-json-1.1',
      'x-amz-date': amzDate,
      'x-amz-target': `TrentService.${target}`,
    };
    const { authorization } = signV4({
      method: 'POST',
      path: url.pathname || '/',
      headers,
      payloadHash,
      region: this.cfg.region,
      service: 'kms',
      accessKeyId: this.cfg.accessKeyId,
      secretAccessKey: this.cfg.secretAccessKey,
      amzDate,
    });
    const { host: _h, ...send } = headers;
    void _h;
    const res = await fetch(url, {
      method: 'POST',
      headers: { ...send, authorization },
      body: payload,
      signal: AbortSignal.timeout(15_000),
    });
    const json = (await res.json().catch(() => ({}))) as Record<string, string>;
    if (!res.ok) throw new Error(`KMS ${target} failed: ${json.__type ?? res.status} ${json.message ?? ''}`.trim());
    return json;
  }
  async generate() {
    const r = await this.call('GenerateDataKey', { KeyId: this.cfg.keyId, KeySpec: 'AES_256' });
    return {
      key: Buffer.from(r.Plaintext, 'base64'),
      wrapped: Buffer.from(r.CiphertextBlob, 'base64'),
      ref: this.activeRef,
    };
  }
  async unwrap(ref: string, wrapped: Buffer) {
    const id = createHash('sha256').update(wrapped).digest('hex');
    const hit = this.cache.get(id);
    if (hit && hit.until > Date.now()) return hit.key;
    const r = await this.call('Decrypt', { CiphertextBlob: wrapped.toString('base64'), KeyId: ref.slice(4) });
    const key = Buffer.from(r.Plaintext, 'base64');
    if (this.cache.size > 1000) this.cache.clear();
    this.cache.set(id, { key, until: Date.now() + 5 * 60_000 });
    return key;
  }
}

/** Several providers at once (e.g. moving from local keys to KMS): new files use the first. */
export class Keyring implements KeyProvider {
  constructor(private providers: KeyProvider[]) {
    if (!providers.length) throw new Error('No storage encryption key provider');
  }
  get activeRef() {
    return this.providers[0].activeRef;
  }
  knows(ref: string) {
    return this.providers.some((p) => p.knows(ref));
  }
  generate() {
    return this.providers[0].generate();
  }
  unwrap(ref: string, wrapped: Buffer) {
    const p = this.providers.find((x) => x.knows(ref));
    if (!p) throw new Error(`No key provider for ${ref}: add its key to STORAGE_ENCRYPTION_KEYS or configure KMS`);
    return p.unwrap(ref, wrapped);
  }
}

// ------------------------------------------------------------------------------- format

function nonce(prefix: Buffer, counter: number, last: boolean) {
  const n = Buffer.alloc(12);
  prefix.copy(n, 0);
  n.writeUInt32BE(counter, 7);
  n[11] = last ? 1 : 0;
  return n;
}

/** Size of the stored (encrypted) form of `plain` bytes, header excluded. */
export function sealedBodySize(plain: number) {
  const segments = Math.max(1, Math.ceil(plain / SEGMENT));
  return plain + segments * TAG;
}

export interface Header {
  ref: string;
  wrapped: Buffer;
  prefix: Buffer;
  length: number;
}

export function encodeHeader(ref: string, wrapped: Buffer, prefix: Buffer): Buffer {
  const r = Buffer.from(ref);
  if (r.length > 255) throw new Error('key reference too long');
  const len = 4 + 1 + 2 + 1 + r.length + 2 + wrapped.length + 7;
  const h = Buffer.alloc(len);
  let o = MAGIC.copy(h, 0);
  h[o++] = 1;
  h.writeUInt16BE(len, o);
  o += 2;
  h[o++] = r.length;
  o += r.copy(h, o);
  h.writeUInt16BE(wrapped.length, o);
  o += 2;
  o += wrapped.copy(h, o);
  prefix.copy(h, o);
  return h;
}

export function decodeHeader(b: Buffer): Header {
  if (b.length < 7 || !b.subarray(0, 4).equals(MAGIC) || b[4] !== 1) throw new Error('Not an encrypted file');
  const length = b.readUInt16BE(5);
  if (b.length < length) throw new Error('Truncated encryption header');
  let o = 7;
  const rl = b[o++];
  const ref = b.subarray(o, o + rl).toString();
  o += rl;
  const wl = b.readUInt16BE(o);
  o += 2;
  const wrapped = Buffer.from(b.subarray(o, o + wl));
  o += wl;
  return { ref, wrapped, prefix: Buffer.from(b.subarray(o, o + 7)), length };
}

/** Encrypt a stream. Yields the header, then the sealed segments. */
export async function* encrypt(
  input: AsyncIterable<Buffer | Uint8Array>,
  keys: KeyProvider,
): AsyncGenerator<Buffer, void, undefined> {
  const { key, wrapped, ref } = await keys.generate();
  const prefix = randomBytes(7);
  yield encodeHeader(ref, wrapped, prefix);
  let pending = Buffer.alloc(0);
  let counter = 0;
  const seal = (seg: Buffer, last: boolean) => {
    const c = createCipheriv('aes-256-gcm', key, nonce(prefix, counter++, last));
    return Buffer.concat([c.update(seg), c.final(), c.getAuthTag()]);
  };
  for await (const chunk of input) {
    pending = Buffer.concat([pending, chunk]);
    // Keep at least one byte back, so the last segment is always sealed as the last one.
    while (pending.length > SEGMENT) {
      yield seal(pending.subarray(0, SEGMENT), false);
      pending = pending.subarray(SEGMENT);
    }
  }
  yield seal(pending, true);
}

/**
 * Decrypt a whole stored file (header included) as a stream, or `range` of its plaintext
 * (inclusive). `read(start, end)` reads stored bytes (end inclusive, or to the end).
 */
export async function decryptRange(
  read: (start: number, end?: number) => Promise<AsyncIterable<Buffer | Uint8Array> | null>,
  keys: KeyProvider,
  plainSize: number,
  range?: { start: number; end: number },
): Promise<Readable | null> {
  const head = await read(0, 4095);
  if (!head) return null;
  let hb = Buffer.alloc(0);
  for await (const c of head) hb = Buffer.concat([hb, c]);
  const h = decodeHeader(hb);
  const key = await keys.unwrap(h.ref, h.wrapped);
  const segments = Math.max(1, Math.ceil(plainSize / SEGMENT));
  const start = range?.start ?? 0;
  const end = range?.end ?? plainSize - 1;
  const first = Math.floor(start / SEGMENT);
  const lastSeg = plainSize === 0 ? 0 : Math.floor(end / SEGMENT);
  const from = h.length + first * (SEGMENT + TAG);
  const to = Math.min(h.length + (lastSeg + 1) * (SEGMENT + TAG), h.length + sealedBodySize(plainSize)) - 1;
  const body = await read(from, to);
  if (!body) return null;
  return Readable.from(
    (async function* () {
      let buf = Buffer.alloc(0);
      let n = first;
      const open = (sealed: Buffer) => {
        const d = createDecipheriv('aes-256-gcm', key, nonce(h.prefix, n, n === segments - 1));
        d.setAuthTag(sealed.subarray(sealed.length - TAG));
        const plain = Buffer.concat([d.update(sealed.subarray(0, sealed.length - TAG)), d.final()]);
        const segStart = n * SEGMENT;
        n++;
        const a = Math.max(start - segStart, 0);
        const b = Math.min(end - segStart + 1, plain.length);
        return plain.subarray(a, b);
      };
      for await (const c of body) {
        buf = Buffer.concat([buf, c]);
        while (buf.length >= SEGMENT + TAG && n < lastSeg) {
          yield open(buf.subarray(0, SEGMENT + TAG));
          buf = buf.subarray(SEGMENT + TAG);
        }
      }
      while (n <= lastSeg) {
        const size = n === segments - 1 ? plainSize - n * SEGMENT + TAG : SEGMENT + TAG;
        if (buf.length < size) throw new Error('The encrypted file is truncated');
        yield open(buf.subarray(0, size));
        buf = buf.subarray(size);
      }
    })(),
  );
}
