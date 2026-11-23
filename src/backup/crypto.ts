import {
  createCipheriv,
  createDecipheriv,
  randomBytes,
  scrypt as scryptCb,
  type DecipherGCM,
  type ScryptOptions,
} from 'node:crypto';
import { Transform, type TransformCallback } from 'node:stream';

/**
 * Backup file encryption: AES-256-GCM with a key derived from a passphrase by
 * scrypt. File layout: MAGIC (6 bytes) | IV (12) | ciphertext | auth tag (16).
 * Any change to the file makes decryption fail when the tag is checked.
 */
export const MAGIC = Buffer.from('STPBK1');
const IV_LEN = 12;
const TAG_LEN = 16;
export const KDF = { name: 'scrypt', N: 2 ** 15, r: 8, p: 1, keyLength: 32 } as const;

export function deriveKey(passphrase: string, salt: Buffer): Promise<Buffer> {
  const opts: ScryptOptions = { N: KDF.N, r: KDF.r, p: KDF.p, maxmem: 64 * 1024 * 1024 };
  return new Promise((resolve, reject) =>
    scryptCb(passphrase, salt, KDF.keyLength, opts, (e, key) => (e ? reject(e) : resolve(key))),
  );
}

export function encryptStream(key: Buffer): Transform {
  const iv = randomBytes(IV_LEN);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  let started = false;
  return new Transform({
    transform(chunk: Buffer, _enc, done) {
      if (!started) {
        started = true;
        this.push(Buffer.concat([MAGIC, iv]));
      }
      done(null, cipher.update(chunk));
    },
    flush(done) {
      if (!started) this.push(Buffer.concat([MAGIC, iv]));
      this.push(cipher.final());
      done(null, cipher.getAuthTag());
    },
  });
}

/** Decrypts; the stream errors if the file was modified or the key is wrong. */
export function decryptStream(key: Buffer): Transform {
  let header = Buffer.alloc(0);
  let decipher: DecipherGCM | null = null;
  let tail = Buffer.alloc(0); // the last TAG_LEN bytes seen so far: the tag, once input ends
  return new Transform({
    transform(chunk: Buffer, _enc, done: TransformCallback) {
      try {
        let data = chunk;
        if (!decipher) {
          header = Buffer.concat([header, data]);
          if (header.length < MAGIC.length + IV_LEN) return done();
          if (!header.subarray(0, MAGIC.length).equals(MAGIC)) throw new Error('not a Stopalava encrypted backup file');
          decipher = createDecipheriv('aes-256-gcm', key, header.subarray(MAGIC.length, MAGIC.length + IV_LEN));
          data = header.subarray(MAGIC.length + IV_LEN);
        }
        const all = Buffer.concat([tail, data]);
        tail = all.subarray(Math.max(0, all.length - TAG_LEN));
        done(null, decipher.update(all.subarray(0, all.length - tail.length)));
      } catch (e) {
        done(e as Error);
      }
    },
    flush(done) {
      try {
        if (!decipher || tail.length !== TAG_LEN) throw new Error('encrypted backup file is truncated');
        decipher.setAuthTag(tail);
        done(null, decipher.final());
      } catch (e) {
        done(new Error(`backup file failed authentication (wrong key or modified file): ${(e as Error).message}`));
      }
    },
  });
}
