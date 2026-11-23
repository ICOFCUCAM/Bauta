import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type pg from 'pg';
import { audit, claimsFor, requireService, requireUser, type Ctx } from '../context.js';
import { ApiError } from '../rest/query.js';
import { authEmail } from './mailer.js';
import { safeRedirect, TOKEN_KINDS, type TokenKind, type TokenRow } from './otp.js';
import { DUMMY_HASH, hashPassword, passwordProblem, verifyPassword } from './password.js';
import type { AmrEntry } from './session.js';
import {
  findUserByEmail,
  findUserById,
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
};

export function authRoutes(app: FastifyInstance, ctx: Ctx) {
  const { db, sentinel, cfg } = ctx;
  const { sessions, tokens, mailer, grants } = ctx.auth;
  const reqInfo = (req: FastifyRequest) => ({ method: req.method, path: req.url.split('?')[0] });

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
  async function sendTokenEmail(c: DbLike, user: UserRow, kind: TokenKind, to: string, redirectTo?: unknown) {
    const redirect = safeRedirect(cfg.auth, redirectTo);
    const { token, code } = await tokens.create(c, user.id, kind, to, redirect);
    const link =
      `${cfg.auth.externalUrl}/auth/v1/verify?` +
      new URLSearchParams({ token, type: kind, redirect_to: redirect }).toString();
    await mailer.send(authEmail(kind, to, link, code, Math.round(cfg.auth.otpTtlSec / 60)));
  }

  /** Full user details: identities and MFA factors included. */
  async function userDetails(c: DbLike, user: UserRow) {
    const [identities, factors] = await Promise.all([
      c.query(
        `SELECT id, provider, email, identity_data, created_at, last_sign_in_at FROM auth.identities WHERE user_id = $1`,
        [user.id],
      ),
      c.query(
        `SELECT id, factor_type, friendly_name, status, created_at, updated_at FROM auth.mfa_factors WHERE user_id = $1`,
        [user.id],
      ),
    ]);
    return publicUser(user, { identities: identities.rows, factors: factors.rows });
  }

  // ------------------------------------------------------------------ sign up

  app.post('/auth/v1/signup', async (req) => {
    await claimsFor(ctx, req); // an API key is required, like every other endpoint
    const body = (req.body ?? {}) as Body;

    // Anonymous sign-in: no email, no password.
    if (body.email === undefined && body.password === undefined) {
      if (!cfg.auth.anonymousEnabled) {
        throw new ApiError(422, 'Anonymous sign-ins are disabled', 'anonymous_provider_disabled');
      }
      return tx(async (c) => {
        const { rows } = await c.query<UserRow>(
          `INSERT INTO auth.users (is_anonymous, user_metadata, last_sign_in_at) VALUES (true, $1, now()) RETURNING *`,
          [metadata(body.data)],
        );
        return sessions.issue(c, rows[0], { method: 'anonymous', req });
      });
    }

    const email = normEmail(body.email);
    const problem = passwordProblem(body.password, email);
    if (problem) throw new ApiError(422, problem, 'weak_password');
    const hash = await hashPassword(body.password as string);
    const confirm = cfg.auth.emailConfirm;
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
      if (confirm) {
        await sendTokenEmail(c, user, 'signup', email, body.redirect_to);
        // No session until the email is confirmed. Returned (not sent) so the
        // response only goes out after the transaction has committed.
        return { user: publicUser(user), session: null, confirmation_sent_at: new Date() };
      }
      return sessions.issue(c, user, { method: 'password', req });
    });
  });

  // ------------------------------------------------------------------ tokens

  grants.set('password', async (req, body) => {
    const email = normEmail(body.email);
    const wait = sentinel.loginLockedFor(req.ip, email);
    if (wait > 0) {
      throw new ApiError(429, `Too many failed sign-in attempts. Try again in ${wait}s.`, 'too_many_attempts');
    }
    if (typeof body.password !== 'string' || body.password.length > 256) {
      throw new ApiError(400, 'Password is required');
    }
    const user = await findUserByEmail(db, email);
    const ok = await verifyPassword(body.password, user?.password_hash ?? (await DUMMY_HASH));
    if (!user || !ok) {
      sentinel.recordLoginFailure(req.ip, email, reqInfo(req));
      throw new ApiError(400, 'Invalid login credentials', 'invalid_credentials');
    }
    if (isBanned(user)) throw new ApiError(403, 'User is banned', 'user_banned');
    if (!user.email_confirmed_at) throw new ApiError(400, 'Email not confirmed', 'email_not_confirmed');
    sentinel.recordLoginSuccess(email);
    await db.query(`UPDATE auth.users SET last_sign_in_at = now() WHERE id = $1`, [user.id]);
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
        throw new ApiError(401, 'Refresh token reuse detected; session revoked', 'refresh_token_reused');
      }
      await c.query(`UPDATE auth.refresh_tokens SET rotated = true WHERE id = $1`, [tok.id]);
      const user = await findUserById(c, tok.user_id);
      if (!user || isBanned(user)) throw new ApiError(403, 'User is unavailable', 'user_banned');
      return sessions.issue(c, user, { family: tok.family, aal: tok.aal, amr: tok.amr as AmrEntry[], req });
    });
  });

  app.post('/auth/v1/token', async (req) => {
    await claimsFor(ctx, req);
    const grant = (req.query as Record<string, string>).grant_type;
    const handler = grants.get(grant);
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

  /** Apply the effect of a verified token and start a session. */
  async function completeVerification(c: DbLike, tok: TokenRow, req: FastifyRequest) {
    let user = await findUserById(c, tok.user_id);
    if (!user) throw new ApiError(404, 'User not found', 'user_not_found');
    if (isBanned(user)) throw new ApiError(403, 'User is banned', 'user_banned');
    if (tok.kind === 'email_change') {
      const taken = await findUserByEmail(c, tok.email);
      if (taken && taken.id !== user.id) throw new ApiError(422, 'Email address already in use', 'email_exists');
      user = (
        await c.query(
          `UPDATE auth.users SET email = $2, email_confirmed_at = now(), is_anonymous = false, updated_at = now()
            WHERE id = $1 RETURNING *`,
          [user.id, tok.email],
        )
      ).rows[0] as UserRow;
    } else {
      user = (
        await c.query(
          `UPDATE auth.users SET email_confirmed_at = coalesce(email_confirmed_at, now()), last_sign_in_at = now(),
                  updated_at = now() WHERE id = $1 RETURNING *`,
          [user.id],
        )
      ).rows[0] as UserRow;
    }
    const method = tok.kind === 'recovery' ? 'recovery' : tok.kind === 'magiclink' ? 'otp' : 'email/signup';
    return { session: await sessions.issue(c, user, { method, req }), redirect: tok.redirect_to };
  }

  // Code entry (and link tokens posted by apps that intercept the link).
  app.post('/auth/v1/verify', async (req) => {
    await claimsFor(ctx, req);
    const body = (req.body ?? {}) as Body;
    const kinds = VERIFY_KINDS[String(body.type)];
    if (!kinds) throw new ApiError(400, `type must be one of ${Object.keys(VERIFY_KINDS).join(', ')}`);
    return tx(async (c) => {
      let tok: TokenRow;
      if (typeof body.token_hash === 'string' || (typeof body.token === 'string' && body.email === undefined)) {
        tok = await tokens.consumeLink(c, String(body.token_hash ?? body.token), kinds);
      } else {
        const email = normEmail(body.email);
        const wait = sentinel.loginLockedFor(req.ip, email);
        if (wait > 0) throw new ApiError(429, `Too many attempts. Try again in ${wait}s.`, 'too_many_attempts');
        try {
          tok = await tokens.consumeCode(c, email, String(body.token ?? ''), kinds);
        } catch (e) {
          await c.query('COMMIT'); // persist the attempt counter
          await c.query('BEGIN');
          sentinel.recordLoginFailure(req.ip, email, reqInfo(req));
          throw e;
        }
      }
      return (await completeVerification(c, tok, req)).session;
    });
  });

  // One-click links in emails: verify, then redirect to the app with the session in the URL fragment.
  app.get('/auth/v1/verify', async (req, reply: FastifyReply) => {
    const q = req.query as Record<string, string>;
    const fallback = safeRedirect(cfg.auth, q.redirect_to);
    const fail = (code: string, description: string) =>
      reply.redirect(`${fallback}#${new URLSearchParams({ error: code, error_description: description })}`, 303);
    const kinds = VERIFY_KINDS[q.type];
    if (!kinds || !q.token) return fail('invalid_request', 'Missing or invalid token');
    try {
      const { session, redirect } = await tx(async (c) =>
        completeVerification(c, await tokens.consumeLink(c, q.token, kinds), req),
      );
      const target = safeRedirect(cfg.auth, redirect ?? q.redirect_to);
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
    await claimsFor(ctx, req);
    const body = (req.body ?? {}) as Body;
    const email = normEmail(body.email);
    const user = await findUserByEmail(db, email);
    if (user && !isBanned(user)) {
      await sendTokenEmail(db, user, 'recovery', email, body.redirect_to).catch(swallowRateLimit);
    }
    return {};
  });

  app.post('/auth/v1/otp', async (req) => {
    await claimsFor(ctx, req);
    const body = (req.body ?? {}) as Body;
    const email = normEmail(body.email);
    await tx(async (c) => {
      let user = await findUserByEmail(c, email);
      if (!user && body.create_user !== false) {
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
    const email = normEmail(body.email);
    const type = String(body.type);
    if (type !== 'signup' && type !== 'email_change') throw new ApiError(400, 'type must be signup or email_change');
    if (type === 'signup') {
      const user = await findUserByEmail(db, email);
      if (user && !user.email_confirmed_at) await sendTokenEmail(db, user, 'signup', email, body.redirect_to);
    } else {
      const pending = await db.query(
        `SELECT user_id FROM auth.one_time_tokens WHERE email = $1 AND kind = 'email_change' ORDER BY created_at DESC LIMIT 1`,
        [email],
      );
      const user = pending.rows[0] && (await findUserById(db, pending.rows[0].user_id));
      if (user) await sendTokenEmail(db, user, 'email_change', email, body.redirect_to);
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

  app.put('/auth/v1/user', async (req) => {
    const c = await requireUser(ctx, req);
    const body = (req.body ?? {}) as Body;
    return tx(async (cl) => {
      const user = await findUserById(cl, c.sub);
      if (!user) throw new ApiError(404, 'User not found');
      const sets: string[] = [];
      const vals: unknown[] = [user.id];
      const set = (sql: string, v: unknown) => {
        vals.push(v);
        sets.push(sql.replace('?', `$${vals.length}`));
      };
      let emailChangeSent = false;

      if (body.email !== undefined) {
        const email = normEmail(body.email);
        if (email !== user.email) {
          const taken = await findUserByEmail(cl, email);
          if (taken) throw new ApiError(422, 'Email address already in use', 'email_exists');
          if (cfg.auth.emailConfirm) {
            await sendTokenEmail(cl, user, 'email_change', email, body.redirect_to);
            emailChangeSent = true;
          } else {
            set('email = ?', email);
            sets.push('email_confirmed_at = now()', 'is_anonymous = false');
          }
        }
      }
      if (body.password !== undefined) {
        const email = (body.email as string | undefined) ?? user.email;
        if (!email) throw new ApiError(422, 'Set an email before setting a password', 'email_required');
        const problem = passwordProblem(body.password, email);
        if (problem) throw new ApiError(422, problem, 'weak_password');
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
      return { ...(await userDetails(cl, updated)), ...(emailChangeSent && { email_change_sent_at: new Date() }) };
    });
  });

  app.post('/auth/v1/logout', async (req, reply) => {
    const c = await requireUser(ctx, req);
    const scope = (req.query as Record<string, string>).scope ?? 'local';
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
    return reply.code(204).send();
  });

  // ---------------------------------------------------------------- admin (service_role)

  app.get('/auth/v1/admin/users', async (req) => {
    await requireService(ctx, req);
    const q = req.query as Record<string, string>;
    const perPage = Math.min(Math.max(Number(q.per_page) || 50, 1), 1000);
    const page = Math.max(Number(q.page) || 1, 1);
    const { rows } = await db.query<UserRow>(`SELECT * FROM auth.users ORDER BY created_at LIMIT $1 OFFSET $2`, [
      perPage,
      (page - 1) * perPage,
    ]);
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
    const email = normEmail(body.email);
    let hash: string | null = null;
    if (body.password !== undefined) {
      const problem = passwordProblem(body.password, email);
      if (problem) throw new ApiError(422, problem, 'weak_password');
      hash = await hashPassword(body.password as string);
    }
    const { rows } = await db
      .query<UserRow>(
        `INSERT INTO auth.users (email, password_hash, user_metadata, app_metadata, email_confirmed_at)
         VALUES ($1, $2, $3, $4, CASE WHEN $5 THEN now() END) RETURNING *`,
        [email, hash, metadata(body.user_metadata), metadata(body.app_metadata), body.email_confirm !== false],
      )
      .catch((e) => {
        if (e.code === '23505') throw new ApiError(422, 'User already registered', 'user_already_exists');
        throw e;
      });
    await audit(ctx, req, admin, 'user.create', rows[0].id, { email });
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
      const { token, code } = await tokens.create(c, user.id, type, target, redirect);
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
    if (rows[0].banned_until) await db.query(`UPDATE auth.refresh_tokens SET revoked = true WHERE user_id = $1`, [id]);
    const action =
      body.ban_duration === undefined ? 'user.update' : body.ban_duration === 'none' ? 'user.unban' : 'user.ban';
    await audit(ctx, req, admin, action, id, {
      fields: Object.keys(body).filter((k) =>
        ['app_metadata', 'user_metadata', 'ban_duration', 'email_confirm'].includes(k),
      ),
      ...(body.ban_duration !== undefined && { ban_duration: body.ban_duration }),
    });
    return publicUser(rows[0]);
  });

  app.delete('/auth/v1/admin/users/:id', async (req, reply) => {
    const admin = await requireService(ctx, req);
    const { id } = req.params as { id: string };
    const r = await db.query<{ email: string }>(`DELETE FROM auth.users WHERE id = $1 RETURNING email`, [id]);
    if (!r.rowCount) throw new ApiError(404, 'User not found');
    await audit(ctx, req, admin, 'user.delete', id, { email: r.rows[0].email });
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
