import { createCipheriv, createDecipheriv, hkdfSync, randomBytes, randomUUID } from 'node:crypto';
import { exportJWK, exportPKCS8, generateKeyPair, importJWK, importPKCS8, type JWK, type KeyLike } from 'jose';
import type { Database } from '../db/index.js';
import { previousSecretOf } from './mfa.js';
import { ApiError } from '../rest/query.js';

/**
 * Asymmetric signing keys for user access tokens (design 11).
 *
 * A key moves standby → current → previous → revoked:
 * - **standby** keys are published in the JWKS before they're used, so verifiers can cache them;
 * - the **current** key signs new access tokens;
 * - **previous** keys still verify the tokens they signed (the rotation grace period) until revoked;
 * - **revoked** keys verify nothing.
 *
 * Private keys are stored encrypted (AES-256-GCM, key derived from BAUTA_JWT_SECRET) and never
 * leave the server. The API keys (anon and service_role) stay HS256 tokens of the shared secret.
 */

export type KeyAlgorithm = 'ES256' | 'RS256';
export type KeyStatus = 'standby' | 'current' | 'previous' | 'revoked';

export interface SigningKeyInfo {
  kid: string;
  algorithm: KeyAlgorithm;
  status: KeyStatus;
  public_jwk: JWK;
  created_at: Date;
  activated_at: Date | null;
  retired_at: Date | null;
  revoked_at: Date | null;
}

interface Loaded extends SigningKeyInfo {
  publicKey: KeyLike | Uint8Array;
  privateKey?: KeyLike;
}

export class KeyRing {
  private keys = new Map<string, Loaded>();
  private current?: Loaded;
  private secretKey: Buffer;
  private previousKey?: Buffer;
  /** Called after a change, so other servers reload. */
  onChange?: () => void;

  constructor(
    private db: Database,
    masterSecret: string,
  ) {
    this.secretKey = KeyRing.keyFor(masterSecret);
    const prev = previousSecretOf(masterSecret);
    if (prev) this.previousKey = KeyRing.keyFor(prev);
  }

  /** The key that seals private signing keys for a master secret (also used by rotate-jwt-secret). */
  static keyFor(masterSecret: string) {
    return Buffer.from(hkdfSync('sha256', masterSecret, 'stopalava', 'auth-signing-keys', 32));
  }

  private encrypt(plain: string) {
    const iv = randomBytes(12);
    const c = createCipheriv('aes-256-gcm', this.secretKey, iv);
    const ct = Buffer.concat([c.update(plain, 'utf8'), c.final()]);
    return `v1:${Buffer.concat([iv, c.getAuthTag(), ct]).toString('base64')}`;
  }

  private decrypt(stored: string) {
    try {
      return KeyRing.decryptWith(this.secretKey, stored);
    } catch (e) {
      if (!this.previousKey) throw e;
      return KeyRing.decryptWith(this.previousKey, stored);
    }
  }

  static encryptWith(key: Buffer, plain: string) {
    const iv = randomBytes(12);
    const c = createCipheriv('aes-256-gcm', key, iv);
    const ct = Buffer.concat([c.update(plain, 'utf8'), c.final()]);
    return `v1:${Buffer.concat([iv, c.getAuthTag(), ct]).toString('base64')}`;
  }

  static decryptWith(key: Buffer, stored: string) {
    const raw = Buffer.from(stored.slice(3), 'base64');
    const d = createDecipheriv('aes-256-gcm', key, raw.subarray(0, 12));
    d.setAuthTag(raw.subarray(12, 28));
    return Buffer.concat([d.update(raw.subarray(28)), d.final()]).toString('utf8');
  }

  /** (Re)load every key that can still sign or verify. */
  async load() {
    const { rows } = await this.db.query(
      `SELECT kid, algorithm, status, public_jwk, private_key, created_at, activated_at, retired_at, revoked_at
         FROM auth.signing_keys WHERE status <> 'revoked'`,
    );
    const next = new Map<string, Loaded>();
    let current: Loaded | undefined;
    for (const r of rows) {
      const k: Loaded = { ...r, publicKey: await importJWK(r.public_jwk, r.algorithm) };
      if (r.status === 'current') {
        try {
          k.privateKey = await importPKCS8(this.decrypt(r.private_key), r.algorithm);
          current = k;
        } catch {
          // Encrypted with another JWT secret: it can't sign here. Tokens fall back to HS256.
        }
      }
      next.set(k.kid, k);
    }
    this.keys = next;
    this.current = current;
  }

  /** The key that signs new tokens, if an asymmetric key is active. */
  signer(): { kid: string; algorithm: KeyAlgorithm; privateKey: KeyLike } | undefined {
    const c = this.current;
    return c?.privateKey ? { kid: c.kid, algorithm: c.algorithm, privateKey: c.privateKey } : undefined;
  }

  /** The public key for a token's kid, if that key may still verify (current or previous). */
  verifier(kid: string): { algorithm: KeyAlgorithm; publicKey: KeyLike | Uint8Array } | undefined {
    const k = this.keys.get(kid);
    return k && (k.status === 'current' || k.status === 'previous')
      ? { algorithm: k.algorithm, publicKey: k.publicKey }
      : undefined;
  }

  /** Public keys for /auth/v1/.well-known/jwks.json: standby, current and previous. */
  jwks() {
    return {
      keys: [...this.keys.values()].map((k) => ({ ...k.public_jwk, kid: k.kid, alg: k.algorithm, use: 'sig' })),
    };
  }

  async list(): Promise<SigningKeyInfo[]> {
    const { rows } = await this.db.query(
      `SELECT kid, algorithm, status, public_jwk, created_at, activated_at, retired_at, revoked_at
         FROM auth.signing_keys
        ORDER BY CASE status WHEN 'current' THEN 0 WHEN 'standby' THEN 1 WHEN 'previous' THEN 2 ELSE 3 END, created_at DESC`,
    );
    return rows;
  }

  /** Make a standby key. */
  async create(algorithm: KeyAlgorithm): Promise<SigningKeyInfo> {
    if (algorithm !== 'ES256' && algorithm !== 'RS256') throw new ApiError(400, 'algorithm must be ES256 or RS256');
    const { publicKey, privateKey } = await generateKeyPair(algorithm, { extractable: true, modulusLength: 2048 });
    const kid = randomUUID();
    const jwk = await exportJWK(publicKey);
    const { rows } = await this.db.query(
      `INSERT INTO auth.signing_keys (kid, algorithm, public_jwk, private_key) VALUES ($1, $2, $3, $4)
       RETURNING kid, algorithm, status, public_jwk, created_at, activated_at, retired_at, revoked_at`,
      [kid, algorithm, JSON.stringify(jwk), this.encrypt(await exportPKCS8(privateKey))],
    );
    await this.changed();
    return rows[0];
  }

  /** Start signing with a key; the current one becomes previous (and keeps verifying). */
  async activate(kid: string) {
    const c = await this.db.pool.connect();
    try {
      await c.query('BEGIN');
      const { rows } = await c.query(`SELECT status FROM auth.signing_keys WHERE kid = $1 FOR UPDATE`, [kid]);
      if (!rows[0]) throw new ApiError(404, 'No such signing key');
      if (rows[0].status === 'revoked') throw new ApiError(409, 'A revoked key cannot be used again');
      if (rows[0].status !== 'current') {
        await c.query(`UPDATE auth.signing_keys SET status = 'previous', retired_at = now() WHERE status = 'current'`);
        await c.query(
          `UPDATE auth.signing_keys SET status = 'current', activated_at = now(), retired_at = NULL WHERE kid = $1`,
          [kid],
        );
      }
      await c.query('COMMIT');
    } catch (e) {
      await c.query('ROLLBACK').catch(() => {});
      throw e;
    } finally {
      c.release();
    }
    await this.changed();
  }

  /** Stop accepting tokens signed with a key. The current key can't be revoked: rotate first. */
  async revoke(kid: string) {
    const { rows } = await this.db.query(`SELECT status FROM auth.signing_keys WHERE kid = $1`, [kid]);
    if (!rows[0]) throw new ApiError(404, 'No such signing key');
    if (rows[0].status === 'current')
      throw new ApiError(409, 'The current key signs new tokens: activate another key before revoking this one');
    await this.db.query(`UPDATE auth.signing_keys SET status = 'revoked', revoked_at = now() WHERE kid = $1`, [kid]);
    await this.changed();
  }

  /** Stop signing with keys at all: new tokens are HS256 again; existing keys keep verifying. */
  async deactivate() {
    await this.db.query(
      `UPDATE auth.signing_keys SET status = 'previous', retired_at = now() WHERE status = 'current'`,
    );
    await this.changed();
  }

  private async changed() {
    await this.load();
    this.onChange?.();
  }
}

/** Remembers revoked sessions so their access tokens are refused at once, on every server. */
export class RevokedSessions {
  private revoked = new Map<string, number>();
  private timer?: NodeJS.Timeout;

  constructor(
    private db: Database,
    private accessTokenTtlSec: number,
  ) {}

  async start() {
    await this.sync();
    // Catch up on anything missed while disconnected, and forget entries older than any token.
    this.timer = setInterval(() => void this.sync().catch(() => {}), 60_000);
    this.timer.unref();
  }

  stop() {
    if (this.timer) clearInterval(this.timer);
  }

  async sync() {
    await this.db.query(`DELETE FROM auth.session_revocations WHERE revoked_at < now() - make_interval(secs => $1)`, [
      this.accessTokenTtlSec + 300,
    ]);
    const { rows } = await this.db.query(`SELECT session_id, revoked_at FROM auth.session_revocations`);
    this.revoked = new Map(rows.map((r) => [String(r.session_id), new Date(r.revoked_at).getTime()]));
  }

  add(sessionId: string) {
    this.revoked.set(sessionId, Date.now());
  }

  has(sessionId: unknown) {
    return typeof sessionId === 'string' && this.revoked.has(sessionId);
  }
}
