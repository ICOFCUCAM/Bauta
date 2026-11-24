import { createPrivateKey, createPublicKey, generateKeyPairSync, sign, verify, type KeyObject } from 'node:crypto';

/**
 * Stopalava licence files (BEFORE-STRIPE L1, L2): a JSON payload signed with Ed25519 by the
 * licensor, wrapped in a text block a customer can paste or upload. Verification needs only the
 * licensor's public key, so activation works offline and a licence service outage can never stop a
 * running backend.
 *
 *   -----BEGIN STOPALAVA LICENCE-----
 *   <base64url(payload JSON)>.<base64url(signature)>
 *   -----END STOPALAVA LICENCE-----
 *
 * The signature covers `stopalava-licence-v1\n` followed by the exact payload bytes.
 */

export const BEGIN = '-----BEGIN STOPALAVA LICENCE-----';
export const END = '-----END STOPALAVA LICENCE-----';
const DOMAIN = Buffer.from('stopalava-licence-v1\n');

export interface Entitlements {
  /** Production installations the licence covers (each listed in `installations`). */
  production_installations: number;
  /** Projects per installation; null means unlimited. */
  projects: number | null;
  /** Studio team members; null means unlimited. */
  studio_members: number | null;
  /** Feature entitlements by name, e.g. "advanced_sentinel", "team_rbac", "enterprise_sso". */
  features: string[];
}

export interface LicencePayload {
  v: 1;
  /** The licensor's signing key that signed this licence. */
  kid: string;
  /** Licence id, e.g. lic_0f3a…; stable across renewals of the same subscription is not required. */
  id: string;
  /** Who the licence is issued to. */
  licensee: string;
  /** developer, professional, business or enterprise. */
  plan: string;
  /** self-hosted or enterprise. */
  edition: string;
  /** Installation ids this licence may be activated on. */
  installations: string[];
  entitlements: Entitlements;
  issued_at: string;
  starts_at: string;
  expires_at: string;
  /** Days after expiry during which everything still counts as licensed. */
  grace_days: number;
  /** Updates released up to this moment are authorised (defaults to expires_at). */
  updates_until?: string;
}

export class LicenceError extends Error {
  constructor(
    public code: string,
    message: string,
  ) {
    super(message);
  }
}

const b64u = (b: Buffer) => b.toString('base64url');
const fromB64u = (s: string) => Buffer.from(s, 'base64url');

/** Ed25519 public keys are stored as the raw 32 bytes, base64url. */
const SPKI_PREFIX = Buffer.from('302a300506032b6570032100', 'hex');
export function publicKeyFromRaw(raw: string): KeyObject {
  const bytes = fromB64u(raw);
  if (bytes.length !== 32) throw new LicenceError('bad_key', 'An Ed25519 public key is 32 bytes');
  return createPublicKey({ key: Buffer.concat([SPKI_PREFIX, bytes]), format: 'der', type: 'spki' });
}
export function rawFromPublicKey(key: KeyObject): string {
  return b64u(key.export({ format: 'der', type: 'spki' }).subarray(SPKI_PREFIX.length));
}

/** A new signing key pair: the private key as PKCS#8 PEM, the public key raw (base64url). */
export function generateSigningKey(): { privateKeyPem: string; publicKey: string } {
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  return {
    privateKeyPem: privateKey.export({ format: 'pem', type: 'pkcs8' }).toString(),
    publicKey: rawFromPublicKey(publicKey),
  };
}

/** Sign a payload and wrap it as licence text (issuer side). */
export function signLicence(payload: LicencePayload, privateKeyPem: string): string {
  validatePayload(payload);
  const body = Buffer.from(JSON.stringify(payload));
  const sig = sign(null, Buffer.concat([DOMAIN, body]), createPrivateKey(privateKeyPem));
  const token = `${b64u(body)}.${b64u(sig)}`;
  return `${BEGIN}\n${token.match(/.{1,64}/g)!.join('\n')}\n${END}\n`;
}

/**
 * Parse and verify licence text against the trusted keys. Throws LicenceError on anything that
 * isn't a well-formed licence signed by a trusted key; dates are judged separately (statusOf).
 */
export function verifyLicence(text: string, trusted: Record<string, string>): LicencePayload {
  const t = text.trim();
  const start = t.indexOf(BEGIN);
  const end = t.indexOf(END);
  if (start < 0 || end < start)
    throw new LicenceError('malformed', 'Not a Stopalava licence: the BEGIN/END lines are missing');
  const token = t.slice(start + BEGIN.length, end).replace(/\s+/g, '');
  const [body, sig, extra] = token.split('.');
  if (!body || !sig || extra !== undefined || !/^[A-Za-z0-9_-]+$/.test(body + sig)) {
    throw new LicenceError(
      'malformed',
      'The licence text is damaged: copy the whole block, including both marker lines',
    );
  }
  let payload: LicencePayload;
  try {
    payload = JSON.parse(fromB64u(body).toString('utf8'));
  } catch {
    throw new LicenceError('malformed', 'The licence text is damaged');
  }
  const raw = typeof payload?.kid === 'string' ? trusted[payload.kid] : undefined;
  if (!raw) throw new LicenceError('untrusted_key', 'This licence was not signed by a key this server trusts');
  if (!verify(null, Buffer.concat([DOMAIN, fromB64u(body)]), publicKeyFromRaw(raw), fromB64u(sig))) {
    throw new LicenceError('bad_signature', 'The licence signature is not valid: it was altered or damaged');
  }
  validatePayload(payload);
  return payload;
}

const ISO = (s: unknown) => typeof s === 'string' && !Number.isNaN(Date.parse(s));
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

function validatePayload(p: LicencePayload) {
  const bad = (m: string) => {
    throw new LicenceError('invalid_payload', `Invalid licence: ${m}`);
  };
  if (!p || p.v !== 1) bad('unsupported version');
  if (typeof p.kid !== 'string' || !p.kid) bad('no key id');
  if (typeof p.id !== 'string' || !/^lic_[A-Za-z0-9_-]{6,64}$/.test(p.id)) bad('licence id');
  if (typeof p.licensee !== 'string' || !p.licensee.trim()) bad('licensee');
  if (typeof p.plan !== 'string' || !p.plan) bad('plan');
  if (typeof p.edition !== 'string' || !p.edition) bad('edition');
  if (!Array.isArray(p.installations) || p.installations.length === 0 || !p.installations.every((i) => UUID.test(i)))
    bad('installation ids');
  const e = p.entitlements;
  if (!e || !Number.isInteger(e.production_installations) || e.production_installations < 1)
    bad('production installations');
  if (p.installations.length > e.production_installations) bad('more installations than production installations');
  if (e.projects !== null && !(Number.isInteger(e.projects) && e.projects >= 1)) bad('projects');
  if (e.studio_members !== null && !(Number.isInteger(e.studio_members) && e.studio_members >= 1))
    bad('studio members');
  if (!Array.isArray(e.features) || !e.features.every((f) => typeof f === 'string')) bad('features');
  if (!ISO(p.issued_at) || !ISO(p.starts_at) || !ISO(p.expires_at)) bad('dates');
  if (Date.parse(p.expires_at) <= Date.parse(p.starts_at)) bad('expires before it starts');
  if (p.updates_until !== undefined && !ISO(p.updates_until)) bad('updates_until');
  if (!Number.isInteger(p.grace_days) || p.grace_days < 0 || p.grace_days > 90) bad('grace days (0 to 90)');
}

export type LicenceState = 'unlicensed' | 'not_yet_valid' | 'active' | 'expiring' | 'grace' | 'expired';

export interface LicenceStatus {
  state: LicenceState;
  /** True while the licence counts: active, expiring or in grace. */
  licensed: boolean;
  /** Whether updates released now are covered. */
  updates_authorised: boolean;
  days_left: number | null;
  grace_ends_at: string | null;
  warnings: string[];
}

const DAY = 86_400_000;
/** Within this many days of expiry, the state is "expiring". */
export const EXPIRING_DAYS = 30;

/** Judge a verified licence's dates at `now`. Never affects serving: it only describes. */
export function statusOf(p: LicencePayload | null, now = Date.now()): LicenceStatus {
  if (!p) {
    return {
      state: 'unlicensed',
      licensed: false,
      updates_authorised: false,
      days_left: null,
      grace_ends_at: null,
      warnings: ['No licence is activated. Development and evaluation need none; production use needs one.'],
    };
  }
  const starts = Date.parse(p.starts_at);
  const expires = Date.parse(p.expires_at);
  const graceEnds = expires + p.grace_days * DAY;
  const updatesUntil = Date.parse(p.updates_until ?? p.expires_at);
  const daysLeft = Math.ceil((expires - now) / DAY);
  const base = { grace_ends_at: new Date(graceEnds).toISOString(), days_left: daysLeft };
  if (now < starts) {
    return {
      ...base,
      state: 'not_yet_valid',
      licensed: false,
      updates_authorised: false,
      warnings: [`The licence starts on ${p.starts_at.slice(0, 10)}.`],
    };
  }
  if (now < expires) {
    const expiring = expires - now <= EXPIRING_DAYS * DAY;
    return {
      ...base,
      state: expiring ? 'expiring' : 'active',
      licensed: true,
      updates_authorised: now <= updatesUntil + p.grace_days * DAY,
      warnings: expiring
        ? [`The licence expires in ${daysLeft} day${daysLeft === 1 ? '' : 's'}. Renew to keep updates and support.`]
        : [],
    };
  }
  if (now < graceEnds) {
    const left = Math.ceil((graceEnds - now) / DAY);
    return {
      ...base,
      state: 'grace',
      licensed: true,
      updates_authorised: now <= updatesUntil + p.grace_days * DAY,
      warnings: [
        `The licence expired on ${p.expires_at.slice(0, 10)}. The grace period ends in ${left} day${left === 1 ? '' : 's'}.`,
      ],
    };
  }
  return {
    ...base,
    state: 'expired',
    licensed: false,
    updates_authorised: false,
    warnings: [
      `The licence expired on ${p.expires_at.slice(0, 10)}. Your backend keeps running; updates, security patches and support need a renewed licence.`,
    ],
  };
}
