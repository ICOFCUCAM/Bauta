import { randomBytes, randomInt, timingSafeEqual } from 'node:crypto';
import type { AuthConfig } from '../config.js';
import { ApiError } from '../rest/query.js';
import { sha256, type DbLike } from './users.js';

export type TokenKind =
  'signup' | 'recovery' | 'magiclink' | 'invite' | 'email_change' | 'sms' | 'phone_change' | 'reauthentication';
/** Kinds delivered by email (and creatable through admin generate_link). */
export const TOKEN_KINDS: TokenKind[] = ['signup', 'recovery', 'magiclink', 'invite', 'email_change'];
export const SMS_KINDS: TokenKind[] = ['sms', 'phone_change'];

/** Where a token is delivered: an email address or a phone number. */
export type Target = { email: string; phone?: never } | { phone: string; email?: never };

/** Wrong codes allowed before the token is burned. */
const MAX_CODE_ATTEMPTS = 5;

export interface TokenRow {
  id: string;
  user_id: string;
  kind: TokenKind;
  email: string | null;
  phone: string | null;
  redirect_to: string | null;
  /** 'signin' for codes sent by /otp (sign-in), 'current_email' for the current-address half of a secure email change, null otherwise. */
  purpose: TokenPurpose;
  /** The two halves of a secure email change share it. */
  pair_id?: string | null;
}

export type TokenPurpose = 'signin' | 'current_email' | null;

export interface CreateOptions {
  /** A fixed code (test phone numbers) instead of a random one. */
  code?: string;
  /** The second half of a pair: don't invalidate the first or apply the send interval again. */
  pairId?: string;
  /** Skip the per-user send interval (test phone numbers). */
  noInterval?: boolean;
}

/**
 * Single-use tokens. Each email carries a long link token (clicked) and a
 * numeric code (6 digits unless AUTH_OTP_LENGTH says more); an SMS carries only the code. Both are stored hashed,
 * expire, are single-use, and issuing a new one invalidates older ones of the
 * same kind.
 */
export class OneTimeTokens {
  constructor(private cfg: AuthConfig) {}

  async create(
    db: DbLike,
    userId: string,
    kind: TokenKind,
    target: Target,
    redirectTo?: string | null,
    purpose: TokenPurpose = null,
    opts: CreateOptions = {},
  ) {
    const sms = target.phone !== undefined;
    const second = opts.pairId !== undefined && purpose === 'current_email';
    // One request per user and kind at a time (inside the caller's transaction): the interval
    // check below reads, then inserts, and concurrent requests would otherwise all pass it.
    await db.query(`SELECT pg_advisory_xact_lock(hashtext($1))`, [`otp:${userId}:${kind}`]);
    const interval = opts.noInterval || second ? 0 : sms ? this.cfg.sms.rateLimitSec : this.cfg.emailRateLimitSec;
    if (interval > 0) {
      const recent = await db.query(
        `SELECT 1 FROM auth.one_time_tokens
          WHERE user_id = $1 AND kind = $2 AND created_at > now() - make_interval(secs => $3) LIMIT 1`,
        [userId, kind, interval],
      );
      if (recent.rowCount) {
        throw new ApiError(
          429,
          `For security, you can only request this once every ${interval} seconds`,
          sms ? 'over_sms_send_rate_limit' : 'over_email_send_rate_limit',
        );
      }
    }
    if (!second)
      await db.query(
        `UPDATE auth.one_time_tokens SET used_at = now() WHERE user_id = $1 AND kind = $2 AND used_at IS NULL`,
        [userId, kind],
      );
    const token = randomBytes(32).toString('base64url');
    // Codes up to 10 digits: two draws keep each within randomInt's 2^48 range.
    const len = this.cfg.otpLength ?? 6;
    const code =
      opts.code ??
      (String(randomInt(0, 100_000)).padStart(5, '0') + String(randomInt(0, 100_000)).padStart(5, '0')).slice(0, len);
    await db.query(
      `INSERT INTO auth.one_time_tokens (user_id, kind, token_hash, code_hash, email, phone, redirect_to, expires_at, purpose, pair_id)
       VALUES ($1, $2, $3, $4, $5, $6, $7, now() + make_interval(secs => $8), $9, $10)`,
      [
        userId,
        kind,
        sha256(token),
        sha256(code),
        target.email ?? null,
        target.phone ?? null,
        redirectTo ?? null,
        sms ? this.cfg.sms.otpTtlSec : this.cfg.otpTtlSec,
        purpose,
        opts.pairId ?? null,
      ],
    );
    return { token, code };
  }

  /** Consume a link token. Atomic: a token can only be used once even under concurrent requests. */
  async consumeLink(db: DbLike, token: string, kinds: TokenKind[]): Promise<TokenRow> {
    const r = await db.query(
      `UPDATE auth.one_time_tokens SET used_at = now()
        WHERE token_hash = $1 AND kind = ANY($2) AND used_at IS NULL AND expires_at > now()
          AND NOT kind = ANY('{sms,phone_change}')
        RETURNING id, user_id, kind, email, phone, redirect_to, purpose, pair_id`,
      [sha256(token), kinds],
    );
    if (!r.rowCount) throw new ApiError(403, 'Email link is invalid or has expired', 'otp_expired');
    return r.rows[0];
  }

  /**
   * Consume a one-time code sent to an email address or phone. Wrong guesses count against the
   * token; the row is locked, so concurrent guesses are counted one after another and the limit
   * of MAX_CODE_ATTEMPTS holds (the caller runs this in a transaction).
   */
  async consumeCode(db: DbLike, target: Target, code: string, kinds: TokenKind[]): Promise<TokenRow> {
    const byPhone = target.phone !== undefined;
    const r = await db.query(
      `SELECT id, user_id, kind, email, phone, redirect_to, purpose, pair_id, code_hash, attempts FROM auth.one_time_tokens
        WHERE ${byPhone ? 'phone' : 'email'} = $1 AND kind = ANY($2) AND used_at IS NULL AND expires_at > now()
        ORDER BY created_at DESC LIMIT 1
        FOR UPDATE`,
      [byPhone ? target.phone : target.email, kinds],
    );
    const row = r.rows[0];
    const fail = () => new ApiError(403, 'Code is invalid or has expired', 'otp_expired');
    if (!row) throw fail();
    const expected = Buffer.from(row.code_hash, 'hex');
    const actual = Buffer.from(sha256(String(code)), 'hex');
    if (!/^\d{6,10}$/.test(String(code)) || !timingSafeEqual(expected, actual)) {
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
