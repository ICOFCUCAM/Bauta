import { checkAuthLimit, grantLimit } from './rate-limits.js';
import { adminActor, authAudit, userActor, writeAuthAudit } from './audit-trail.js';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { revokeImpersonation } from './admin-security.js';
import type pg from 'pg';
import { audit, claimsFor, requireService, requireUser, type Ctx } from '../context.js';
import { ApiError } from '../rest/query.js';
import type { EmailKind } from './hooks.js';
import { authEmail } from './mailer.js';
import { randomUUID } from 'node:crypto';
import {
  safeRedirect,
  SMS_KINDS,
  TOKEN_KINDS,
  type CreateOptions,
  type Target,
  type TokenKind,
  type TokenPurpose,
  type TokenRow,
} from './otp.js';
import { DUMMY_HASH, hashPassword, needsRehash, passwordCheck, verifyPassword } from './password.js';
import { OAUTH_CLIENT, type AmrEntry } from './session.js';
import { networkOf } from './devices.js';
import { maskPhone, normPhone } from './sms.js';
import {
  findUserByEmail,
  findUserById,
  findUserByPhone,
  isBanned,
  metadata,
  normEmail,
  publicUser,
  sha256,
  type DbLike,
  type UserRow,
} from './users.js';

type Body = Record<string, unknown>;
export type GrantHandler = (req: FastifyRequest, body: Body) => Promise<unknown>;

/** Map API verification types onto stored token kinds. */
const VERIFY_KINDS: Record<string, TokenKind[]> = {
  signup: ['signup'],
  invite: ['invite'],
  recovery: ['recovery'],
  magiclink: ['magiclink'],
  email_change: ['email_change'],
  // "email" verifies whichever sign-in code was sent last (signup, magic link or invite).
  email: ['signup', 'magiclink', 'invite'],
  // SMS codes: sign-up confirmation and sign-in ("sms"), and confirming a new number.
  sms: ['sms'],
  phone_change: ['phone_change'],
};

export function authRoutes(app: FastifyInstance, ctx: Ctx) {
  const { db, sentinel, cfg } = ctx;
  const { sessions, tokens, mailer, sms, grants, hooks } = ctx.auth;
  const reqInfo = (req: FastifyRequest) => ({ method: req.method, path: req.url.split('?')[0] });

  /**
   * Apply session revocations on this server at once. The database records every ended session and
   * notifies all servers (design 11); this closes the gap before that notice arrives here.
   */
  const sessionsEnded = () => ctx.jwt.revoked?.sync().catch(() => {});

  async function tx<T>(fn: (c: pg.PoolClient) => Promise<T>): Promise<T> {
    const c = await db.pool.connect();
    try {
      await c.query('BEGIN');
      const out = await fn(c);
      await c.query('COMMIT');
      return out;
    } catch (e) {
      await c.query('ROLLBACK').catch(() => {});
      throw e;
    } finally {
      c.release();
    }
  }

  /** Create a one-time token and email it. */
  async function sendTokenEmail(
    c: DbLike,
    user: UserRow,
    kind: TokenKind,
    to: string,
    redirectTo?: unknown,
    extra: { purpose?: TokenPurpose; create?: CreateOptions; newEmail?: string } = {},
  ) {
    const redirect = safeRedirect(cfg.auth, redirectTo);
    const { token, code } = await tokens.create(
      c,
      user.id,
      kind,
      { email: to },
      redirect,
      extra.purpose ?? null,
      extra.create,
    );
    // A reauthentication code is typed in by the signed-in user: there's no link to follow.
    const link =
      kind === 'reauthentication'
        ? ''
        : `${cfg.auth.externalUrl}/auth/v1/verify?` +
          new URLSearchParams({ token, type: kind, redirect_to: redirect }).toString();
    const minutes = Math.round(cfg.auth.otpTtlSec / 60);
    const vars = {
      ConfirmationURL: link,
      Token: code,
      TokenHash: token,
      SiteURL: cfg.auth.siteUrl,
      Email: to,
      ...(extra.newEmail && { NewEmail: extra.newEmail }),
      RedirectTo: redirect,
      ExpiresInMinutes: minutes,
    };
    // The send-email hook delivers it instead (design 11); otherwise a saved template, or the built-in email.
    const email = kind as EmailKind;
    if (await hooks.sendEmail({ id: user.id, email: to }, email, vars)) return;
    await mailer.send((await hooks.renderTemplate(email, to, vars)) ?? authEmail(kind, to, link, code, minutes));
  }

  /**
   * Starts an email change: a code to the new address and, with secure email change and a
   * confirmed current address, one to the current address too. Both must be confirmed (design:
   * Supabase's "Secure email change"); `c` must be a transaction so the pair is made together.
   */
  async function startEmailChange(c: DbLike, user: UserRow, email: string, redirectTo?: unknown) {
    const both = cfg.auth.secureEmailChange && !!user.email && !!user.email_confirmed_at && user.email !== email;
    const pairId = both ? randomUUID() : undefined;
    await sendTokenEmail(c, user, 'email_change', email, redirectTo, { create: { pairId }, newEmail: email });
    if (both)
      await sendTokenEmail(c, user, 'email_change', user.email!, redirectTo, {
        purpose: 'current_email',
        create: { pairId },
        newEmail: email,
      });
  }

  /** Refuses email sign-ups, sign-ins, codes and links when the email provider is off. */
  const requireEmailProvider = () => {
    if (!cfg.auth.emailEnabled) throw new ApiError(422, 'Email logins are disabled', 'email_provider_disabled');
  };

  /** The fixed code of a test phone number (AUTH_SMS_TEST_OTP), while test numbers are valid. */
  const testCode = (phone: string) => {
    const t = cfg.auth.sms;
    if (t.testOtpValidUntil && Date.now() > t.testOtpValidUntil) return undefined;
    return t.testOtp[phone];
  };

  /** Create a one-time code and text it, after the SMS-pumping checks. */
  async function sendSmsCode(
    c: DbLike,
    user: UserRow,
    kind: TokenKind,
    phone: string,
    req: FastifyRequest,
    purpose: TokenPurpose = null,
  ) {
    const fixed = testCode(phone);
    if (fixed) {
      // A test number: the fixed code works, no SMS is sent and no SMS limit is spent.
      await tokens.create(c, user.id, kind, { phone }, null, purpose, { code: fixed, noInterval: true });
      return;
    }
    const { code } = await tokens.create(c, user.id, kind, { phone }, null, purpose);
    await sms.reserve(db.pool, phone, req.ip, kind);
    await sms.send({ to: phone, body: sms.message(code), code, kind, userId: user.id });
  }

  /** Full user details: identities, MFA factors and passkeys included. */
  async function userDetails(c: DbLike, user: UserRow) {
    // One at a time: `c` may be a single transaction connection, which can't run queries concurrently.
    const identities = await c.query(
      // identity_id too: supabase-js unlinkIdentity() sends it (BautaBase's id is the same value).
      `SELECT id, id AS identity_id, user_id, provider, email, identity_data, created_at, last_sign_in_at
         FROM auth.identities WHERE user_id = $1`,
      [user.id],
    );
    const factors = await c.query(
      `SELECT id, factor_type, friendly_name, status, created_at, updated_at, phone FROM auth.mfa_factors WHERE user_id = $1`,
      [user.id],
    );
    const passkeys = await c.query(
      `SELECT id, friendly_name, device_type, backed_up, created_at, last_used_at
         FROM auth.passkeys WHERE user_id = $1 ORDER BY created_at`,
      [user.id],
    );
    return publicUser(user, { identities: identities.rows, factors: factors.rows, passkeys: passkeys.rows });
  }

  // ------------------------------------------------------------------ settings

  /** Which sign-in methods are on (Supabase-compatible), so apps can show the right buttons. */
  app.get('/auth/v1/settings', async (req) => {
    await claimsFor(ctx, req);
    return {
      external: {
        email: true,
        phone: sms.enabled,
        anonymous_users: cfg.auth.anonymousEnabled,
        ...Object.fromEntries(Object.keys(cfg.auth.oauth).map((p) => [p, true])),
        saml: cfg.auth.saml.enabled,
        web3_ethereum: cfg.auth.web3.ethereum,
        web3_solana: cfg.auth.web3.solana,
      },
      oauth_server: cfg.auth.oauthServer.enabled
        ? { enabled: true, discovery_url: `${cfg.auth.externalUrl}/auth/v1/.well-known/openid-configuration` }
        : { enabled: false },
      passkeys: { enabled: true, rp_id: cfg.auth.passkeys.rpId },
      mailer_autoconfirm: !cfg.auth.emailConfirm,
      phone_autoconfirm: !cfg.auth.phoneConfirm,
      sms_provider: sms.enabled ? cfg.auth.sms.provider : '',
      mfa: { totp: cfg.auth.mfa.totpEnabled, phone: cfg.auth.mfa.phoneEnabled && sms.enabled },
      security: { secure_password_change: cfg.auth.securePasswordChange },
    };
  });

  // ------------------------------------------------------------------ sign up

  app.post('/auth/v1/signup', async (req) => {
    const caller = await claimsFor(ctx, req); // an API key is required, like every other endpoint
    const body = (req.body ?? {}) as Body;
    await hooks.verifyCaptcha(req, body, caller.role);

    // Anonymous sign-in: no email, phone or password.
    const anonymous = body.email === undefined && body.phone === undefined && body.password === undefined;
    checkAuthLimit(ctx, req, anonymous ? 'anonymous' : 'signIn');
    if (anonymous) {
      if (!cfg.auth.anonymousEnabled) {
        throw new ApiError(422, 'Anonymous sign-ins are disabled', 'anonymous_provider_disabled');
      }
      await hooks.beforeUserCreated({ user_metadata: metadata(body.data) }, 'anonymous');
      return tx(async (c) => {
        const { rows } = await c.query<UserRow>(
          `INSERT INTO auth.users (is_anonymous, user_metadata, last_sign_in_at) VALUES (true, $1, now()) RETURNING *`,
          [metadata(body.data)],
        );
        await writeAuthAudit(c, cfg, req, {
          action: 'user_signedup',
          logType: 'user',
          ...userActor(rows[0]),
          traits: { provider: 'anonymous' },
        });
        return sessions.issue(c, rows[0], { method: 'anonymous', req });
      });
    }

    if (body.phone !== undefined) return phoneSignup(req, body);

    requireEmailProvider();
    const email = normEmail(body.email);
    const problem = await passwordCheck(body.password, email, cfg.auth.password);
    if (problem) throw new ApiError(422, problem, 'weak_password');
    const hash = await hashPassword(body.password as string);
    const confirm = cfg.auth.emailConfirm;
    await hooks.beforeUserCreated({ email, user_metadata: metadata(body.data) }, 'email');
    return tx(async (c) => {
      let user: UserRow;
      try {
        const { rows } = await c.query<UserRow>(
          `INSERT INTO auth.users (email, password_hash, user_metadata, email_confirmed_at, last_sign_in_at)
           VALUES ($1, $2, $3, CASE WHEN $4 THEN NULL ELSE now() END, CASE WHEN $4 THEN NULL ELSE now() END)
           RETURNING *`,
          [email, hash, metadata(body.data), confirm],
        );
        user = rows[0];
      } catch (e) {
        if ((e as { code?: string }).code === '23505') {
          throw new ApiError(422, 'User already registered', 'user_already_exists');
        }
        throw e;
      }
      await writeAuthAudit(c, cfg, req, {
        action: 'user_signedup',
        logType: 'user',
        ...userActor(user),
        traits: { provider: 'email' },
      });
      if (confirm) {
        await sendTokenEmail(c, user, 'signup', email, body.redirect_to);
        // No session until the email is confirmed. Returned (not sent) so the
        // response only goes out after the transaction has committed.
        return { user: publicUser(user), session: null, confirmation_sent_at: new Date() };
      }
      return sessions.issue(c, user, { method: 'password', req });
    });
  });

  /** Phone + password sign-up. With AUTH_PHONE_CONFIRM, the number is confirmed with an SMS code first. */
  async function phoneSignup(req: FastifyRequest, body: Body) {
    sms.requireEnabled();
    const phone = normPhone(body.phone);
    const problem = await passwordCheck(body.password, phone, cfg.auth.password);
    if (problem) throw new ApiError(422, problem, 'weak_password');
    const hash = await hashPassword(body.password as string);
    const confirm = cfg.auth.phoneConfirm;
    await hooks.beforeUserCreated({ phone, user_metadata: metadata(body.data) }, 'phone');
    return tx(async (c) => {
      let user: UserRow;
      try {
        const { rows } = await c.query<UserRow>(
          `INSERT INTO auth.users (phone, password_hash, user_metadata, phone_confirmed_at, last_sign_in_at)
           VALUES ($1, $2, $3, CASE WHEN $4 THEN NULL ELSE now() END, CASE WHEN $4 THEN NULL ELSE now() END)
           RETURNING *`,
          [phone, hash, metadata(body.data), confirm],
        );
        user = rows[0];
      } catch (e) {
        if ((e as { code?: string }).code === '23505') {
          throw new ApiError(422, 'User already registered', 'user_already_exists');
        }
        throw e;
      }
      await writeAuthAudit(c, cfg, req, {
        action: 'user_signedup',
        logType: 'user',
        ...userActor(user),
        traits: { provider: 'phone' },
      });
      if (confirm) {
        await sendSmsCode(c, user, 'sms', phone, req);
        return { user: publicUser(user), session: null, confirmation_sent_at: new Date() };
      }
      return sessions.issue(c, user, { method: 'password', req });
    });
  }

  // ------------------------------------------------------------------ tokens

  grants.set('password', async (req, body) => {
    await hooks.verifyCaptcha(req, body, (await claimsFor(ctx, req)).role);
    const byPhone = body.phone !== undefined && body.email === undefined;
    if (!byPhone) requireEmailProvider();
    const email = byPhone ? normPhone(body.phone) : normEmail(body.email);
    const wait = sentinel.loginLockedFor(req.ip, email);
    if (wait > 0) {
      throw new ApiError(429, `Too many failed sign-in attempts. Try again in ${wait}s.`, 'too_many_attempts');
    }
    if (typeof body.password !== 'string' || body.password.length > 256) {
      throw new ApiError(400, 'Password is required');
    }
    const user = byPhone ? await findUserByPhone(db, email) : await findUserByEmail(db, email);
    const ok = await verifyPassword(body.password, user?.password_hash ?? (await DUMMY_HASH));
    if (user) {
      // The password verification hook sees every attempt and may refuse even a right password.
      const verdict = await hooks.passwordVerificationAttempt(user.id, ok);
      if (verdict.logout) {
        await db.query(`UPDATE auth.refresh_tokens SET revoked = true WHERE user_id = $1 AND NOT revoked`, [user.id]);
        await sessionsEnded();
      }
      if (verdict.reject) {
        sentinel.recordLoginFailure(req.ip, email, reqInfo(req));
        throw new ApiError(400, verdict.message, 'hook_rejected');
      }
    }
    if (!user || !ok) {
      sentinel.recordLoginFailure(req.ip, email, reqInfo(req));
      if (user)
        await ctx.auth.risk
          ?.event(user.id, 'failed_sign_in', { network: networkOf(req.ip) })
          .catch((err: Error) => ctx.log.warn(`risk: ${err.message}`));
      throw new ApiError(400, 'Invalid login credentials', 'invalid_credentials');
    }
    if (isBanned(user)) throw new ApiError(403, 'User is banned', 'user_banned');
    if (byPhone && !user.phone_confirmed_at) throw new ApiError(400, 'Phone not confirmed', 'phone_not_confirmed');
    if (!byPhone && !user.email_confirmed_at) throw new ApiError(400, 'Email not confirmed', 'email_not_confirmed');
    sentinel.recordLoginSuccess(email);
    await db.query(`UPDATE auth.users SET last_sign_in_at = now() WHERE id = $1`, [user.id]);
    // A password imported from Supabase (bcrypt) is rehashed with scrypt now that it is known.
    // Only if unchanged meanwhile, so a password reset in between is never overwritten.
    if (needsRehash(user.password_hash))
      await db.query(
        `UPDATE auth.users SET password_hash = $2, updated_at = now() WHERE id = $1 AND password_hash = $3`,
        [user.id, await hashPassword(body.password), user.password_hash],
      );
    return sessions.issue(db, user, { method: 'password', req });
  });

  grants.set('refresh_token', async (req, body) => {
    if (typeof body.refresh_token !== 'string') throw new ApiError(400, 'refresh_token is required');
    return tx(async (c) => {
      const { rows } = await c.query(`SELECT * FROM auth.refresh_tokens WHERE token_hash = $1 FOR UPDATE`, [
        sha256(body.refresh_token as string),
      ]);
      const tok = rows[0];
      if (!tok || tok.revoked || tok.expires_at < new Date()) {
        throw new ApiError(401, 'Invalid refresh token', 'invalid_refresh_token');
      }
      // A token issued to an OAuth app is refreshed only by that app, at the OAuth token endpoint.
      if ((tok.oauth_client_id ?? null) !== ((body as Record<symbol, unknown>)[OAUTH_CLIENT] ?? null)) {
        throw new ApiError(401, 'Invalid refresh token', 'invalid_refresh_token');
      }
      if (tok.rotated) {
        // A token that was already exchanged is being used again: someone holds a copy.
        // Revoke the whole session so neither the thief nor the victim can continue.
        await c.query(`UPDATE auth.refresh_tokens SET revoked = true WHERE family = $1`, [tok.family]);
        await c.query('COMMIT'); // persist the revocation before failing the request
        await c.query('BEGIN');
        sentinel.record({
          ip: req.ip,
          kind: 'token_reuse',
          category: 'session_hijack',
          severity: 4,
          ...reqInfo(req),
          detail: { user_id: tok.user_id },
        });
        sentinel.addReputation(req.ip, 5, 'refresh token reuse');
        await ctx.auth.risk
          ?.event(tok.user_id, 'token_reuse', { network: networkOf(req.ip) }, tok.family)
          .catch((err: Error) => ctx.log.warn(`risk: ${err.message}`));
        throw new ApiError(401, 'Refresh token reuse detected; session revoked', 'refresh_token_reused');
      }
      // Session limits (Auth settings > Sessions): a fixed lifetime and an inactivity timeout.
      const limits = cfg.auth.sessions;
      if (limits.timeboxSec > 0 || limits.inactivitySec > 0) {
        const started = (
          await c.query(`SELECT min(created_at) AS started FROM auth.refresh_tokens WHERE family = $1`, [tok.family])
        ).rows[0]?.started as Date | undefined;
        const now = Date.now();
        const overTimebox = limits.timeboxSec > 0 && started && now - started.getTime() > limits.timeboxSec * 1000;
        const idle = limits.inactivitySec > 0 && now - new Date(tok.created_at).getTime() > limits.inactivitySec * 1000;
        if (overTimebox || idle) {
          await c.query(`UPDATE auth.refresh_tokens SET revoked = true WHERE family = $1 AND NOT revoked`, [
            tok.family,
          ]);
          await c.query('COMMIT');
          await c.query('BEGIN');
          throw new ApiError(
            401,
            overTimebox ? 'Session reached its maximum lifetime' : 'Session ended after inactivity',
            'session_expired',
          );
        }
      }
      await c.query(`UPDATE auth.refresh_tokens SET rotated = true WHERE id = $1`, [tok.id]);
      const user = await findUserById(c, tok.user_id);
      if (!user || isBanned(user)) throw new ApiError(403, 'User is unavailable', 'user_banned');
      return sessions.issue(c, user, {
        family: tok.family,
        aal: tok.aal,
        amr: tok.amr as AmrEntry[],
        req,
        clientId: tok.oauth_client_id,
        scope: tok.oauth_scope,
      });
    });
  });

  app.post('/auth/v1/token', async (req) => {
    await claimsFor(ctx, req);
    const grant = (req.query as Record<string, string>).grant_type;
    const handler = grants.get(grant);
    if (handler) checkAuthLimit(ctx, req, grantLimit(grant));
    if (!handler) {
      throw new ApiError(
        400,
        `Unsupported grant_type (use ${[...grants.keys()].join(', ')})`,
        'unsupported_grant_type',
      );
    }
    return handler(req, (req.body ?? {}) as Body);
  });

  // ------------------------------------------------------------------ email verification

  /**
   * Account pre-hijacking: someone signs up with another person's email or phone and a password
   * of their choosing, and the account waits unconfirmed. When the real owner later proves the
   * address by magic link, recovery or SMS code, the pre-set password must not keep working:
   * drop it and end every session (the owner can set a password once signed in).
   */
  async function discardUnprovenCredentials(c: DbLike, userId: string) {
    await c.query(`UPDATE auth.users SET password_hash = NULL, updated_at = now() WHERE id = $1`, [userId]);
    await c.query(`UPDATE auth.refresh_tokens SET revoked = true WHERE user_id = $1 AND NOT revoked`, [userId]);
  }

  /** Apply the effect of a verified token and start a session. */
  async function completeVerification(c: DbLike, tok: TokenRow, req: FastifyRequest) {
    let user = await findUserById(c, tok.user_id);
    const before = user;
    if (!user) throw new ApiError(404, 'User not found', 'user_not_found');
    if (isBanned(user)) throw new ApiError(403, 'User is banned', 'user_banned');
    if (tok.kind === 'phone_change') {
      const taken = await findUserByPhone(c, tok.phone!);
      if (taken && taken.id !== user.id) throw new ApiError(422, 'Phone number already in use', 'phone_exists');
      user = (
        await c.query(
          `UPDATE auth.users SET phone = $2, phone_confirmed_at = now(), is_anonymous = false, updated_at = now()
            WHERE id = $1 RETURNING *`,
          [user.id, tok.phone],
        )
      ).rows[0] as UserRow;
    } else if (tok.kind === 'sms') {
      // An SMS sign-in code (not a sign-up confirmation) that first proves the phone.
      if (!user.phone_confirmed_at && tok.purpose === 'signin') await discardUnprovenCredentials(c, user.id);
      user = (
        await c.query(
          `UPDATE auth.users SET phone_confirmed_at = coalesce(phone_confirmed_at, now()), last_sign_in_at = now(),
                  updated_at = now() WHERE id = $1 RETURNING *`,
          [user.id],
        )
      ).rows[0] as UserRow;
    } else if (tok.kind === 'email_change') {
      let newEmail = tok.email!;
      if (tok.pair_id) {
        // Secure email change: the other address must be confirmed too.
        await c.query(`UPDATE auth.one_time_tokens SET confirmed_at = now() WHERE id = $1`, [tok.id]);
        const other = (
          await c.query(
            `SELECT email, confirmed_at, used_at, expires_at <= now() AS expired FROM auth.one_time_tokens
              WHERE pair_id = $1 AND id <> $2`,
            [tok.pair_id, tok.id],
          )
        ).rows[0] as { email: string; confirmed_at: Date | null; used_at: Date | null; expired: boolean } | undefined;
        if (!other || (!other.confirmed_at && (other.used_at || other.expired)))
          throw new ApiError(
            403,
            'The confirmation sent to the other address has expired or was replaced: change the email again',
            'otp_expired',
          );
        if (!other.confirmed_at)
          return { session: null, pending: true as const, redirect: tok.redirect_to, notice: () => {} };
        if (tok.purpose === 'current_email') newEmail = other.email;
      }
      const taken = await findUserByEmail(c, newEmail);
      if (taken && taken.id !== user.id) throw new ApiError(422, 'Email address already in use', 'email_exists');
      user = (
        await c.query(
          `UPDATE auth.users SET email = $2, email_confirmed_at = now(), is_anonymous = false, updated_at = now()
            WHERE id = $1 RETURNING *`,
          [user.id, newEmail],
        )
      ).rows[0] as UserRow;
    } else {
      // A magic link or recovery code that is the first proof of owning this address: whatever
      // password was set before (an unconfirmed sign-up) was set by someone who didn't prove it.
      if (!user.email_confirmed_at && (tok.kind === 'magiclink' || tok.kind === 'recovery'))
        await discardUnprovenCredentials(c, user.id);
      user = (
        await c.query(
          `UPDATE auth.users SET email_confirmed_at = coalesce(email_confirmed_at, now()), last_sign_in_at = now(),
                  updated_at = now() WHERE id = $1 RETURNING *`,
          [user.id],
        )
      ).rows[0] as UserRow;
    }
    const method =
      tok.kind === 'recovery'
        ? 'recovery'
        : tok.kind === 'magiclink' || tok.kind === 'sms'
          ? 'otp'
          : tok.kind === 'phone_change'
            ? 'phone_change'
            : 'email/signup';
    // A security notice, sent once the transaction has committed.
    const notice =
      tok.kind === 'email_change' && before?.email
        ? () => ctx.auth.notices.send(user!, 'email_changed', { oldEmail: before.email })
        : tok.kind === 'phone_change'
          ? () => ctx.auth.notices.send(user!, 'phone_changed', { phone: user!.phone })
          : () => {};
    return {
      session: await sessions.issue(c, user, { method, req }),
      pending: false as const,
      redirect: tok.redirect_to,
      notice,
    };
  }

  const OTHER_HALF =
    'Confirmation accepted. Confirm the link or code sent to the other email address to finish the change.';

  // Code entry (and link tokens posted by apps that intercept the link).
  app.post('/auth/v1/verify', async (req) => {
    checkAuthLimit(ctx, req, 'verify');
    await claimsFor(ctx, req);
    const body = (req.body ?? {}) as Body;
    const kinds = VERIFY_KINDS[String(body.type)];
    if (!kinds) throw new ApiError(400, `type must be one of ${Object.keys(VERIFY_KINDS).join(', ')}`);
    const smsType = kinds.some((k) => SMS_KINDS.includes(k));
    if (smsType !== (body.phone !== undefined)) {
      throw new ApiError(400, smsType ? 'phone is required for this type' : 'phone codes use type sms or phone_change');
    }
    const done = await tx(async (c) => {
      let tok: TokenRow;
      if (
        !smsType &&
        (typeof body.token_hash === 'string' || (typeof body.token === 'string' && body.email === undefined))
      ) {
        tok = await tokens.consumeLink(c, String(body.token_hash ?? body.token), kinds);
      } else {
        const target: Target = smsType ? { phone: normPhone(body.phone) } : { email: normEmail(body.email) };
        const email = target.phone ?? target.email!;
        const wait = sentinel.loginLockedFor(req.ip, email);
        if (wait > 0) throw new ApiError(429, `Too many attempts. Try again in ${wait}s.`, 'too_many_attempts');
        try {
          tok = await tokens.consumeCode(c, target, String(body.token ?? ''), kinds);
        } catch (e) {
          await c.query('COMMIT'); // persist the attempt counter
          await c.query('BEGIN');
          sentinel.recordLoginFailure(req.ip, email, reqInfo(req));
          throw e;
        }
      }
      return completeVerification(c, tok, req);
    });
    done.notice();
    if (done.pending) return { msg: OTHER_HALF };
    return done.session;
  });

  // One-click links in emails: verify, then redirect to the app with the session in the URL fragment.
  app.get('/auth/v1/verify', async (req, reply: FastifyReply) => {
    checkAuthLimit(ctx, req, 'verify');
    const q = req.query as Record<string, string>;
    const fallback = safeRedirect(cfg.auth, q.redirect_to);
    const fail = (code: string, description: string) =>
      reply.redirect(`${fallback}#${new URLSearchParams({ error: code, error_description: description })}`, 303);
    const kinds = VERIFY_KINDS[q.type];
    if (!kinds || !q.token) return fail('invalid_request', 'Missing or invalid token');
    try {
      const done = await tx(async (c) => completeVerification(c, await tokens.consumeLink(c, q.token, kinds), req));
      done.notice();
      const target = safeRedirect(cfg.auth, done.redirect ?? q.redirect_to);
      if (done.pending) return reply.redirect(`${target}#${new URLSearchParams({ message: OTHER_HALF })}`, 303);
      const session = done.session;
      const fragment = new URLSearchParams({
        access_token: session.access_token,
        refresh_token: session.refresh_token,
        expires_in: String(session.expires_in),
        expires_at: String(session.expires_at),
        token_type: 'bearer',
        type: q.type,
      });
      return reply.redirect(`${target}#${fragment}`, 303);
    } catch (e) {
      return fail((e as ApiError).code ?? 'server_error', (e as Error).message);
    }
  });

  // ------------------------------------------------------------------ passwordless & recovery

  // These never reveal whether an account exists.
  app.post('/auth/v1/recover', async (req) => {
    const caller = await claimsFor(ctx, req);
    const body = (req.body ?? {}) as Body;
    await hooks.verifyCaptcha(req, body, caller.role);
    requireEmailProvider();
    const email = normEmail(body.email);
    const user = await findUserByEmail(db, email);
    if (user && !isBanned(user)) {
      await sendTokenEmail(db, user, 'recovery', email, body.redirect_to).catch(swallowRateLimit);
      await authAudit(ctx, req, { action: 'user_recovery_requested', logType: 'user', ...userActor(user) });
    }
    return {};
  });

  app.post('/auth/v1/otp', async (req) => {
    const caller = await claimsFor(ctx, req);
    const body = (req.body ?? {}) as Body;
    await hooks.verifyCaptcha(req, body, caller.role);
    if (body.phone !== undefined) {
      sms.requireEnabled();
      if (body.channel !== undefined && body.channel !== 'sms') throw new ApiError(400, 'channel must be sms');
      const phone = normPhone(body.phone);
      await tx(async (c) => {
        let user = await findUserByPhone(c, phone);
        if (!user && body.create_user !== false) {
          await hooks.beforeUserCreated({ phone, user_metadata: metadata(body.data) }, 'phone_otp');
          user = (
            await c.query(`INSERT INTO auth.users (phone, user_metadata) VALUES ($1, $2) RETURNING *`, [
              phone,
              metadata(body.data),
            ])
          ).rows[0] as UserRow;
        }
        if (user && !isBanned(user)) await sendSmsCode(c, user, 'sms', phone, req, 'signin');
      }).catch((e) => {
        // When accounts aren't auto-created, the per-number limit would reveal which numbers have one.
        if (body.create_user === false && e instanceof ApiError && e.code === 'over_sms_send_rate_limit') return;
        throw e;
      });
      return {};
    }
    requireEmailProvider();
    const email = normEmail(body.email);
    await tx(async (c) => {
      let user = await findUserByEmail(c, email);
      if (!user && body.create_user !== false) {
        await hooks.beforeUserCreated({ email, user_metadata: metadata(body.data) }, 'email_otp');
        user = (
          await c.query(`INSERT INTO auth.users (email, user_metadata) VALUES ($1, $2) RETURNING *`, [
            email,
            metadata(body.data),
          ])
        ).rows[0] as UserRow;
      }
      if (user && !isBanned(user)) await sendTokenEmail(c, user, 'magiclink', email, body.redirect_to);
    }).catch(swallowRateLimit);
    return {};
  });

  app.post('/auth/v1/resend', async (req) => {
    await claimsFor(ctx, req);
    const body = (req.body ?? {}) as Body;
    const type = String(body.type);
    if (type === 'sms' || type === 'phone_change') {
      sms.requireEnabled();
      const phone = normPhone(body.phone);
      await tx(async (c) => {
        if (type === 'sms') {
          const user = await findUserByPhone(c, phone);
          if (user && !user.phone_confirmed_at && !isBanned(user)) await sendSmsCode(c, user, 'sms', phone, req);
        } else {
          const pending = await c.query(
            // Only a change still pending (an unused, unexpired code): never one the user abandoned
            // or replaced, which anyone could otherwise revive for that number.
            `SELECT user_id FROM auth.one_time_tokens WHERE phone = $1 AND kind = 'phone_change'
                AND used_at IS NULL AND expires_at > now() ORDER BY created_at DESC LIMIT 1`,
            [phone],
          );
          const user = pending.rows[0] && (await findUserById(c, pending.rows[0].user_id));
          if (user) await sendSmsCode(c, user, 'phone_change', phone, req);
        }
      }).catch(swallowRateLimit); // a per-user limit would reveal that the account exists
      return {};
    }
    if (type !== 'signup' && type !== 'email_change') {
      throw new ApiError(400, 'type must be signup, email_change, sms or phone_change');
    }
    if (type === 'signup') requireEmailProvider();
    const email = normEmail(body.email);
    if (type === 'signup') {
      const user = await findUserByEmail(db, email);
      if (user && !user.email_confirmed_at)
        await sendTokenEmail(db, user, 'signup', email, body.redirect_to).catch(swallowRateLimit);
    } else {
      // Either address of a pending change: send the change again (both halves, with secure email change).
      const pending = await db.query<{ user_id: string; email: string; purpose: TokenPurpose; other: string | null }>(
        `SELECT t.user_id, t.email, t.purpose,
                (SELECT o.email FROM auth.one_time_tokens o WHERE o.pair_id = t.pair_id AND o.id <> t.id) AS other
           FROM auth.one_time_tokens t WHERE t.email = $1 AND t.kind = 'email_change'
            AND t.used_at IS NULL AND t.expires_at > now() ORDER BY t.created_at DESC LIMIT 1`,
        [email],
      );
      const p = pending.rows[0];
      const user = p && (await findUserById(db, p.user_id));
      const newEmail = p?.purpose === 'current_email' ? p.other : p?.email;
      if (user && newEmail)
        await tx((c) => startEmailChange(c, user, newEmail, body.redirect_to)).catch(swallowRateLimit);
    }
    return {};
  });

  // ------------------------------------------------------------------ current user

  app.get('/auth/v1/user', async (req) => {
    const c = await requireUser(ctx, req);
    const user = await findUserById(db, c.sub);
    if (!user) throw new ApiError(404, 'User not found', 'user_not_found');
    return userDetails(db, user);
  });

  /**
   * Reauthentication: a code sent to the signed-in user's email (or phone), required with a password
   * change when AUTH_SECURE_PASSWORD_CHANGE is on and the user last signed in over 24 hours ago.
   */
  app.post('/auth/v1/reauthenticate', async (req) => {
    const c = await requireUser(ctx, req);
    const user = await findUserById(db, c.sub);
    if (!user) throw new ApiError(404, 'User not found', 'user_not_found');
    if (user.email) await sendTokenEmail(db, user, 'reauthentication', user.email);
    else if (user.phone) {
      sms.requireEnabled();
      await sendSmsCode(db, user, 'reauthentication', user.phone, req);
    } else throw new ApiError(422, 'Reauthentication needs an email or phone number', 'reauthentication_not_possible');
    return {};
  });

  app.put('/auth/v1/user', async (req) => {
    const c = await requireUser(ctx, req);
    const body = (req.body ?? {}) as Body;
    let before: UserRow | undefined;
    // Adaptive MFA: with enough session risk, changing the email, phone or password needs aal2 (or,
    // without a factor, what AUTH_RISK_NO_FACTOR_ACTION says; a reauthentication code is used once).
    let reauthenticated = false;
    const risk = ctx.auth.risk;
    if (risk?.on) {
      const changes = (k: 'email' | 'phone') =>
        body[k] !== undefined && String(body[k]).trim().toLowerCase() !== String(c[k] ?? '').toLowerCase();
      if (changes('email') || changes('phone'))
        reauthenticated = (await risk.sensitive(req, c, 'email_change', { nonce: body.nonce })).reauthenticated;
      if (body.password !== undefined && !reauthenticated)
        reauthenticated = (await risk.sensitive(req, c, 'password_change', { nonce: body.nonce })).reauthenticated;
    }
    const result = await tx(async (cl) => {
      const user = await findUserById(cl, c.sub);
      if (!user) throw new ApiError(404, 'User not found');
      before = user;
      const sets: string[] = [];
      const vals: unknown[] = [user.id];
      const set = (sql: string, v: unknown) => {
        vals.push(v);
        sets.push(sql.replace('?', `$${vals.length}`));
      };
      let emailChangeSent = false;
      let phoneChangeSent = false;

      if (body.phone !== undefined) {
        const phone = normPhone(body.phone);
        if (phone !== user.phone) {
          sms.requireEnabled();
          const taken = await findUserByPhone(cl, phone);
          if (taken) throw new ApiError(422, 'Phone number already in use', 'phone_exists');
          // Always confirmed by SMS: a number is only attached to an account once its owner proves it.
          await sendSmsCode(cl, user, 'phone_change', phone, req);
          phoneChangeSent = true;
        }
      }

      if (body.email !== undefined) {
        const email = normEmail(body.email);
        if (email !== user.email) {
          const taken = await findUserByEmail(cl, email);
          if (taken) throw new ApiError(422, 'Email address already in use', 'email_exists');
          if (cfg.auth.emailConfirm) {
            await startEmailChange(cl, user, email, body.redirect_to);
            emailChangeSent = true;
          } else {
            set('email = ?', email);
            sets.push('email_confirmed_at = now()', 'is_anonymous = false');
          }
        }
      }
      if (body.password !== undefined) {
        const email = (body.email as string | undefined) ?? user.email ?? user.phone;
        if (!email) {
          throw new ApiError(422, 'Set an email or phone number before setting a password', 'email_required');
        }
        const problem = await passwordCheck(body.password, email, cfg.auth.password);
        if (problem) throw new ApiError(422, problem, 'weak_password');
        if (reauthenticated) {
          // The reauthentication code was checked (and used) by the risk check above.
        } else if (body.nonce !== undefined) {
          // The reauthentication code proves the person changing the password holds the account.
          const target: Target = user.email ? { email: user.email } : { phone: user.phone! };
          try {
            const tok = await tokens.consumeCode(cl, target, String(body.nonce), ['reauthentication']);
            if (tok.user_id !== user.id) throw new Error('not this user');
          } catch {
            throw new ApiError(400, 'Reauthentication code is invalid or has expired', 'reauthentication_not_valid');
          }
        } else if (cfg.auth.securePasswordChange && user.password_hash) {
          const amr = (c.amr as AmrEntry[] | undefined) ?? [];
          const last = Math.max(0, ...amr.map((a) => Number(a.timestamp) || 0));
          if (Date.now() / 1000 - last > 86_400)
            throw new ApiError(
              400,
              'Changing the password needs reauthentication: request a code, then send it as nonce',
              'reauthentication_needed',
            );
        }
        set('password_hash = ?', await hashPassword(body.password as string));
      }
      if (body.data !== undefined) set('user_metadata = ?', { ...user.user_metadata, ...metadata(body.data) });

      let updated = user;
      if (sets.length) {
        updated = (
          await cl.query(`UPDATE auth.users SET ${sets.join(', ')}, updated_at = now() WHERE id = $1 RETURNING *`, vals)
        ).rows[0];
      }
      if (body.password !== undefined) {
        // A password change signs out every other session.
        await cl.query(`UPDATE auth.refresh_tokens SET revoked = true WHERE user_id = $1 AND family <> $2`, [
          user.id,
          c.session_id ?? null,
        ]);
      }
      return {
        ...(await userDetails(cl, updated)),
        ...(emailChangeSent && { email_change_sent_at: new Date() }),
        ...(phoneChangeSent && { phone_change_sent_at: new Date() }),
      };
    });
    if (before) {
      await authAudit(ctx, req, {
        action: body.password !== undefined ? 'user_updated_password' : 'user_modified',
        logType: 'user',
        ...userActor(before),
        traits: {
          fields: ['email', 'phone', 'password', 'data'].filter(
            (k) => (body as Record<string, unknown>)[k] !== undefined,
          ),
        },
      });
      const after = { id: before.id, email: (result.email as string | null) ?? null };
      if (body.password !== undefined) {
        ctx.auth.notices.send(after, 'password_changed');
        // A password reset forced by containment is done.
        await risk?.passwordChanged(before.id).catch((err: Error) => ctx.log.warn(`risk: ${err.message}`));
      }
      if (before.email && after.email && after.email !== before.email)
        ctx.auth.notices.send(after, 'email_changed', { oldEmail: before.email });
    }
    return result;
  });

  app.post('/auth/v1/logout', async (req, reply) => {
    const c = await requireUser(ctx, req);
    const scope = (req.query as Record<string, string>).scope ?? 'local';
    // Acting as a user: signing out ends the impersonation, and never the user's own sessions.
    const imp = (c as { impersonation?: { id: string } }).impersonation;
    if (imp) {
      if (scope !== 'local')
        throw new ApiError(
          403,
          "Acting as a user can't sign the user out of their own sessions",
          'impersonation_scope',
        );
      await db.query(`UPDATE auth.impersonations SET ended_at = now() WHERE id::text = $1 AND ended_at IS NULL`, [
        imp.id,
      ]);
      await revokeImpersonation(ctx, imp.id, c.sub);
      return reply.code(204).send();
    }
    if (scope === 'global') {
      await db.query(`UPDATE auth.refresh_tokens SET revoked = true WHERE user_id = $1`, [c.sub]);
    } else if (scope === 'others') {
      await db.query(`UPDATE auth.refresh_tokens SET revoked = true WHERE user_id = $1 AND family <> $2`, [
        c.sub,
        c.session_id ?? null,
      ]);
    } else {
      await db.query(`UPDATE auth.refresh_tokens SET revoked = true WHERE family = $1`, [c.session_id ?? null]);
    }
    await authAudit(ctx, req, {
      action: 'logout',
      logType: 'account',
      actorId: c.sub,
      actorUsername: String(c.email ?? c.phone ?? ''),
      traits: { scope },
    });
    await sessionsEnded();
    return reply.code(204).send();
  });

  // ------------------------------------------------------------------ sessions

  app.get('/auth/v1/sessions', async (req) => {
    const c = await requireUser(ctx, req);
    const { rows } = await db.query(
      `SELECT family AS id, min(created_at) AS created_at, max(created_at) AS refreshed_at,
              (array_agg(user_agent ORDER BY id DESC))[1] AS user_agent,
              (array_agg(ip ORDER BY id DESC))[1] AS ip,
              (array_agg(aal ORDER BY id DESC))[1] AS aal,
              max(expires_at) AS expires_at
         FROM auth.refresh_tokens
        WHERE user_id = $1
        GROUP BY family
       HAVING bool_and(NOT revoked) AND max(expires_at) > now()
        ORDER BY max(created_at) DESC`,
      [c.sub],
    );
    return rows.map((r) => ({ ...r, current: r.id === c.session_id }));
  });

  app.delete('/auth/v1/sessions/:id', async (req, reply) => {
    const c = await requireUser(ctx, req);
    const { id } = req.params as { id: string };
    const r = await db.query(`UPDATE auth.refresh_tokens SET revoked = true WHERE user_id = $1 AND family::text = $2`, [
      c.sub,
      id,
    ]);
    if (!r.rowCount) throw new ApiError(404, 'Session not found', 'session_not_found');
    await sessionsEnded();
    return reply.code(204).send();
  });

  // ---------------------------------------------------------------- admin (service_role)

  app.get('/auth/v1/admin/users', async (req) => {
    await requireService(ctx, req);
    const q = req.query as Record<string, string>;
    const perPage = Math.min(Math.max(Number(q.per_page) || 50, 1), 1000);
    const page = Math.max(Number(q.page) || 1, 1);
    // filter (as in Supabase Auth): part of an email or phone, or the start of an id; across all
    // users, not just one page.
    const filter = typeof q.filter === 'string' ? q.filter.trim().slice(0, 200) : '';
    const like = `%${filter.replace(/[\\%_]/g, (m) => `\\${m}`)}%`;
    const { rows } = await db.query<UserRow>(
      filter
        ? `SELECT * FROM auth.users WHERE email ILIKE $3 OR phone LIKE $3 OR id::text LIKE $4
            ORDER BY created_at LIMIT $1 OFFSET $2`
        : `SELECT * FROM auth.users ORDER BY created_at LIMIT $1 OFFSET $2`,
      filter ? [perPage, (page - 1) * perPage, like, like.slice(1)] : [perPage, (page - 1) * perPage],
    );
    return { users: rows.map((u) => publicUser(u)) };
  });

  app.get('/auth/v1/admin/users/:id', async (req) => {
    await requireService(ctx, req);
    const user = await findUserById(db, (req.params as { id: string }).id);
    if (!user) throw new ApiError(404, 'User not found', 'user_not_found');
    return userDetails(db, user);
  });

  app.post('/auth/v1/admin/users', async (req) => {
    const admin = await requireService(ctx, req);
    const body = (req.body ?? {}) as Body;
    if (body.email === undefined && body.phone === undefined) throw new ApiError(400, 'email or phone is required');
    const email = body.email === undefined ? null : normEmail(body.email);
    const phone = body.phone === undefined ? null : normPhone(body.phone);
    let hash: string | null = null;
    if (body.password !== undefined) {
      const problem = await passwordCheck(body.password, (email ?? phone)!, cfg.auth.password);
      if (problem) throw new ApiError(422, problem, 'weak_password');
      hash = await hashPassword(body.password as string);
    }
    const { rows } = await db
      .query<UserRow>(
        `INSERT INTO auth.users (email, phone, password_hash, user_metadata, app_metadata, email_confirmed_at, phone_confirmed_at)
         VALUES ($1, $2, $3, $4, $5, CASE WHEN $1::text IS NOT NULL AND $6 THEN now() END,
                 CASE WHEN $2::text IS NOT NULL AND $7 THEN now() END) RETURNING *`,
        [
          email,
          phone,
          hash,
          metadata(body.user_metadata),
          metadata(body.app_metadata),
          body.email_confirm !== false,
          body.phone_confirm !== false,
        ],
      )
      .catch((e) => {
        if (e.code === '23505') throw new ApiError(422, 'User already registered', 'user_already_exists');
        throw e;
      });
    await audit(ctx, req, admin, 'user.create', rows[0].id, { email, phone: phone && maskPhone(phone) });
    await authAudit(ctx, req, {
      action: 'user_signedup',
      logType: 'team',
      ...adminActor(admin),
      traits: { user_id: rows[0].id, user_email: rows[0].email ?? null, provider: 'admin' },
    });
    return publicUser(rows[0]);
  });

  app.post('/auth/v1/invite', async (req) => {
    const admin = await requireService(ctx, req);
    const body = (req.body ?? {}) as Body;
    const email = normEmail(body.email);
    const user = await tx(async (c) => {
      if (await findUserByEmail(c, email)) throw new ApiError(422, 'User already registered', 'user_already_exists');
      const u = (
        await c.query(`INSERT INTO auth.users (email, user_metadata, invited_at) VALUES ($1, $2, now()) RETURNING *`, [
          email,
          metadata(body.data),
        ])
      ).rows[0] as UserRow;
      await sendTokenEmail(c, u, 'invite', email, body.redirect_to);
      return u;
    });
    await audit(ctx, req, admin, 'user.invite', user.id, { email });
    await authAudit(ctx, req, {
      action: 'user_invited',
      logType: 'team',
      ...adminActor(admin),
      traits: { user_id: user.id, user_email: email },
    });
    return publicUser(user);
  });

  // Create an email link without sending it (for custom email delivery).
  app.post('/auth/v1/admin/generate_link', async (req) => {
    const admin = await requireService(ctx, req);
    const body = (req.body ?? {}) as Body;
    const type = String(body.type) as TokenKind;
    if (!TOKEN_KINDS.includes(type)) throw new ApiError(400, `type must be one of ${TOKEN_KINDS.join(', ')}`);
    const email = normEmail(body.email);
    const target = type === 'email_change' ? normEmail(body.new_email) : email;
    const result = await tx(async (c) => {
      let user = await findUserByEmail(c, email);
      if (!user && (type === 'invite' || type === 'magiclink' || type === 'signup')) {
        user = (
          await c.query(
            `INSERT INTO auth.users (email, invited_at) VALUES ($1, CASE WHEN $2 THEN now() END) RETURNING *`,
            [email, type === 'invite'],
          )
        ).rows[0] as UserRow;
      }
      if (!user) throw new ApiError(404, 'User not found', 'user_not_found');
      const redirect = safeRedirect(cfg.auth, body.redirect_to);
      const { token, code } = await tokens.create(c, user.id, type, { email: target }, redirect);
      const action_link =
        `${cfg.auth.externalUrl}/auth/v1/verify?` + new URLSearchParams({ token, type, redirect_to: redirect });
      return { user: publicUser(user), action_link, email_otp: code, verification_type: type };
    });
    await audit(ctx, req, admin, 'user.generate_link', result.user.id, { type });
    return result;
  });

  app.put('/auth/v1/admin/users/:id', async (req) => {
    const admin = await requireService(ctx, req);
    const { id } = req.params as { id: string };
    const body = (req.body ?? {}) as Body;
    const sets: string[] = [];
    const vals: unknown[] = [id];
    if (body.app_metadata !== undefined) {
      vals.push(metadata(body.app_metadata));
      sets.push(`app_metadata = $${vals.length}`);
    }
    if (body.user_metadata !== undefined) {
      vals.push(metadata(body.user_metadata));
      sets.push(`user_metadata = $${vals.length}`);
    }
    if (body.email_confirm === true) sets.push('email_confirmed_at = coalesce(email_confirmed_at, now())');
    if (body.phone !== undefined) {
      vals.push(body.phone === null ? null : normPhone(body.phone));
      sets.push(
        `phone = $${vals.length}`,
        `phone_confirmed_at = CASE WHEN $${vals.length}::text IS NULL THEN NULL END`,
      );
    }
    if (body.phone_confirm === true) sets.push('phone_confirmed_at = CASE WHEN phone IS NOT NULL THEN now() END');
    if (body.ban_duration !== undefined) {
      const secs = body.ban_duration === 'none' ? null : Number(body.ban_duration);
      if (secs !== null && (!Number.isFinite(secs) || secs < 0)) {
        throw new ApiError(400, 'ban_duration must be seconds or "none"');
      }
      vals.push(secs);
      sets.push(
        `banned_until = CASE WHEN $${vals.length}::int IS NULL THEN NULL ELSE now() + make_interval(secs => $${vals.length}::int) END`,
      );
    }
    if (sets.length === 0) throw new ApiError(400, 'Nothing to update');
    const { rows } = await db.query<UserRow>(
      `UPDATE auth.users SET ${sets.join(', ')}, updated_at = now() WHERE id = $1 RETURNING *`,
      vals,
    );
    if (!rows[0]) throw new ApiError(404, 'User not found');
    // Only when the user is banned now: an expired ban leaves banned_until set, and any later edit
    // (metadata only, even) used to sign the user out everywhere.
    if (isBanned(rows[0])) {
      await db.query(`UPDATE auth.refresh_tokens SET revoked = true WHERE user_id = $1`, [id]);
      await sessionsEnded();
    }
    const action =
      body.ban_duration === undefined ? 'user.update' : body.ban_duration === 'none' ? 'user.unban' : 'user.ban';
    await audit(ctx, req, admin, action, id, {
      fields: Object.keys(body).filter((k) =>
        ['app_metadata', 'user_metadata', 'ban_duration', 'email_confirm', 'phone', 'phone_confirm'].includes(k),
      ),
      ...(body.ban_duration !== undefined && { ban_duration: body.ban_duration }),
    });
    await authAudit(ctx, req, {
      action: action === 'user.update' ? 'user_modified' : action === 'user.ban' ? 'user_banned' : 'user_unbanned',
      logType: 'team',
      ...adminActor(admin),
      traits: { user_id: id, user_email: rows[0].email ?? null },
    });
    return publicUser(rows[0]);
  });

  app.delete('/auth/v1/admin/users/:id', async (req, reply) => {
    const admin = await requireService(ctx, req);
    const { id } = req.params as { id: string };
    const r = await db.query<{ email: string }>(`DELETE FROM auth.users WHERE id = $1 RETURNING email`, [id]);
    if (!r.rowCount) throw new ApiError(404, 'User not found');
    await sessionsEnded();
    await audit(ctx, req, admin, 'user.delete', id, { email: r.rows[0].email });
    await authAudit(ctx, req, {
      action: 'user_deleted',
      logType: 'team',
      ...adminActor(admin),
      traits: { user_id: id, user_email: r.rows[0].email ?? null },
    });
    return reply.code(204).send();
  });
}

/**
 * Endpoints that must not reveal whether an account exists also hide the
 * per-user rate limit (which would otherwise confirm the account exists).
 */
function swallowRateLimit(e: unknown) {
  if (e instanceof ApiError && e.code === 'over_email_send_rate_limit') return;
  throw e;
}
