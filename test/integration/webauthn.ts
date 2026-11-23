/**
 * A software passkey authenticator for tests: creates ES256 credentials and
 * signs assertions exactly like a platform authenticator would, so the server's
 * real WebAuthn verification runs end to end.
 */
import { createHash, generateKeyPairSync, randomBytes, sign, type KeyObject } from 'node:crypto';

// ------------------------------------------------------------------ minimal CBOR encoder

function head(major: number, n: number): Buffer {
  if (n < 24) return Buffer.from([(major << 5) | n]);
  if (n < 256) return Buffer.from([(major << 5) | 24, n]);
  if (n < 65536) return Buffer.from([(major << 5) | 25, n >> 8, n & 255]);
  const b = Buffer.alloc(5);
  b[0] = (major << 5) | 26;
  b.writeUInt32BE(n, 1);
  return b;
}

type Cbor = number | string | Uint8Array | Map<number | string, Cbor> | { [k: string]: Cbor };

export function cbor(v: Cbor): Buffer {
  if (typeof v === 'number') return v >= 0 ? head(0, v) : head(1, -1 - v);
  if (typeof v === 'string') {
    const b = Buffer.from(v);
    return Buffer.concat([head(3, b.length), b]);
  }
  if (v instanceof Uint8Array) return Buffer.concat([head(2, v.length), Buffer.from(v)]);
  const entries = v instanceof Map ? [...v.entries()] : Object.entries(v);
  return Buffer.concat([head(5, entries.length), ...entries.flatMap(([k, x]) => [cbor(k), cbor(x)])]);
}

// ------------------------------------------------------------------ authenticator

const b64u = (b: Uint8Array) => Buffer.from(b).toString('base64url');
const sha = (b: Uint8Array | string) => createHash('sha256').update(b).digest();

const UP = 0x01;
const UV = 0x04;
const BE = 0x08;
const BS = 0x10;
const AT = 0x40;

export interface Credential {
  id: Buffer;
  key: KeyObject;
  userHandle: string;
  rpId: string;
  counter: number;
}

export interface Options {
  origin?: string;
  rpId?: string;
  /** Leave out user verification (no biometric/PIN). */
  noUv?: boolean;
  /** Override the signature counter (e.g. to imitate a cloned key). */
  counter?: number;
  userHandle?: string;
}

/** navigator.credentials.create(), given the server's registration options. */
export function createCredential(options: any, opts: Options = {}) {
  const rpId = opts.rpId ?? options.rp.id;
  const { publicKey, privateKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const jwk = publicKey.export({ format: 'jwk' });
  const id = randomBytes(16);
  const cose = cbor(
    new Map<number, Cbor>([
      [1, 2], // kty: EC2
      [3, -7], // alg: ES256
      [-1, 1], // crv: P-256
      [-2, Buffer.from(jwk.x!, 'base64url')],
      [-3, Buffer.from(jwk.y!, 'base64url')],
    ]),
  );
  const counter = 0;
  const authData = Buffer.concat([
    sha(rpId),
    Buffer.from([UP | (opts.noUv ? 0 : UV) | AT | BE | BS]),
    u32(counter),
    Buffer.alloc(16), // aaguid
    Buffer.from([id.length >> 8, id.length & 255]),
    id,
    cose,
  ]);
  const clientData = Buffer.from(
    JSON.stringify({
      type: 'webauthn.create',
      challenge: options.challenge,
      origin: opts.origin ?? `https://${options.rp.id}`,
      crossOrigin: false,
    }),
  );
  const credential: Credential = { id, key: privateKey, userHandle: options.user.id, rpId, counter };
  const response = {
    id: b64u(id),
    rawId: b64u(id),
    type: 'public-key',
    authenticatorAttachment: 'platform',
    clientExtensionResults: {},
    response: {
      clientDataJSON: b64u(clientData),
      attestationObject: b64u(cbor({ fmt: 'none', attStmt: {}, authData })),
      transports: ['internal', 'hybrid'],
    },
  };
  return { credential, response };
}

/** navigator.credentials.get(), given the server's authentication options. */
export function getAssertion(cred: Credential, options: any, opts: Options = {}) {
  cred.counter = opts.counter ?? cred.counter + 1;
  const authData = Buffer.concat([
    sha(opts.rpId ?? cred.rpId),
    Buffer.from([UP | (opts.noUv ? 0 : UV) | BE | BS]),
    u32(cred.counter),
  ]);
  const clientData = Buffer.from(
    JSON.stringify({
      type: 'webauthn.get',
      challenge: options.challenge,
      origin: opts.origin ?? `https://${cred.rpId}`,
      crossOrigin: false,
    }),
  );
  const signature = sign('sha256', Buffer.concat([authData, sha(clientData)]), cred.key);
  return {
    id: b64u(cred.id),
    rawId: b64u(cred.id),
    type: 'public-key',
    authenticatorAttachment: 'platform',
    clientExtensionResults: {},
    response: {
      clientDataJSON: b64u(clientData),
      authenticatorData: b64u(authData),
      signature: b64u(signature),
      userHandle: opts.userHandle ?? cred.userHandle,
    },
  };
}

function u32(n: number) {
  const b = Buffer.alloc(4);
  b.writeUInt32BE(n);
  return b;
}
