import { randomBytes, randomInt, timingSafeEqual } from 'node:crypto';
import type { AuthConfig } from '../config.js';
import { ApiError } from '../rest/query.js';
import { sha256, type DbLike } from './users.js';

export type TokenKind = 'signup' | 'recovery' | 'magiclink' | 'invite' | 'email_change';
export const TOKEN_KINDS: TokenKind[] = ['signup', 'recovery', 'magiclink', 'invite', 'email_change'];

/** Wrong 6-digit codes allowed before the token is burned. */
const MAX_CODE_ATTEMPTS = 5;

export interface TokenRow {
  id: string;
  user_id: string;
  kind: TokenKind;
  email: string;
  redirect_to: string | null;
}

/**
 * Single-use email tokens. Each email carries a long link token (clicked) and
 * a 6-digit code (typed). Both are stored hashed, expire, are single-use, and
 * issuing a new one invalidates older ones of the same kind.
 */
export class OneTimeTokens {
  constructor(private cfg: AuthConfig) {}

  async create(db: DbLike, userId: string, kind: TokenKind, email: string, redirectTo?: string | null) {
    if (this.cfg.emailRateLimitSec > 0) {
      const recent = await db.query(
        `SELECT 1 FROM auth.one_time_tokens
          WHERE user_id = $1 AND kind = $2 AND created_at > now() - make_interval(secs => $3) LIMIT 1`,
        [userId, kind, this.cfg.emailRateLimitSec],
      );
      if (recent.rowCount) {
        throw new ApiError(
          429,
          `For security, you can only request this once every ${this.cfg.emailRateLimitSec} seconds`,
          'over_email_send_rate_limit',
        );
      }
    }
    await db.query(
      `UPDATE auth.one_time_tokens SET used_at = now() WHERE user_id = $1 AND kind = $2 AND used_at IS NULL`,
      [userId, kind],
    );
    const token = randomBytes(32).toString('base64url');
    const code = String(randomInt(0, 1_000_000)).padStart(6, '0');
    await db.query(
      `INSERT INTO auth.one_time_tokens (user_id, kind, token_hash, code_hash, email, redirect_to, expires_at)
       VALUES ($1, $2, $3, $4, $5, $6, now() + make_interval(secs => $7))`,
      [userId, kind, sha256(token), sha256(code), email, redirectTo ?? null, this.cfg.otpTtlSec],
    );
    return { token, code };
  }

  /** Consume a link token. Atomic: a token can only be used once even under concurrent requests. */
  async consumeLink(db: DbLike, token: string, kinds: TokenKind[]): Promise<TokenRow> {
    const r = await db.query(
      `UPDATE auth.one_time_tokens SET used_at = now()
        WHERE token_hash = $1 AND kind = ANY($2) AND used_at IS NULL AND expires_at > now()
        RETURNING id, user_id, kind, email, redirect_to`,
      [sha256(token), kinds],
    );
    if (!r.rowCount) throw new ApiError(403, 'Email link is invalid or has expired', 'otp_expired');
    return r.rows[0];
  }

  /** Consume a 6-digit code for an email address. Wrong guesses count against the token. */
  async consumeCode(db: DbLike, email: string, code: string, kinds: TokenKind[]): Promise<TokenRow> {
    const r = await db.query(
      `SELECT id, user_id, kind, email, redirect_to, code_hash, attempts FROM auth.one_time_tokens
        WHERE email = $1 AND kind = ANY($2) AND used_at IS NULL AND expires_at > now()
        ORDER BY created_at DESC LIMIT 1`,
      [email, kinds],
    );
    const row = r.rows[0];
    const fail = () => new ApiError(403, 'Code is invalid or has expired', 'otp_expired');
    if (!row) throw fail();
    const expected = Buffer.from(row.code_hash, 'hex');
    const actual = Buffer.from(sha256(String(code)), 'hex');
    if (!/^\d{6}$/.test(String(code)) || !timingSafeEqual(expected, actual)) {
      await db.query(
        `UPDATE auth.one_time_tokens SET attempts = attempts + 1,
                used_at = CASE WHEN attempts + 1 >= $2 THEN now() ELSE used_at END
          WHERE id = $1`,
        [row.id, MAX_CODE_ATTEMPTS],
      );
      throw fail();
    }
    const used = await db.query(
      `UPDATE auth.one_time_tokens SET used_at = now() WHERE id = $1 AND used_at IS NULL RETURNING id`,
      [row.id],
    );
    if (!used.rowCount) throw fail();
    const { code_hash: _c, attempts: _a, ...tok } = row;
    return tok as TokenRow;
  }
}

/**
 * Only redirect to the app's own site or explicitly allowed URLs; anything else
 * falls back to SITE_URL. This prevents email links and OAuth from being used
 * as an open redirect to steal tokens.
 */
export function safeRedirect(cfg: AuthConfig, requested: unknown): string {
  if (typeof requested !== 'string' || requested.length === 0 || requested.length > 2000) return cfg.siteUrl;
  let url: URL;
  try {
    url = new URL(requested);
  } catch {
    return cfg.siteUrl;
  }
  if (url.username || url.password) return cfg.siteUrl;
  const site = new URL(cfg.siteUrl);
  if (url.origin === site.origin && (url.protocol === 'https:' || url.protocol === 'http:')) return url.toString();
  for (const allowed of cfg.redirectUrls) {
    if (allowed.endsWith('*') ? requested.startsWith(allowed.slice(0, -1)) : requested === allowed) return requested;
  }
  return cfg.siteUrl;
}
