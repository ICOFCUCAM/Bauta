import { SignJWT, createRemoteJWKSet, decodeJwt, decodeProtectedHeader, errors, jwtVerify } from 'jose';
import type { Claims, Role } from '../db/index.js';
import { ApiError } from '../rest/query.js';
import type { KeyRing, RevokedSessions } from './keys.js';

/** Tokens issued before the rename from Stopalava to BautaBase stay valid until they expire. */
const ISSUERS = ['bauta', 'stopalava'];

/** A trusted external issuer of user tokens (Clerk, Auth0, Firebase, Cognito, WorkOS...). */
export interface ThirdPartyIssuer {
  issuer: string;
  jwks_url: string;
  /** Required audience, if the issuer sets one. */
  audience?: string;
}

export class Jwt {
  private key: Uint8Array;
  /** The JWT secret being rotated out (BAUTA_JWT_SECRET_PREVIOUS): it still verifies, never signs. */
  private previousKey?: Uint8Array;
  readonly anonKey: Promise<string>;
  readonly serviceKey: Promise<string>;
  /** Asymmetric signing keys (design 11); without a current key, user tokens are HS256. */
  ring?: KeyRing;
  /** Sessions ended since their access tokens were issued. */
  revoked?: RevokedSessions;
  /** Publishable and secret API keys (gap batch 7). */
  apiKeys?: { resolve(token: string): Claims };
  /** Keys that sign storage URLs (gap batch 8); without them, BAUTA_JWT_SECRET signs them. */
  storageKeys?: {
    signer(): { kid?: string; secret: Uint8Array };
    verifier(kid: string | undefined): Uint8Array | undefined;
  };
  /** Whether the JWT anon and service_role keys still work (API_LEGACY_KEYS_ENABLED). */
  legacyKeysEnabled: () => boolean = () => true;
  /** Whether user tokens signed with the shared secret are still accepted (AUTH_LEGACY_SECRET_USER_TOKENS). */
  legacySecretUserTokens: () => boolean = () => true;
  private thirdParty = new Map<string, { cfg: ThirdPartyIssuer; jwks: ReturnType<typeof createRemoteJWKSet> }>();

  constructor(
    secret: string,
    private ttlSec: number,
    previous?: string,
  ) {
    if (secret.length < 32) throw new Error('BAUTA_JWT_SECRET must be at least 32 characters');
    this.key = new TextEncoder().encode(secret);
    if (previous && previous !== secret) this.previousKey = new TextEncoder().encode(previous);
    // API keys are deterministic for a given secret, so they survive restarts.
    this.anonKey = this.signApiKey('anon');
    this.serviceKey = this.signApiKey('service_role');
  }

  private signApiKey(role: Role) {
    return new SignJWT({ role })
      .setProtectedHeader({ alg: 'HS256', typ: 'JWT' })
      .setIssuer('bauta')
      .setIssuedAt(1_700_000_000)
      .sign(this.key);
  }

  /** Trust user tokens from external identity providers, verified against their published keys. */
  trustIssuers(issuers: ThirdPartyIssuer[]) {
    this.thirdParty = new Map(
      issuers.map((i) => [
        i.issuer,
        { cfg: i, jwks: createRemoteJWKSet(new URL(i.jwks_url), { cacheMaxAge: 600_000 }) },
      ]),
    );
  }

  /** Sign a user access token. `claims.sub` becomes the subject. Uses the current signing key, if any. */
  signClaims(claims: Record<string, unknown>, ttlSec = this.ttlSec) {
    const { sub, ...rest } = claims;
    const signer = this.ring?.signer();
    const jwt = new SignJWT(rest)
      .setProtectedHeader(
        signer ? { alg: signer.algorithm, typ: 'JWT', kid: signer.kid } : { alg: 'HS256', typ: 'JWT' },
      )
      .setIssuer('bauta')
      .setSubject(String(sub))
      .setAudience('authenticated')
      .setIssuedAt()
      .setExpirationTime(Math.floor(Date.now() / 1000) + ttlSec);
    return signer ? jwt.sign(signer.privateKey) : jwt.sign(this.key);
  }

  /** The key that signs storage URLs, and its id (none for BAUTA_JWT_SECRET). */
  private storageSigner() {
    const s = this.storageKeys?.signer() ?? { secret: this.key };
    return { header: { alg: 'HS256', typ: 'JWT', ...(s.kid && { kid: s.kid }) }, secret: s.secret };
  }

  /** The secret that verifies a storage URL token, by its key id; throws when that key may not verify. */
  private storageVerifier(token: string): Uint8Array {
    if (!this.storageKeys) return this.key;
    let kid: string | undefined;
    try {
      kid = decodeProtectedHeader(token).kid;
    } catch {
      throw new Error('malformed');
    }
    const k = this.storageKeys.verifier(kid);
    if (!k) throw new Error('key not usable');
    return k;
  }

  /** Short-lived token embedded in a signed storage URL. Distinct issuer, so it can't be used as an API token. */
  signStorageUrl(bucket: string, name: string, expiresInSec: number, transform?: Record<string, unknown>) {
    const { header, secret } = this.storageSigner();
    return new SignJWT({ bucket, name, ...(transform && { transform }) })
      .setProtectedHeader(header)
      .setIssuer('bauta-storage')
      .setIssuedAt()
      .setExpirationTime(Math.floor(Date.now() / 1000) + expiresInSec)
      .sign(secret);
  }

  /** Verifies a signed URL token; returns the transform it was signed with, if any. */
  async verifyStorageUrl(token: string, bucket: string, name: string): Promise<Record<string, unknown> | undefined> {
    try {
      const payload = await this.verifyHs(token, this.storageVerifier(token), ['bauta-storage', 'stopalava-storage']);
      if (payload.bucket !== bucket || payload.name !== name) throw new Error('mismatch');
      return payload.transform as Record<string, unknown> | undefined;
    } catch {
      throw new ApiError(403, 'Invalid or expired signed URL', 'invalid_signature');
    }
  }

  /**
   * Token in a signed upload URL: lets its holder upload one object as `owner`. `replaces` is the id
   * of the object the signer was allowed to overwrite (null: none), so the upload can't replace a
   * different object, and works once: an upload gives the object a new id.
   */
  signUploadToken(bucket: string, name: string, owner: string | null, upsert: boolean, replaces: string | null) {
    const { header, secret } = this.storageSigner();
    return new SignJWT({ bucket, name, owner, upsert, replaces })
      .setProtectedHeader(header)
      .setIssuer('bauta-storage-upload')
      .setIssuedAt()
      .setExpirationTime(Math.floor(Date.now() / 1000) + 2 * 3600)
      .sign(secret);
  }

  async verifyUploadToken(
    token: string,
    bucket: string,
    name: string,
  ): Promise<{ owner: string | null; upsert: boolean; replaces: string | null }> {
    try {
      const payload = await this.verifyHs(token, this.storageVerifier(token), [
        'bauta-storage-upload',
        'stopalava-storage-upload',
      ]);
      if (payload.bucket !== bucket || payload.name !== name) throw new Error('mismatch');
      // Tokens signed before `replaces` existed may create the object but never overwrite one.
      const replaces = typeof payload.replaces === 'string' ? payload.replaces : null;
      return {
        owner: (payload.owner as string | null) ?? null,
        upsert: payload.upsert === true && typeof payload.replaces === 'string',
        replaces,
      };
    } catch {
      throw new ApiError(403, 'Invalid or expired upload URL', 'invalid_signature');
    }
  }

  /**
   * `allowStepUp`: also accept a session that must still pass MFA after a risky sign-in
   * (step_up_required); only the MFA endpoints, sign-out and reading the user do.
   */
  async verify(token: string, opts: { allowStepUp?: boolean } = {}): Promise<Claims> {
    if (token.startsWith('bauta_publishable_') || token.startsWith('bauta_secret_')) {
      if (!this.apiKeys) throw new ApiError(401, 'Invalid API key', 'invalid_api_key');
      return this.apiKeys.resolve(token);
    }
    let payload: Record<string, unknown>;
    try {
      payload = await this.verifySignature(token);
    } catch (err) {
      if (err instanceof ApiError) throw err;
      if (err instanceof errors.JWTExpired) throw new ApiError(401, 'Token expired', 'token_expired');
      throw new ApiError(401, 'Invalid token', 'invalid_token');
    }
    const role = payload.role;
    if (role !== 'anon' && role !== 'authenticated' && role !== 'service_role') {
      throw new ApiError(401, 'Token has an invalid role', 'invalid_token');
    }
    // A JWT API key (no user): legacy once publishable and secret keys took over.
    // Studio's 10-minute channel-inspector token is not a key: it still works.
    if (
      !payload.sub &&
      (role === 'anon' || role === 'service_role') &&
      payload.inspector !== true &&
      !this.legacyKeysEnabled()
    )
      throw new ApiError(
        401,
        'Legacy JWT API keys are turned off: use a publishable or secret key',
        'legacy_api_keys_disabled',
      );
    // Signed out, banned or deleted since this token was issued.
    if (this.revoked?.has(payload.session_id)) throw new ApiError(401, 'Session has ended', 'session_revoked');
    if (payload.step_up_required === true && !opts.allowStepUp)
      throw new ApiError(
        403,
        'This sign-in needs MFA verification (aal2) before the session can be used',
        'mfa_step_up_required',
      );
    return payload as unknown as Claims;
  }

  /**
   * Verifies an HS256 token with `key`; when that is the JWT secret and a previous one is set, a
   * token signed with the previous secret also verifies (the rotation's grace period).
   */
  private async verifyHs(token: string, key: Uint8Array, issuer: string[]) {
    try {
      return (await jwtVerify(token, key, { issuer, algorithms: ['HS256'] })).payload;
    } catch (e) {
      if (
        !(e instanceof errors.JWSSignatureVerificationFailed) ||
        !this.previousKey ||
        !Buffer.from(key).equals(this.key)
      )
        throw e;
      return (await jwtVerify(token, this.previousKey, { issuer, algorithms: ['HS256'] })).payload;
    }
  }

  private async verifySignature(token: string): Promise<Record<string, unknown>> {
    const header = decodeProtectedHeader(token);
    if (header.alg === 'HS256') {
      const payload = await this.verifyHs(token, this.key, ISSUERS);
      // Once a signing key signs every user token, one signed with the shared secret is old or
      // forged: refused when the legacy secret is revoked for user tokens. API keys (no sub) are
      // governed by API_LEGACY_KEYS_ENABLED.
      if (payload.sub && !this.legacySecretUserTokens() && this.ring?.signer())
        throw new ApiError(
          401,
          'User tokens signed with the legacy JWT secret are no longer accepted: sign in again',
          'legacy_secret_revoked',
        );
      return payload;
    }
    const own = header.kid ? this.ring?.verifier(header.kid) : undefined;
    if (own) {
      return (await jwtVerify(token, own.publicKey, { issuer: ISSUERS, algorithms: [own.algorithm] })).payload;
    }
    // An external identity provider's token: only ever a signed-in user, never a privileged role.
    const iss = decodeJwt(token).iss;
    const tp = iss ? this.thirdParty.get(iss) : undefined;
    if (!tp) throw new ApiError(401, 'Invalid token', 'invalid_token');
    const { payload } = await jwtVerify(token, tp.jwks, {
      issuer: tp.cfg.issuer,
      ...(tp.cfg.audience && { audience: tp.cfg.audience }),
      algorithms: ['RS256', 'ES256', 'EdDSA', 'PS256'],
    });
    if (typeof payload.sub !== 'string' || !payload.sub)
      throw new ApiError(401, 'Token has no subject', 'invalid_token');
    return { ...payload, role: payload.role === 'anon' ? 'anon' : 'authenticated', third_party: true };
  }
}
