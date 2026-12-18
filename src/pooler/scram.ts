// SCRAM-SHA-256 for the pooler, both ways. Clients are verified against the role's stored
// verifier (pg_authid.rolpassword), which gives the pooler the client key; with it the pooler
// logs in to PostgreSQL as that role without ever knowing the password (as PgBouncer does).
import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';

export interface Verifier {
  iterations: number;
  salt: string;
  storedKey: Buffer;
  serverKey: Buffer;
}

/** Parses `SCRAM-SHA-256$<iter>:<salt>$<StoredKey>:<ServerKey>`; null for md5 or no password. */
export function parseVerifier(s: string | null | undefined): Verifier | null {
  const m = /^SCRAM-SHA-256\$(\d+):([A-Za-z0-9+/=]+)\$([A-Za-z0-9+/=]+):([A-Za-z0-9+/=]+)$/.exec(s ?? '');
  if (!m) return null;
  return {
    iterations: Number(m[1]),
    salt: m[2],
    storedKey: Buffer.from(m[3], 'base64'),
    serverKey: Buffer.from(m[4], 'base64'),
  };
}

const hmac = (key: Buffer, data: string) => createHmac('sha256', key).update(data).digest();
const sha256 = (b: Buffer) => createHash('sha256').update(b).digest();
const xor = (a: Buffer, b: Buffer) => Buffer.from(a.map((v, i) => v ^ b[i]));

function attrs(s: string): Map<string, string> {
  const out = new Map<string, string>();
  for (const part of s.split(',')) {
    const i = part.indexOf('=');
    if (i > 0) out.set(part.slice(0, i), part.slice(i + 1));
  }
  return out;
}

export class ScramError extends Error {}

/** The pooler's side of a client login: one instance per attempt. */
export class ScramServer {
  private clientFirstBare = '';
  private serverFirst = '';
  private nonce = '';
  private gs2 = '';
  constructor(private v: Verifier) {}

  /** Handles the SASLInitialResponse data; returns the server-first-message. */
  first(data: string): string {
    // gs2-header: "n,," (no channel binding) or "y,," (client supports it, we don't offer it).
    const m = /^([ny]),(a=[^,]*)?,(.*)$/.exec(data);
    if (!m) throw new ScramError('channel binding is not supported by the pooler');
    this.gs2 = `${m[1]},${m[2] ?? ''},`;
    this.clientFirstBare = m[3];
    const a = attrs(this.clientFirstBare);
    const cnonce = a.get('r');
    if (!cnonce || !/^[\x21-\x2b\x2d-\x7e]+$/.test(cnonce)) throw new ScramError('invalid client nonce');
    this.nonce = cnonce + randomBytes(18).toString('base64');
    this.serverFirst = `r=${this.nonce},s=${this.v.salt},i=${this.v.iterations}`;
    return this.serverFirst;
  }

  /** Verifies the client-final-message; returns the server-final-message and the client key. */
  final(data: string): { serverFinal: string; clientKey: Buffer } {
    const i = data.lastIndexOf(',p=');
    if (i < 0) throw new ScramError('missing proof');
    const withoutProof = data.slice(0, i);
    const a = attrs(data);
    if (a.get('c') !== Buffer.from(this.gs2).toString('base64')) throw new ScramError('channel binding mismatch');
    if (a.get('r') !== this.nonce) throw new ScramError('nonce mismatch');
    const proof = Buffer.from(a.get('p') ?? '', 'base64');
    if (proof.length !== 32) throw new ScramError('invalid proof');
    const authMessage = `${this.clientFirstBare},${this.serverFirst},${withoutProof}`;
    const clientKey = xor(proof, hmac(this.v.storedKey, authMessage));
    const stored = sha256(clientKey);
    if (!timingSafeEqual(stored, this.v.storedKey)) throw new ScramError('password authentication failed');
    const serverFinal = `v=${hmac(this.v.serverKey, authMessage).toString('base64')}`;
    return { serverFinal, clientKey };
  }
}

/** The pooler's side of a login to PostgreSQL with a client key (no password). */
export class ScramClient {
  private nonce = randomBytes(18).toString('base64');
  private clientFirstBare = `n=,r=${this.nonce}`;
  private authMessage = '';
  constructor(
    private clientKey: Buffer,
    private v: Verifier,
  ) {}

  first() {
    return `n,,${this.clientFirstBare}`;
  }

  /** Answers the server-first-message. */
  final(serverFirst: string): string {
    const a = attrs(serverFirst);
    const r = a.get('r') ?? '';
    if (!r.startsWith(this.nonce)) throw new ScramError('server nonce mismatch');
    if (a.get('s') !== this.v.salt || Number(a.get('i')) !== this.v.iterations)
      throw new ScramError("the role's password changed: connect again");
    const withoutProof = `c=biws,r=${r}`;
    this.authMessage = `${this.clientFirstBare},${serverFirst},${withoutProof}`;
    const proof = xor(this.clientKey, hmac(sha256(this.clientKey), this.authMessage));
    return `${withoutProof},p=${proof.toString('base64')}`;
  }

  /** Checks the server-final-message (the server knows the verifier too). */
  verify(serverFinal: string) {
    const v = attrs(serverFinal).get('v');
    const expected = hmac(this.v.serverKey, this.authMessage).toString('base64');
    if (v !== expected) throw new ScramError('the database server could not be verified');
  }
}
