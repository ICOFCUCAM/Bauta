import { timingSafeEqual } from 'node:crypto';

/**
 * bcrypt verification, for password hashes imported from Supabase (GoTrue stores `$2a$` hashes).
 * BautaBase never creates bcrypt hashes: a user's password is rehashed with scrypt the first time they
 * sign in. Written here rather than taken from a package, and checked against PostgreSQL's
 * pgcrypto and the OpenBSD test vectors (test/unit/bcrypt.test.ts).
 */

const ALPHABET = './ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
const INDEX = new Map([...ALPHABET].map((c, i) => [c, i]));

/** `$2a$10$` + 22 salt characters + 31 hash characters. */
const BCRYPT = /^\$2[aby]\$(\d{2})\$([./A-Za-z0-9]{22})([./A-Za-z0-9]{31})$/;
/** Costs Supabase and other systems use; outside this range a stored hash is refused, not run. */
const MIN_COST = 4;
const MAX_COST = 16;

export function isBcryptHash(stored: string): boolean {
  const m = BCRYPT.exec(stored);
  return Boolean(m && Number(m[1]) >= MIN_COST && Number(m[1]) <= MAX_COST);
}

function decode(s: string, bytes: number): Uint8Array {
  const out = new Uint8Array(bytes);
  let bits = 0,
    acc = 0,
    n = 0;
  for (const c of s) {
    acc = (acc << 6) | INDEX.get(c)!;
    bits += 6;
    if (bits >= 8) {
      bits -= 8;
      if (n < bytes) out[n++] = (acc >> bits) & 0xff;
    }
  }
  return out;
}

function encode(b: Uint8Array): string {
  let out = '';
  for (let i = 0; i < b.length; i += 3) {
    const c1 = b[i],
      c2 = b[i + 1],
      c3 = b[i + 2];
    out += ALPHABET[c1 >> 2];
    out += ALPHABET[((c1 & 3) << 4) | ((c2 ?? 0) >> 4)];
    if (c2 === undefined) break;
    out += ALPHABET[((c2 & 15) << 2) | ((c3 ?? 0) >> 6)];
    if (c3 === undefined) break;
    out += ALPHABET[c3 & 63];
  }
  return out;
}

/**
 * Blowfish's initial P-array and S-boxes are the hexadecimal digits of π's fractional part:
 * computed once, with Machin's formula in fixed point (about 30 ms), instead of 1,042 literals.
 */
let PI_WORDS: Uint32Array | undefined;
function piWords(): Uint32Array {
  if (PI_WORDS) return PI_WORDS;
  const words = 18 + 4 * 256;
  const bits = BigInt(words * 32 + 128);
  const one = 1n << bits;
  const atanInv = (x: bigint) => {
    let sum = 0n,
      term = one / x,
      n = 1n,
      sign = 1n;
    const x2 = x * x;
    while (term !== 0n) {
      sum += (sign * term) / n;
      term /= x2;
      n += 2n;
      sign = -sign;
    }
    return sum;
  };
  const frac = 16n * atanInv(5n) - 4n * atanInv(239n) - 3n * one;
  const hex = (frac >> 128n).toString(16).padStart(words * 8, '0');
  PI_WORDS = new Uint32Array(words);
  for (let i = 0; i < words; i++) PI_WORDS[i] = parseInt(hex.slice(i * 8, i * 8 + 8), 16);
  return PI_WORDS;
}

class Blowfish {
  readonly p: Uint32Array;
  readonly s: Uint32Array;
  private readonly lr = new Uint32Array(2);
  constructor() {
    const init = piWords();
    this.p = init.slice(0, 18);
    this.s = init.slice(18);
  }
  private f(x: number): number {
    const s = this.s;
    return (((s[x >>> 24] + s[256 | ((x >>> 16) & 255)]) ^ s[512 | ((x >>> 8) & 255)]) + s[768 | (x & 255)]) >>> 0;
  }
  encipher(lr: Uint32Array, off: number): void {
    const p = this.p;
    let l = lr[off] ^ p[0],
      r = lr[off + 1];
    for (let i = 1; i <= 16; i += 2) {
      r = (r ^ this.f(l) ^ p[i]) >>> 0;
      l = (l ^ this.f(r) ^ p[i + 1]) >>> 0;
    }
    lr[off] = (r ^ p[17]) >>> 0;
    lr[off + 1] = l;
  }
  /** Blowfish's key schedule, with bcrypt's salt (none for the cost rounds). */
  expand(key: Uint8Array, salt?: Uint8Array): void {
    let kp = 0,
      sp = 0;
    const word = (b: Uint8Array, pos: () => number) => {
      let w = 0;
      for (let i = 0; i < 4; i++) w = ((w << 8) | b[pos()]) >>> 0;
      return w;
    };
    const nextKey = () => {
      const v = kp;
      kp = (kp + 1) % key.length;
      return v;
    };
    const nextSalt = () => {
      const v = sp;
      sp = (sp + 1) % salt!.length;
      return v;
    };
    for (let i = 0; i < 18; i++) this.p[i] = (this.p[i] ^ word(key, nextKey)) >>> 0;
    const lr = this.lr;
    lr[0] = 0;
    lr[1] = 0;
    const fill = (arr: Uint32Array) => {
      for (let i = 0; i < arr.length; i += 2) {
        if (salt) {
          lr[0] = (lr[0] ^ word(salt, nextSalt)) >>> 0;
          lr[1] = (lr[1] ^ word(salt, nextSalt)) >>> 0;
        }
        this.encipher(lr, 0);
        arr[i] = lr[0];
        arr[i + 1] = lr[1];
      }
    };
    fill(this.p);
    fill(this.s);
  }
}

const yieldNow = () => new Promise<void>((resolve) => setImmediate(resolve));

/** The bcrypt hash of a password with the cost and salt of `setting` ($2a$10$<22 chars>). */
export async function bcrypt(password: string, setting: string): Promise<string> {
  const m = /^\$(2[aby])\$(\d{2})\$([./A-Za-z0-9]{22})/.exec(setting);
  if (!m) throw new Error('Not a bcrypt setting');
  const cost = Number(m[2]);
  if (cost < MIN_COST || cost > MAX_COST) throw new Error('Unsupported bcrypt cost');
  const salt = decode(m[3], 16);
  // The key is the password's UTF-8 bytes and a NUL, at most 72 bytes (as in OpenBSD and Go).
  const pw = Buffer.from(password, 'utf8');
  const key = new Uint8Array(Math.min(pw.length + 1, 72));
  key.set(pw.subarray(0, key.length - (pw.length + 1 > 72 ? 0 : 1)));
  const bf = new Blowfish();
  bf.expand(key, salt);
  const rounds = 1 << cost;
  for (let i = 0; i < rounds; i++) {
    bf.expand(key);
    bf.expand(salt);
    // A cost-10 hash takes ~100 ms of CPU: yield so other requests keep being served meanwhile.
    if ((i & 31) === 31) await yieldNow();
  }
  // "OrpheanBeholderScryDoubt", enciphered 64 times.
  const text = Buffer.from('OrpheanBeholderScryDoubt', 'latin1');
  const cdata = new Uint32Array(6);
  for (let i = 0; i < 6; i++) cdata[i] = text.readUInt32BE(i * 4);
  for (let i = 0; i < 64; i++) for (let j = 0; j < 6; j += 2) bf.encipher(cdata, j);
  const out = Buffer.alloc(24);
  for (let i = 0; i < 6; i++) out.writeUInt32BE(cdata[i], i * 4);
  return `$${m[1]}$${m[2]}$${m[3]}${encode(out.subarray(0, 23))}`;
}

export async function verifyBcrypt(password: string, stored: string): Promise<boolean> {
  if (!isBcryptHash(stored)) return false;
  const got = Buffer.from(await bcrypt(password, stored));
  const want = Buffer.from(stored);
  return got.length === want.length && timingSafeEqual(got, want);
}
