import {
  createHash,
  createPrivateKey,
  createPublicKey,
  generateKeyPairSync,
  sign,
  verify,
  type KeyObject,
} from 'node:crypto';
import { isIP } from 'node:net';

/**
 * Protocol bauta-opalava/1 (docs/protocols/bauta-opalava-1.md): canonical JSON
 * (opalava-json-c14n-v1), Ed25519 signatures, key fingerprints and the decision checks of §6.2,
 * in that order. Nothing here touches the database or the network, so the shared test vectors
 * run through exactly this code.
 */

export const PROTOCOL = 'bauta-opalava/1';

/**
 * The fingerprints of the test keys in bauta-opalava-1.vectors.json. A production build refuses
 * them wherever a key is accepted (enrollment, announced keys), as §9 requires.
 */
export const TEST_KEY_FINGERPRINTS = new Set([
  '3ecc84d05fccba0febf1d85a10ff5192b391cf5fbe3508f18ef924058d030c83',
  '5b7a4f5d1ab3420a9274a53a55ebbdbb9beada534dc9b85679cd995263e7bf23',
  '057e6682b1baf69ff4efd08b8ae121a0df7ad717bcc5aabfe3835b51fbe1d362',
  '86c6960691b4af62dc5e9c1bca76f8c4a2f555bc3ee6dc1185d29f997db786ed',
]);

const FORBIDDEN_KEYS = new Set(['__proto__', 'prototype', 'constructor']);

export class CanonicalError extends Error {}

/** opalava-json-c14n-v1 (§2). Throws CanonicalError for anything the protocol refuses. */
export function canonical(v: unknown): string {
  if (v === null || typeof v === 'string' || typeof v === 'boolean') return JSON.stringify(v);
  if (typeof v === 'number') {
    if (!Number.isSafeInteger(v)) throw new CanonicalError('numbers must be safe integers');
    return JSON.stringify(v);
  }
  if (Array.isArray(v)) return `[${v.map(canonical).join(',')}]`;
  if (typeof v === 'object') {
    const o = v as Record<string, unknown>;
    const keys = Object.keys(o);
    if (keys.some((k) => FORBIDDEN_KEYS.has(k))) throw new CanonicalError('forbidden key');
    return `{${keys
      .filter((k) => o[k] !== undefined)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${canonical(o[k])}`)
      .join(',')}}`;
  }
  throw new CanonicalError(`unsupported type ${typeof v}`);
}

export interface SignedMessage<P = Record<string, unknown>> {
  payload: P;
  signature: string;
}

/** An Ed25519 private key from its 32-byte seed (the vectors give keys this way). */
export function privateKeyFromSeed(seed: Buffer): KeyObject {
  if (seed.length !== 32) throw new Error('An Ed25519 seed is 32 bytes');
  return createPrivateKey({
    key: Buffer.concat([Buffer.from('302e020100300506032b657004220420', 'hex'), seed]),
    format: 'der',
    type: 'pkcs8',
  });
}

/** A new key pair: the private key as PKCS#8 DER (to seal), the public key as base64 SPKI DER. */
export function generateKeyPair(): { privateDer: Buffer; publicKey: string } {
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  return {
    privateDer: privateKey.export({ format: 'der', type: 'pkcs8' }),
    publicKey: publicKey.export({ format: 'der', type: 'spki' }).toString('base64'),
  };
}

export const privateKeyFromDer = (der: Buffer) => createPrivateKey({ key: der, format: 'der', type: 'pkcs8' });

/** The base64 SPKI DER of a private key's public half. */
export const publicKeyOf = (priv: KeyObject) =>
  createPublicKey(priv).export({ format: 'der', type: 'spki' }).toString('base64');

/** A public key sent as base64 DER SPKI, if it is a well-formed Ed25519 key. */
export function parsePublicKey(b64: unknown): KeyObject | null {
  if (typeof b64 !== 'string' || b64.length > 200 || !/^[A-Za-z0-9+/]+={0,2}$/.test(b64)) return null;
  try {
    const k = createPublicKey({ key: Buffer.from(b64, 'base64'), format: 'der', type: 'spki' });
    return k.asymmetricKeyType === 'ed25519' ? k : null;
  } catch {
    return null;
  }
}

/** Lowercase hex SHA-256 of the key's DER (§2). */
export const fingerprint = (publicKeyB64: string) =>
  createHash('sha256').update(Buffer.from(publicKeyB64, 'base64')).digest('hex');

/** How people compare fingerprints: the first 32 hex characters in eight groups of four. */
export const displayFingerprint = (fp: string) => (fp.slice(0, 32).match(/.{4}/g) ?? []).join(' ');

/** Sign a payload: Ed25519 over canonical(payload), unpadded base64url. */
export function signPayload<P extends object>(priv: KeyObject, payload: P): SignedMessage<P> {
  return { payload, signature: sign(null, Buffer.from(canonical(payload), 'utf8'), priv).toString('base64url') };
}

/** Does `signature` verify over canonical(payload) under the key? Any malformed input is false. */
export function verifySignature(publicKeyB64: string, payload: unknown, signature: unknown): boolean {
  const key = parsePublicKey(publicKeyB64);
  if (!key || typeof signature !== 'string' || !/^[A-Za-z0-9_-]{86}$/.test(signature)) return false;
  try {
    return verify(null, Buffer.from(canonical(payload), 'utf8'), key, Buffer.from(signature, 'base64url'));
  } catch {
    return false;
  }
}

// ------------------------------------------------------------------------ decisions (§6)

/** The actions of §6.1 with the longest lifetime each may have, in seconds. */
export const ACTION_CEILINGS = {
  block_ip: 24 * 3600,
  rate_limit: 24 * 3600,
  revoke_session: 3600,
  revoke_user_sessions: 3600,
  require_mfa: 7 * 86400,
  suspend_export: 24 * 3600,
  quarantine_object: 7 * 86400,
  recommend: 30 * 86400,
  withdraw: 24 * 3600,
  announce_key: 30 * 86400,
} as const;
export type Action = keyof typeof ACTION_CEILINGS;
export const ACTIONS = Object.keys(ACTION_CEILINGS) as Action[];

/** The rejection codes of §6.2 in the order they are checked, plus BautaBase's own local_policy. */
export const REJECTION_CODES = [
  'protocol_mismatch',
  'unknown_key',
  'bad_signature',
  'wrong_installation',
  'replayed',
  'sequence_regressed',
  'unknown_action',
  'bad_scope',
  'lifetime_exceeds_ceiling',
  'expired',
  'not_yet_valid',
] as const;
/** `held`: signed by a pinned key the owner has not confirmed; neither applied nor rejected (§6.2). */
export type CheckResult = (typeof REJECTION_CODES)[number] | 'valid' | 'held';

export const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
export const USER_REF = /^u_[0-9a-f]{32}$/;
export const ROUTE = /^(GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS) \/[^?\s]*$/;
export const KEY_ID = /^[A-Za-z0-9._-]{1,64}$/;
export const TIMESTAMP = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;

/** A timestamp of §3: a real instant, written exactly as toISOString writes it. */
export function isTimestamp(v: unknown): v is string {
  if (typeof v !== 'string' || !TIMESTAMP.test(v)) return false;
  const ms = Date.parse(v);
  return Number.isFinite(ms) && new Date(ms).toISOString() === v;
}

const isPlainObject = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
const exact = (s: unknown, keys: string[]): s is Record<string, unknown> =>
  isPlainObject(s) && Object.keys(s).length === keys.length && keys.every((k) => k in s);

/** An IPv4 address or prefix of /24 or longer, or IPv6 of /48 or longer (§6.1). */
export function cidrInScope(c: unknown): boolean {
  if (typeof c !== 'string') return false;
  const [ip, len, ...rest] = c.split('/');
  if (rest.length) return false;
  const v = isIP(ip);
  if (!v) return false;
  if (len === undefined) return true;
  if (!/^\d{1,3}$/.test(len)) return false;
  const n = Number(len);
  return v === 4 ? n >= 24 && n <= 32 : n >= 48 && n <= 128;
}

/** Does the scope have exactly the fields the action needs, each in range? */
export function scopeValid(action: Action, s: unknown): boolean {
  switch (action) {
    case 'block_ip':
      return exact(s, ['cidr']) && cidrInScope(s.cidr);
    case 'rate_limit': {
      if (!exact(s, ['target', 'value', 'perMinute'])) return false;
      if (!Number.isSafeInteger(s.perMinute) || (s.perMinute as number) < 1 || (s.perMinute as number) > 10000)
        return false;
      const v = s.value;
      return (
        (s.target === 'ip' && typeof v === 'string' && isIP(v) > 0) ||
        (s.target === 'user' && typeof v === 'string' && USER_REF.test(v)) ||
        (s.target === 'route' && typeof v === 'string' && ROUTE.test(v))
      );
    }
    case 'revoke_session':
      return exact(s, ['sessionId']) && typeof s.sessionId === 'string' && UUID.test(s.sessionId);
    case 'revoke_user_sessions':
    case 'require_mfa':
      return exact(s, ['userRef']) && typeof s.userRef === 'string' && USER_REF.test(s.userRef);
    case 'suspend_export':
    case 'recommend':
      return exact(s, []);
    case 'quarantine_object':
      return (
        exact(s, ['bucket', 'name']) &&
        typeof s.bucket === 'string' &&
        s.bucket.length > 0 &&
        s.bucket.length <= 100 &&
        typeof s.name === 'string' &&
        s.name.length > 0 &&
        s.name.length <= 1024
      );
    case 'withdraw':
      return exact(s, ['decisionId']) && typeof s.decisionId === 'string' && UUID.test(s.decisionId);
    case 'announce_key':
      return (
        exact(s, ['keyId', 'publicKey']) &&
        typeof s.keyId === 'string' &&
        KEY_ID.test(s.keyId) &&
        typeof s.publicKey === 'string'
      );
  }
  return false;
}

export interface DecisionPayload {
  protocol: string;
  kind: string;
  installationId: string;
  keyId: string;
  decisionId: string;
  sequence: number;
  issuedAt: string;
  notBefore: string;
  expiresAt: string;
  action: Action;
  scope: Record<string, unknown>;
  reason: string;
  caseRef?: string;
}

export interface CheckState {
  installationId: string;
  /** The highest sequence accepted so far. */
  lastSequence: number;
  /** Has this decision id been received before? */
  seen: (decisionId: string) => boolean;
  /** The public key of a pinned, confirmed OPALAVA key with this id. */
  confirmedKey: (keyId: string) => string | undefined;
  /** The public key of a pinned OPALAVA key the owner has not confirmed yet. */
  unconfirmedKey?: (keyId: string) => string | undefined;
  now: number;
  /** Re-checking a decision kept as held or waiting: its own id and sequence were already accepted. */
  recheck?: boolean;
}

/** §6.2 check 1: the common and decision fields other than action and scope. */
function fieldsWellFormed(d: Partial<DecisionPayload>): boolean {
  return (
    typeof d.installationId === 'string' &&
    UUID.test(d.installationId) &&
    typeof d.keyId === 'string' &&
    KEY_ID.test(d.keyId) &&
    typeof d.decisionId === 'string' &&
    UUID.test(d.decisionId) &&
    Number.isSafeInteger(d.sequence) &&
    (d.sequence as number) >= 1 &&
    [d.issuedAt, d.notBefore, d.expiresAt].every(isTimestamp) &&
    typeof d.reason === 'string' &&
    d.reason.length >= 1 &&
    d.reason.length <= 500 &&
    (d.caseRef === undefined || (typeof d.caseRef === 'string' && d.caseRef.length <= 100))
  );
}

/**
 * The checks of §6.2, in order; the first one that fails is the result. A decision signed by a
 * pinned key the owner has not confirmed is `held` once checks 1 to 6 pass: the rest run again
 * after confirmation.
 */
export function checkDecision(msg: unknown, st: CheckState): CheckResult {
  const m = msg as Partial<SignedMessage> | null;
  const d = (isPlainObject(m) && isPlainObject(m.payload) ? m.payload : null) as Partial<DecisionPayload> | null;
  if (!d || d.protocol !== PROTOCOL || d.kind !== 'decision' || !fieldsWellFormed(d)) return 'protocol_mismatch';
  const confirmed = st.confirmedKey(d.keyId!);
  const key = confirmed ?? st.unconfirmedKey?.(d.keyId!);
  if (!key) return 'unknown_key';
  if (!verifySignature(key, d, m!.signature)) return 'bad_signature';
  if (d.installationId !== st.installationId) return 'wrong_installation';
  if (!st.recheck) {
    if (st.seen(d.decisionId!)) return 'replayed';
    if (!(d.sequence! > st.lastSequence)) return 'sequence_regressed';
  }
  if (!confirmed) return 'held';
  if (typeof d.action !== 'string' || !Object.hasOwn(ACTION_CEILINGS, d.action)) return 'unknown_action';
  const action = d.action as Action;
  if (!scopeValid(action, d.scope)) return 'bad_scope';
  const nb = Date.parse(d.notBefore!);
  const ex = Date.parse(d.expiresAt!);
  if (nb > ex || ex - nb > ACTION_CEILINGS[action] * 1000) return 'lifetime_exceeds_ceiling';
  if (ex < st.now) return 'expired';
  if (nb > st.now + 5 * 60_000) return 'not_yet_valid';
  return 'valid';
}

// ------------------------------------------------------------------------ addresses

/** An address or CIDR prefix as [family bits, network as bigint, prefix length]. */
export interface Net {
  bits: 32 | 128;
  base: bigint;
  len: number;
}

function ipToBig(ip: string): { bits: 32 | 128; n: bigint } | null {
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(ip)?.[1];
  if (mapped) ip = mapped;
  const fam = isIP(ip);
  if (fam === 4) return { bits: 32, n: ip.split('.').reduce((a, o) => (a << 8n) | BigInt(Number(o)), 0n) };
  if (fam !== 6) return null;
  let s = ip.split('%')[0].toLowerCase();
  // An embedded IPv4 tail (::ffff:1.2.3.4 forms other than the mapped one above).
  const v4 = /(\d+\.\d+\.\d+\.\d+)$/.exec(s)?.[1];
  if (v4) {
    const n = ipToBig(v4)!.n;
    s = s.slice(0, -v4.length) + `${(n >> 16n).toString(16)}:${(n & 0xffffn).toString(16)}`;
  }
  const [head, tail] = s.split('::');
  const h = head ? head.split(':') : [];
  const t = tail !== undefined && tail ? tail.split(':') : [];
  const groups = s.includes('::') ? [...h, ...Array(8 - h.length - t.length).fill('0'), ...t] : h;
  if (groups.length !== 8) return null;
  return { bits: 128, n: groups.reduce((a, g) => (a << 16n) | BigInt(parseInt(g || '0', 16)), 0n) };
}

/** Parse "ip" or "ip/len" (IPv4-mapped IPv6 addresses count as IPv4). */
export function parseNet(s: string): Net | null {
  const [ip, len, extra] = s.trim().split('/');
  if (extra !== undefined) return null;
  const a = ipToBig(ip);
  if (!a) return null;
  let l = len === undefined ? a.bits : Number(len);
  if (!Number.isInteger(l) || l < 0 || l > 128) return null;
  // A mapped address with an IPv6 prefix: the prefix counts the 96 mapping bits.
  if (a.bits === 32 && isIP(ip) === 6) l = Math.max(0, l - 96);
  if (l > a.bits) return null;
  const mask = l === 0 ? 0n : ((1n << BigInt(l)) - 1n) << BigInt(a.bits - l);
  return { bits: a.bits, base: a.n & mask, len: l };
}

/** Do two networks share any address? */
export function overlaps(a: Net, b: Net): boolean {
  if (a.bits !== b.bits) return false;
  const l = Math.min(a.len, b.len);
  const mask = l === 0 ? 0n : ((1n << BigInt(l)) - 1n) << BigInt(a.bits - l);
  return (a.base & mask) === (b.base & mask);
}

/** Is the address inside the network? */
export function contains(net: Net, ip: string): boolean {
  const a = parseNet(ip);
  return !!a && a.len === a.bits && overlaps(net, a);
}

/** Loopback, private, link-local, carrier-grade NAT and unique-local ranges. */
export const PRIVATE_RANGES = [
  '127.0.0.0/8',
  '10.0.0.0/8',
  '172.16.0.0/12',
  '192.168.0.0/16',
  '169.254.0.0/16',
  '100.64.0.0/10',
  '0.0.0.0/8',
  '::1/128',
  '::/128',
  'fc00::/7',
  'fe80::/10',
];
