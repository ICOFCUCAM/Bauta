import { authAudit, writeAuthAudit } from './audit-trail.js';
import {
  createCipheriv,
  createDecipheriv,
  createHmac,
  hkdfSync,
  randomBytes,
  randomInt,
  timingSafeEqual,
} from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { audit, requireService, requireUser, type Ctx } from '../context.js';
import { ApiError } from '../rest/query.js';
import type { AmrEntry } from './session.js';
import { maskPhone, normPhone } from './sms.js';
import { findUserById, sha256 } from './users.js';
import { qrDataUrl } from './qr.js';

// ---------------------------------------------------------------------------- TOTP (RFC 6238)

const STEP_SEC = 30;
const DIGITS = 6;
const B32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';

export function base32Encode(buf: Buffer): string {
  let bits = 0,
    value = 0,
    out = '';
  for (const byte of buf) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      out += B32[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) out += B32[(value << (5 - bits)) & 31];
  return out;
}

export function base32Decode(s: string): Buffer {
  let bits = 0,
    value = 0;
  const out: number[] = [];
  for (const ch of s.replace(/=+$/, '').toUpperCase()) {
    const i = B32.indexOf(ch);
    if (i < 0) throw new Error('invalid base32');
    value = (value << 5) | i;
    bits += 5;
    if (bits >= 8) {
      out.push((value >>> (bits - 8)) & 255);
      bits -= 8;
    }
  }
  return Buffer.from(out);
}

export function totp(secret: Buffer, step: number): string {
  const counter = Buffer.alloc(8);
  counter.writeBigUInt64BE(BigInt(step));
  const h = createHmac('sha1', secret).update(counter).digest();
  const offset = h[h.length - 1] & 0xf;
  const n = (h.readUInt32BE(offset) & 0x7fffffff) % 10 ** DIGITS;
  return String(n).padStart(DIGITS, '0');
}

export const currentStep = (now = Date.now()) => Math.floor(now / 1000 / STEP_SEC);

/** Returns the matching time step (allowing ±1 step of clock drift), or null. */
export function verifyTotp(secret: Buffer, code: string, now = Date.now()): number | null {
  if (!/^\d{6}$/.test(code)) return null;
  const step = currentStep(now);
  for (const s of [step - 1, step, step + 1]) {
    if (timingSafeEqual(Buffer.from(totp(secret, s)), Buffer.from(code))) return s;
  }
  return null;
}

// ---------------------------------------------------------------------------- secret encryption

/** Encrypts secrets at rest (AES-256-GCM, key derived from the JWT secret per purpose). */
/**
 * Master secrets that replaced an older one (JWT secret rotation, BAUTA_JWT_SECRET_PREVIOUS):
 * values sealed with the older secret still open until `bauta rotate-jwt-secret` re-seals them.
 */
const PREVIOUS = new Map<string, string>();

/** Lets values sealed with `previous` open with a box made from `current`. */
export function registerPreviousSecret(current: string, previous: string | undefined) {
  if (previous && previous !== current) PREVIOUS.set(current, previous);
  else PREVIOUS.delete(current);
}

export function previousSecretOf(current: string): string | undefined {
  return PREVIOUS.get(current);
}

function derive(master: string, purpose: string) {
  return Buffer.from(hkdfSync('sha256', master, 'stopalava', purpose, 32));
}

export class SecretBox {
  private key: Buffer;
  private previous?: Buffer;
  /**
   * `purpose` separates keys per use (MFA secrets, function secrets, ...). Unless `strict`, a box
   * also opens values sealed with the master secret this one replaced (registerPreviousSecret).
   */
  constructor(masterSecret: string, purpose = 'mfa-secret-encryption', strict = false) {
    this.key = derive(masterSecret, purpose);
    const prev = strict ? undefined : PREVIOUS.get(masterSecret);
    if (prev) this.previous = derive(prev, purpose);
  }
  seal(plain: Buffer): string {
    const iv = randomBytes(12);
    const c = createCipheriv('aes-256-gcm', this.key, iv);
    const ct = Buffer.concat([c.update(plain), c.final()]);
    return Buffer.concat([iv, c.getAuthTag(), ct]).toString('base64');
  }
  open(sealed: string): Buffer {
    try {
      return SecretBox.openWith(this.key, sealed);
    } catch (e) {
      if (!this.previous) throw e;
      return SecretBox.openWith(this.previous, sealed);
    }
  }
  private static openWith(key: Buffer, sealed: string): Buffer {
    const b = Buffer.from(sealed, 'base64');
    const d = createDecipheriv('aes-256-gcm', key, b.subarray(0, 12));
    d.setAuthTag(b.subarray(12, 28));
    return Buffer.concat([d.update(b.subarray(28)), d.final()]);
  }
}

// ---------------------------------------------------------------------------- routes

const CHALLENGE_TTL_SEC = 300;
const MAX_CHALLENGE_ATTEMPTS = 5;

const RECOVERY_CODES = 10;
const RECOVERY_ALPHABET = 'abcdefghjkmnpqrstuvwxyz23456789';
/** A recovery code as typed: case, spaces and the dash don't matter. */
const normRecoveryCode = (s: string) => s.toLowerCase().replace(/[^a-z0-9]/g, '');

export function mfaRoutes(app: FastifyInstance, ctx: Ctx) {
  const { db, sentinel, cfg } = ctx;
  const box = new SecretBox(cfg.jwtSecret);

  async function verifiedFactorCount(userId: string): Promise<number> {
    const r = await db.query(
      `SELECT count(*)::int AS n FROM auth.mfa_factors WHERE user_id = $1 AND status = 'verified'`,
      [userId],
    );
    return r.rows[0].n;
  }

  /** Once a user has MFA, changing factors requires an MFA-verified (aal2) session. */
  async function requireAal2IfEnrolled(claims: { sub: string; aal?: unknown }) {
    if ((await verifiedFactorCount(claims.sub)) > 0 && claims.aal !== 'aal2') {
      throw new ApiError(403, 'This action requires an MFA-verified session (aal2)', 'insufficient_aal');
    }
  }

  app.post('/auth/v1/factors', async (req) => {
    const c = await requireUser(ctx, req);
    await requireAal2IfEnrolled(c);
    const body = (req.body ?? {}) as Record<string, unknown>;
    // Adaptive MFA: a risky session adding a factor (persistence for someone who took it over).
    await ctx.auth.risk?.sensitive(req, c, 'mfa_enroll', { nonce: body.nonce });
    const type = body.factor_type ?? 'totp';
    if (type !== 'totp' && type !== 'phone') throw new ApiError(400, 'factor_type must be "totp" or "phone"');
    if (type === 'totp' && !cfg.auth.mfa.totpEnabled)
      throw new ApiError(422, 'TOTP enrolment is turned off', 'mfa_totp_enroll_disabled');
    if (type === 'phone' && (!cfg.auth.mfa.phoneEnabled || !ctx.auth.sms.enabled))
      throw new ApiError(422, 'Phone MFA is turned off', 'mfa_phone_enroll_not_enabled');
    const maxFactors = cfg.auth.mfa.maxFactors;
    const friendly = body.friendly_name === undefined ? null : String(body.friendly_name).slice(0, 100);
    const count = await db.query(`SELECT count(*)::int AS n FROM auth.mfa_factors WHERE user_id = $1`, [c.sub]);
    if (count.rows[0].n >= maxFactors)
      throw new ApiError(422, `At most ${maxFactors} factors per user`, 'too_many_factors');
    // Unverified factors are abandoned enrolments; clear them so they don't pile up.
    await db.query(`DELETE FROM auth.mfa_factors WHERE user_id = $1 AND status = 'unverified'`, [c.sub]);

    if (type === 'phone') {
      const phone = normPhone(body.phone);
      const { rows } = await db
        .query(
          `INSERT INTO auth.mfa_factors (user_id, factor_type, friendly_name, phone) VALUES ($1, 'phone', $2, $3)
           RETURNING id, factor_type, friendly_name, status, created_at, phone`,
          [c.sub, friendly, phone],
        )
        .catch((e) => {
          if (e.code === '23505')
            throw new ApiError(422, 'A factor with this friendly_name already exists', 'factor_exists');
          throw e;
        });
      return { ...rows[0], type: 'phone' };
    }

    const secret = randomBytes(20);
    const { rows } = await db
      .query(
        `INSERT INTO auth.mfa_factors (user_id, friendly_name, secret_enc) VALUES ($1, $2, $3)
         RETURNING id, factor_type, friendly_name, status, created_at`,
        [c.sub, friendly, box.seal(secret)],
      )
      .catch((e) => {
        if (e.code === '23505')
          throw new ApiError(422, 'A factor with this friendly_name already exists', 'factor_exists');
        throw e;
      });
    const issuer = String(body.issuer ?? new URL(cfg.auth.siteUrl).hostname).slice(0, 100);
    const account = String(c.email ?? c.sub);
    const b32 = base32Encode(secret);
    const uri =
      `otpauth://totp/${encodeURIComponent(issuer)}:${encodeURIComponent(account)}?` +
      new URLSearchParams({ secret: b32, issuer, algorithm: 'SHA1', digits: String(DIGITS), period: String(STEP_SEC) });
    return { ...rows[0], type: 'totp', totp: { qr_code: qrDataUrl(uri), secret: b32, uri } };
  });

  app.get('/auth/v1/factors', async (req) => {
    const c = await requireUser(ctx, req);
    const { rows } = await db.query(
      `SELECT id, factor_type, friendly_name, status, created_at, updated_at, phone FROM auth.mfa_factors WHERE user_id = $1 ORDER BY created_at`,
      [c.sub],
    );
    return rows;
  });

  app.get('/auth/v1/factors/aal', async (req) => {
    const c = await requireUser(ctx, req);
    const verified = await verifiedFactorCount(c.sub);
    return { current_level: c.aal ?? 'aal1', next_level: verified > 0 ? 'aal2' : 'aal1', current_amr: c.amr ?? [] };
  });

  app.post('/auth/v1/factors/:id/challenge', async (req) => {
    const c = await requireUser(ctx, req);
    const { id } = req.params as { id: string };
    const body = (req.body ?? {}) as Record<string, unknown>;
    const f = await db.query(
      `SELECT id, factor_type, phone FROM auth.mfa_factors WHERE id::text = $1 AND user_id = $2`,
      [id, c.sub],
    );
    if (!f.rowCount) throw new ApiError(404, 'Factor not found', 'factor_not_found');
    const factor = f.rows[0];
    if (factor.factor_type !== 'phone') {
      const { rows } = await db.query(
        `INSERT INTO auth.mfa_challenges (factor_id, expires_at, ip) VALUES ($1, now() + make_interval(secs => $2), $3)
         RETURNING id, expires_at`,
        [id, CHALLENGE_TTL_SEC, req.ip],
      );
      return { ...rows[0], type: 'totp' };
    }
    // Phone factor: text a code. Same per-number interval and SMS-pumping defences as sign-in codes.
    if (body.channel !== undefined && body.channel !== 'sms') throw new ApiError(400, 'channel must be sms');
    if (!cfg.auth.mfa.phoneEnabled || !ctx.auth.sms.enabled)
      throw new ApiError(422, 'Phone MFA is turned off', 'mfa_phone_verify_not_enabled');
    const interval = cfg.auth.sms.rateLimitSec;
    const recent = await db.query(
      `SELECT 1 FROM auth.mfa_challenges WHERE factor_id = $1 AND created_at > now() - make_interval(secs => $2) LIMIT 1`,
      [id, interval],
    );
    if (interval > 0 && recent.rowCount)
      throw new ApiError(
        429,
        `For security, you can only request this once every ${interval} seconds`,
        'over_sms_send_rate_limit',
      );
    await ctx.auth.sms.reserve(db.pool, factor.phone, req.ip, 'mfa');
    const code = String(randomInt(0, 10 ** cfg.auth.otpLength)).padStart(cfg.auth.otpLength, '0');
    const { rows } = await db.query(
      `INSERT INTO auth.mfa_challenges (factor_id, expires_at, ip, otp_hash, channel)
       VALUES ($1, now() + make_interval(secs => $2), $3, $4, 'sms') RETURNING id, expires_at`,
      [id, CHALLENGE_TTL_SEC, req.ip, sha256(code)],
    );
    await ctx.auth.sms.send({ to: factor.phone, body: ctx.auth.sms.message(code), code, kind: 'mfa', userId: c.sub });
    return { ...rows[0], type: 'phone', phone: maskPhone(factor.phone) };
  });

  /**
   * Make this session aal2 inside the caller's transaction: a new refresh token in the same session,
   * older ones revoked (an in-place upgrade, so not recorded as a revocation).
   */
  async function upgradeSession(
    client: import('pg').PoolClient,
    c: { sub: string; session_id?: unknown },
    method: string,
    req: import('fastify').FastifyRequest,
  ) {
    const prev = await client.query(`SELECT amr FROM auth.refresh_tokens WHERE family = $1 ORDER BY id DESC LIMIT 1`, [
      c.session_id ?? null,
    ]);
    await client.query(`SET LOCAL bauta.session_upgrade = 'on'`);
    await client.query(`UPDATE auth.refresh_tokens SET revoked = true WHERE family = $1`, [c.session_id ?? null]);
    await client.query(`SET LOCAL bauta.session_upgrade = 'off'`);
    const user = await findUserById(client, c.sub);
    if (!user) throw new ApiError(404, 'User not found');
    const session = await ctx.auth.sessions.issue(client, user, {
      family: (c.session_id as string | undefined) ?? undefined,
      aal: 'aal2',
      amr: (prev.rows[0]?.amr as AmrEntry[] | undefined) ?? [],
      method,
      req,
    });
    return { user, session };
  }

  // ------------------------------------------------------------------ recovery codes (M1.12)

  /** New recovery codes; the old ones stop working. Needs an aal2 session with a verified factor. */
  app.post('/auth/v1/factors/recovery-codes', async (req) => {
    const c = await requireUser(ctx, req);
    if ((await verifiedFactorCount(c.sub)) === 0)
      throw new ApiError(409, 'Add a verification method first: recovery codes stand in for it', 'mfa_not_enabled');
    await requireAal2IfEnrolled(c);
    await ctx.auth.risk?.sensitive(req, c, 'mfa_recovery_codes', { nonce: (req.body as { nonce?: unknown })?.nonce });
    const codes = Array.from({ length: RECOVERY_CODES }, () => {
      // randomInt, not a byte modulo the alphabet's length: every character equally likely.
      const c10 = Array.from({ length: 10 }, () => RECOVERY_ALPHABET[randomInt(RECOVERY_ALPHABET.length)]).join('');
      return `${c10.slice(0, 5)}-${c10.slice(5)}`;
    });
    // One statement: the old codes go and the new ones arrive together.
    const r = await db.query(
      `WITH gone AS (DELETE FROM auth.mfa_recovery_codes WHERE user_id = $1)
       INSERT INTO auth.mfa_recovery_codes (user_id, code_hash) SELECT $1, unnest($2::text[]) RETURNING created_at`,
      [c.sub, codes.map((x) => sha256(normRecoveryCode(x)))],
    );
    await authAudit(ctx, req, {
      action: 'recovery_codes_generated',
      logType: 'factor',
      actorId: c.sub,
      actorUsername: String(c.email ?? c.phone ?? ''),
      traits: { count: codes.length },
    });
    return { codes, created_at: r.rows[0].created_at };
  });

  app.get('/auth/v1/factors/recovery-codes', async (req) => {
    const c = await requireUser(ctx, req);
    const r = await db.query(
      `SELECT count(*)::int AS total, count(*) FILTER (WHERE used_at IS NULL)::int AS remaining, max(created_at) AS created_at
         FROM auth.mfa_recovery_codes WHERE user_id = $1`,
      [c.sub],
    );
    return r.rows[0];
  });

  /** Verify with a recovery code instead of a factor: the session becomes aal2 and the code is spent. */
  app.post('/auth/v1/factors/recovery', async (req) => {
    const c = await requireUser(ctx, req);
    const code = normRecoveryCode(String((req.body as { code?: unknown })?.code ?? ''));
    const lockKey = `mfa:${c.sub}`;
    const wait = sentinel.loginLockedFor(req.ip, lockKey);
    if (wait > 0) throw new ApiError(429, `Too many failed MFA attempts. Try again in ${wait}s.`, 'too_many_attempts');
    const client = await db.pool.connect();
    try {
      await client.query('BEGIN');
      // Codes only count while the user still has a verified factor (removing the last one ends MFA).
      const used =
        code.length === 10
          ? await client.query(
              `UPDATE auth.mfa_recovery_codes SET used_at = now()
                WHERE user_id = $1 AND code_hash = $2 AND used_at IS NULL
                  AND EXISTS (SELECT 1 FROM auth.mfa_factors WHERE user_id = $1 AND status = 'verified')
                RETURNING (SELECT count(*)::int - 1 FROM auth.mfa_recovery_codes
                            WHERE user_id = $1 AND used_at IS NULL) AS remaining`,
              [c.sub, sha256(code)],
            )
          : { rowCount: 0, rows: [] };
      if (!used.rowCount) {
        await client.query('ROLLBACK');
        sentinel.recordLoginFailure(req.ip, lockKey, { method: req.method, path: '/auth/v1/factors/recovery' });
        throw new ApiError(422, 'Invalid or used recovery code', 'mfa_verification_failed');
      }
      const { user, session } = await upgradeSession(client, c, 'mfa/recovery', req);
      // In the same transaction as the code being spent.
      await writeAuthAudit(client, cfg, req, {
        action: 'recovery_code_used',
        logType: 'factor',
        actorId: c.sub,
        actorUsername: user.email ?? user.phone ?? '',
        traits: { remaining: used.rows[0].remaining },
      });
      await client.query('COMMIT');
      sentinel.recordLoginSuccess(lockKey);
      ctx.auth.notices.send(user, 'mfa_recovery_code_used', {});
      return { ...session, recovery_codes_remaining: used.rows[0].remaining };
    } catch (e) {
      await client.query('ROLLBACK').catch(() => {});
      throw e;
    } finally {
      client.release();
    }
  });

  app.post('/auth/v1/factors/:id/verify', async (req) => {
    const c = await requireUser(ctx, req);
    const { id } = req.params as { id: string };
    const body = (req.body ?? {}) as Record<string, unknown>;
    const code = String(body.code ?? '');
    const lockKey = `mfa:${c.sub}`;
    const wait = sentinel.loginLockedFor(req.ip, lockKey);
    if (wait > 0) throw new ApiError(429, `Too many failed MFA attempts. Try again in ${wait}s.`, 'too_many_attempts');

    const client = await db.pool.connect();
    try {
      await client.query('BEGIN');
      const ch = await client.query(
        `SELECT ch.id, ch.expires_at, ch.verified_at, ch.attempts, ch.otp_hash, f.secret_enc, f.last_used_step, f.status,
                f.factor_type, f.phone
           FROM auth.mfa_challenges ch JOIN auth.mfa_factors f ON f.id = ch.factor_id
          WHERE ch.id::text = $1 AND f.id::text = $2 AND f.user_id = $3
          FOR UPDATE OF ch, f`,
        [String(body.challenge_id ?? ''), id, c.sub],
      );
      const row = ch.rows[0];
      if (!row) throw new ApiError(404, 'Challenge not found', 'mfa_challenge_not_found');
      if (row.verified_at || row.expires_at < new Date() || row.attempts >= MAX_CHALLENGE_ATTEMPTS) {
        throw new ApiError(422, 'Challenge has expired; create a new one', 'mfa_challenge_expired');
      }
      let step: number | null = null;
      let valid: boolean;
      if (row.factor_type === 'phone') {
        // Each SMS code belongs to its challenge and works once (the challenge is then verified).
        valid =
          typeof row.otp_hash === 'string' &&
          /^\d{6,10}$/.test(code) &&
          timingSafeEqual(Buffer.from(row.otp_hash, 'hex'), Buffer.from(sha256(code), 'hex'));
      } else {
        step = verifyTotp(box.open(row.secret_enc), code);
        // Reject codes from a time step that was already used (replay of an observed code).
        valid = step !== null && !(row.last_used_step !== null && step <= Number(row.last_used_step));
      }
      // The MFA verification hook sees every attempt and may refuse even a right code.
      const verdict = await ctx.auth.hooks.mfaVerificationAttempt(c.sub, id, row.factor_type, valid);
      if (!valid || verdict.reject) {
        await client.query(`UPDATE auth.mfa_challenges SET attempts = attempts + 1 WHERE id = $1`, [row.id]);
        await client.query('COMMIT');
        sentinel.recordLoginFailure(req.ip, lockKey, { method: req.method, path: '/auth/v1/factors/verify' });
        if (verdict.reject) throw new ApiError(422, verdict.message, 'hook_rejected');
        throw new ApiError(
          422,
          row.factor_type === 'phone' ? 'Invalid code' : 'Invalid TOTP code',
          'mfa_verification_failed',
        );
      }
      await client.query(`UPDATE auth.mfa_challenges SET verified_at = now() WHERE id = $1`, [row.id]);
      await client.query(
        `UPDATE auth.mfa_factors SET status = 'verified', last_used_step = coalesce($2, last_used_step),
                updated_at = now() WHERE id = $1`,
        [id, step],
      );
      // Upgrade this session to aal2: new refresh token in the same session, older ones revoked.
      const { user, session } = await upgradeSession(
        client,
        c,
        row.factor_type === 'phone' ? 'mfa/phone' : 'totp',
        req,
      );
      await client.query('COMMIT');
      sentinel.recordLoginSuccess(lockKey);
      if (row.status === 'unverified')
        ctx.auth.notices.send(user, 'mfa_factor_enrolled', { factorType: row.factor_type });
      return session;
    } catch (e) {
      await client.query('ROLLBACK').catch(() => {});
      throw e;
    } finally {
      client.release();
    }
  });

  app.delete('/auth/v1/factors/:id', async (req, reply) => {
    const c = await requireUser(ctx, req);
    const { id } = req.params as { id: string };
    const f = await db.query(`SELECT status, factor_type FROM auth.mfa_factors WHERE id::text = $1 AND user_id = $2`, [
      id,
      c.sub,
    ]);
    if (!f.rowCount) throw new ApiError(404, 'Factor not found', 'factor_not_found');
    if (f.rows[0].status === 'verified') await requireAal2IfEnrolled(c);
    await db.query(`DELETE FROM auth.mfa_factors WHERE id::text = $1`, [id]);
    await authAudit(ctx, req, {
      action: 'factor_unenrolled',
      logType: 'factor',
      actorId: c.sub,
      actorUsername: String(c.email ?? c.phone ?? ''),
      traits: { factor_id: id, factor_type: f.rows[0].factor_type },
    });
    if (f.rows[0].status === 'verified') {
      const user = await findUserById(db, c.sub);
      if (user) ctx.auth.notices.send(user, 'mfa_factor_unenrolled', { factorType: f.rows[0].factor_type });
      await ctx.auth.risk
        ?.event(c.sub, 'mfa_removed', { factor_type: f.rows[0].factor_type })
        .catch((err: Error) => ctx.log.warn(`risk: ${err.message}`));
    }
    return reply.code(204).send();
  });

  // Support: remove a factor for a user who lost their device.
  app.delete('/auth/v1/admin/users/:id/factors/:factorId', async (req, reply) => {
    const admin = await requireService(ctx, req);
    const { id, factorId } = req.params as { id: string; factorId: string };
    const r = await db.query(
      `DELETE FROM auth.mfa_factors WHERE id::text = $1 AND user_id::text = $2 RETURNING status, factor_type`,
      [factorId, id],
    );
    if (!r.rowCount) throw new ApiError(404, 'Factor not found', 'factor_not_found');
    const user = await findUserById(db, id);
    if (user && r.rows[0].status === 'verified')
      ctx.auth.notices.send(user, 'mfa_factor_unenrolled', { factorType: r.rows[0].factor_type });
    await audit(ctx, req, admin, 'user.mfa.delete', id, { factor_id: factorId });
    return reply.code(204).send();
  });
}
