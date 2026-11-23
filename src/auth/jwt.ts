import { SignJWT, jwtVerify, errors } from 'jose';
import type { Claims, Role } from '../db/index.js';
import { ApiError } from '../rest/query.js';

export class Jwt {
  private key: Uint8Array;
  readonly anonKey: Promise<string>;
  readonly serviceKey: Promise<string>;

  constructor(
    secret: string,
    private ttlSec: number,
  ) {
    if (secret.length < 32) throw new Error('STOPALAVA_JWT_SECRET must be at least 32 characters');
    this.key = new TextEncoder().encode(secret);
    // API keys are deterministic for a given secret, so they survive restarts.
    this.anonKey = this.signApiKey('anon');
    this.serviceKey = this.signApiKey('service_role');
  }

  private signApiKey(role: Role) {
    return new SignJWT({ role })
      .setProtectedHeader({ alg: 'HS256', typ: 'JWT' })
      .setIssuer('stopalava')
      .setIssuedAt(1_700_000_000)
      .sign(this.key);
  }

  /** Sign a user access token. `claims.sub` becomes the subject. */
  signClaims(claims: Record<string, unknown>) {
    const { sub, ...rest } = claims;
    return new SignJWT(rest)
      .setProtectedHeader({ alg: 'HS256', typ: 'JWT' })
      .setIssuer('stopalava')
      .setSubject(String(sub))
      .setAudience('authenticated')
      .setIssuedAt()
      .setExpirationTime(Math.floor(Date.now() / 1000) + this.ttlSec)
      .sign(this.key);
  }

  /** Short-lived token embedded in a signed storage URL. Distinct issuer, so it can't be used as an API token. */
  signStorageUrl(bucket: string, name: string, expiresInSec: number, transform?: Record<string, unknown>) {
    return new SignJWT({ bucket, name, ...(transform && { transform }) })
      .setProtectedHeader({ alg: 'HS256', typ: 'JWT' })
      .setIssuer('stopalava-storage')
      .setIssuedAt()
      .setExpirationTime(Math.floor(Date.now() / 1000) + expiresInSec)
      .sign(this.key);
  }

  /** Verifies a signed URL token; returns the transform it was signed with, if any. */
  async verifyStorageUrl(token: string, bucket: string, name: string): Promise<Record<string, unknown> | undefined> {
    try {
      const { payload } = await jwtVerify(token, this.key, { issuer: 'stopalava-storage', algorithms: ['HS256'] });
      if (payload.bucket !== bucket || payload.name !== name) throw new Error('mismatch');
      return payload.transform as Record<string, unknown> | undefined;
    } catch {
      throw new ApiError(403, 'Invalid or expired signed URL', 'invalid_signature');
    }
  }

  /** Token in a signed upload URL: lets its holder upload one object as `owner`. */
  signUploadToken(bucket: string, name: string, owner: string | null, upsert: boolean) {
    return new SignJWT({ bucket, name, owner, upsert })
      .setProtectedHeader({ alg: 'HS256', typ: 'JWT' })
      .setIssuer('stopalava-storage-upload')
      .setIssuedAt()
      .setExpirationTime(Math.floor(Date.now() / 1000) + 2 * 3600)
      .sign(this.key);
  }

  async verifyUploadToken(
    token: string,
    bucket: string,
    name: string,
  ): Promise<{ owner: string | null; upsert: boolean }> {
    try {
      const { payload } = await jwtVerify(token, this.key, {
        issuer: 'stopalava-storage-upload',
        algorithms: ['HS256'],
      });
      if (payload.bucket !== bucket || payload.name !== name) throw new Error('mismatch');
      return { owner: (payload.owner as string | null) ?? null, upsert: payload.upsert === true };
    } catch {
      throw new ApiError(403, 'Invalid or expired upload URL', 'invalid_signature');
    }
  }

  async verify(token: string): Promise<Claims> {
    try {
      const { payload } = await jwtVerify(token, this.key, { issuer: 'stopalava', algorithms: ['HS256'] });
      const role = payload.role;
      if (role !== 'anon' && role !== 'authenticated' && role !== 'service_role') {
        throw new ApiError(401, 'Token has an invalid role', 'invalid_token');
      }
      return payload as unknown as Claims;
    } catch (err) {
      if (err instanceof ApiError) throw err;
      if (err instanceof errors.JWTExpired) throw new ApiError(401, 'Token expired', 'token_expired');
      throw new ApiError(401, 'Invalid token', 'invalid_token');
    }
  }
}
