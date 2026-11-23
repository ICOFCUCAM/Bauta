import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type pg from 'pg';
import type { OAuthProviderConfig } from '../config.js';
import { requireUser, type Ctx } from '../context.js';
import { ApiError } from '../rest/query.js';
import { safeRedirect } from './otp.js';
import { findUserByEmail, findUserById, isBanned, type UserRow } from './users.js';

interface Profile {
  id: string;
  email: string | null;
  emailVerified: boolean;
  name?: string;
  avatarUrl?: string;
  raw: Record<string, unknown>;
}

interface ProviderDef {
  authorizeUrl: string;
  tokenUrl: string;
  userinfoUrl: string;
  emailsUrl?: string;
  scopes: string;
  profile: (
    http: Http,
    token: string,
    p: Required<Pick<OAuthProviderConfig, 'userinfoUrl'>> & OAuthProviderConfig,
  ) => Promise<Profile>;
}

type Http = (url: string, init?: RequestInit) => Promise<unknown>;

const PROVIDERS: Record<string, ProviderDef> = {
  github: {
    authorizeUrl: 'https://github.com/login/oauth/authorize',
    tokenUrl: 'https://github.com/login/oauth/access_token',
    userinfoUrl: 'https://api.github.com/user',
    emailsUrl: 'https://api.github.com/user/emails',
    scopes: 'read:user user:email',
    async profile(http, token, p) {
      const auth = { headers: { authorization: `Bearer ${token}`, accept: 'application/vnd.github+json' } };
      const u = (await http(p.userinfoUrl, auth)) as Record<string, unknown>;
      // The profile email may be unset or unverified; use the verified primary address.
      const emails = (await http(p.emailsUrl!, auth)) as { email: string; primary: boolean; verified: boolean }[];
      const primary = Array.isArray(emails) ? emails.find((e) => e.primary && e.verified) : undefined;
      return {
        id: String(u.id),
        email: primary?.email.toLowerCase() ?? null,
        emailVerified: Boolean(primary),
        name: (u.name as string) ?? (u.login as string),
        avatarUrl: u.avatar_url as string,
        raw: { login: u.login, name: u.name, avatar_url: u.avatar_url },
      };
    },
  },
  google: {
    authorizeUrl: 'https://accounts.google.com/o/oauth2/v2/auth',
    tokenUrl: 'https://oauth2.googleapis.com/token',
    userinfoUrl: 'https://openidconnect.googleapis.com/v1/userinfo',
    scopes: 'openid email profile',
    async profile(http, token, p) {
      const u = (await http(p.userinfoUrl, { headers: { authorization: `Bearer ${token}` } })) as Record<
        string,
        unknown
      >;
      return {
        id: String(u.sub),
        email: typeof u.email === 'string' ? u.email.toLowerCase() : null,
        emailVerified: u.email_verified === true,
        name: u.name as string,
        avatarUrl: u.picture as string,
        raw: { name: u.name, picture: u.picture },
      };
    },
  },
};

const FLOW_TTL_SEC = 600;
const AUTH_CODE_TTL_SEC = 300;
const b64url = (b: Buffer) => b.toString('base64url');
const s256 = (v: string) => b64url(createHash('sha256').update(v).digest());

/** Small fetch wrapper for provider calls: timeout, size cap, JSON only. */
const http: Http = async (url, init = {}) => {
  const res = await fetch(url, { ...init, signal: AbortSignal.timeout(10_000), redirect: 'error' });
  const text = await res.text();
  if (text.length > 1_000_000) throw new Error('provider response too large');
  if (!res.ok) throw new Error(`provider returned HTTP ${res.status}`);
  return JSON.parse(text);
};

export function oauthRoutes(app: FastifyInstance, ctx: Ctx) {
  const { db, cfg } = ctx;
  const callbackUrl = `${cfg.auth.externalUrl}/auth/v1/callback`;

  const provider = (name: unknown) => {
    const def = PROVIDERS[String(name)];
    const conf = cfg.auth.oauth[String(name)];
    if (!def || !conf) throw new ApiError(400, `Provider "${String(name)}" is not enabled`, 'provider_disabled');
    return {
      name: String(name),
      def,
      conf: {
        ...conf,
        authorizeUrl: conf.authorizeUrl ?? def.authorizeUrl,
        tokenUrl: conf.tokenUrl ?? def.tokenUrl,
        userinfoUrl: conf.userinfoUrl ?? def.userinfoUrl,
        emailsUrl: conf.emailsUrl ?? def.emailsUrl,
      },
    };
  };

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

  // Step 1: the app sends the browser here; we redirect to the provider.
  app.get('/auth/v1/authorize', async (req, reply) => {
    const q = req.query as Record<string, string>;
    const p = provider(q.provider);
    const redirectTo = safeRedirect(cfg.auth, q.redirect_to);
    let challenge: string | null = null;
    let method: 's256' | 'plain' | null = null;
    if (q.code_challenge) {
      if (!/^[A-Za-z0-9._~-]{43,128}$/.test(q.code_challenge)) throw new ApiError(400, 'Invalid code_challenge');
      challenge = q.code_challenge;
      method = (q.code_challenge_method ?? 's256').toLowerCase() === 'plain' ? 'plain' : 's256';
    }
    const verifier = b64url(randomBytes(32)); // PKCE between Stopalava and the provider
    const { rows } = await db.query(
      `INSERT INTO auth.flow_state (provider, provider_verifier, redirect_to, code_challenge, code_challenge_method, expires_at)
       VALUES ($1, $2, $3, $4, $5, now() + make_interval(secs => $6)) RETURNING id`,
      [p.name, verifier, redirectTo, challenge, method, FLOW_TTL_SEC],
    );
    const url = new URL(p.conf.authorizeUrl);
    url.search = new URLSearchParams({
      client_id: p.conf.clientId,
      redirect_uri: callbackUrl,
      response_type: 'code',
      scope: q.scopes ? `${p.def.scopes} ${q.scopes}` : p.def.scopes,
      state: rows[0].id,
      code_challenge: s256(verifier),
      code_challenge_method: 'S256',
    }).toString();
    return reply.redirect(url.toString(), 302);
  });

  // Step 2: the provider sends the browser back here.
  app.get('/auth/v1/callback', async (req, reply: FastifyReply) => {
    const q = req.query as Record<string, string>;
    const flow = await db
      .query(`DELETE FROM auth.flow_state WHERE id::text = $1 AND auth_code IS NULL RETURNING *`, [q.state ?? ''])
      .then((r) => r.rows[0]);
    const target = flow?.redirect_to ?? cfg.auth.siteUrl;
    const fail = (code: string, description: string) =>
      reply.redirect(`${target}#${new URLSearchParams({ error: code, error_description: description })}`, 303);
    if (!flow || flow.expires_at < new Date()) return fail('invalid_request', 'OAuth state is missing or expired');
    if (q.error) return fail(q.error, q.error_description ?? 'The provider refused the sign-in');
    if (!q.code) return fail('invalid_request', 'Missing authorization code');

    try {
      const p = provider(flow.provider);
      const tokenRes = (await http(p.conf.tokenUrl, {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' },
        body: new URLSearchParams({
          client_id: p.conf.clientId,
          client_secret: p.conf.secret,
          code: q.code,
          redirect_uri: callbackUrl,
          grant_type: 'authorization_code',
          code_verifier: flow.provider_verifier,
        }),
      })) as { access_token?: string; error?: string };
      if (!tokenRes.access_token)
        throw new ApiError(400, `Provider token exchange failed: ${tokenRes.error ?? 'no token'}`, 'oauth_failed');
      const profile = await p.def.profile(http, tokenRes.access_token, p.conf);

      const user = await tx((c) => upsertOAuthUser(c, p.name, profile));
      if (isBanned(user)) return fail('user_banned', 'User is banned');

      if (flow.code_challenge) {
        // PKCE: hand the app a short-lived code it exchanges with its verifier.
        const authCode = b64url(randomBytes(32));
        await db.query(
          `INSERT INTO auth.flow_state (provider, provider_verifier, redirect_to, code_challenge, code_challenge_method,
                                        auth_code, user_id, expires_at)
           VALUES ($1, '', $2, $3, $4, $5, $6, now() + make_interval(secs => $7))`,
          [
            p.name,
            flow.redirect_to,
            flow.code_challenge,
            flow.code_challenge_method,
            authCode,
            user.id,
            AUTH_CODE_TTL_SEC,
          ],
        );
        const u = new URL(flow.redirect_to);
        u.searchParams.set('code', authCode);
        return reply.redirect(u.toString(), 303);
      }
      const session = await ctx.auth.sessions.issue(db, user, { method: 'oauth', req });
      const fragment = new URLSearchParams({
        access_token: session.access_token,
        refresh_token: session.refresh_token,
        expires_in: String(session.expires_in),
        expires_at: String(session.expires_at),
        token_type: 'bearer',
        provider_token: tokenRes.access_token,
      });
      return reply.redirect(`${flow.redirect_to}#${fragment}`, 303);
    } catch (e) {
      ctx.log.warn({ err: e }, 'oauth callback failed');
      return fail((e as ApiError).code ?? 'server_error', (e as Error).message);
    }
  });

  /**
   * Find or create the user for an external identity. An existing account is
   * linked by email only when emails are verified on both sides: otherwise an
   * attacker could pre-register the victim's address and inherit their OAuth logins.
   */
  async function upsertOAuthUser(c: pg.PoolClient, providerName: string, profile: Profile): Promise<UserRow> {
    const existing = await c.query(`SELECT user_id FROM auth.identities WHERE provider = $1 AND provider_id = $2`, [
      providerName,
      profile.id,
    ]);
    const identityData = { ...profile.raw, email: profile.email, email_verified: profile.emailVerified };
    if (existing.rowCount) {
      await c.query(
        `UPDATE auth.identities SET identity_data = $3, email = $4, last_sign_in_at = now() WHERE provider = $1 AND provider_id = $2`,
        [providerName, profile.id, identityData, profile.email],
      );
      await c.query(`UPDATE auth.users SET last_sign_in_at = now() WHERE id = $1`, [existing.rows[0].user_id]);
      return (await findUserById(c, existing.rows[0].user_id))!;
    }

    let user = profile.email ? await findUserByEmail(c, profile.email) : undefined;
    if (user) {
      const safeToLink = profile.emailVerified && user.email_confirmed_at !== null && cfg.auth.emailConfirm;
      if (!safeToLink) {
        throw new ApiError(
          422,
          'An account with this email already exists. Sign in with your existing method first.',
          'email_exists',
        );
      }
    } else {
      user = (
        await c.query(
          `INSERT INTO auth.users (email, email_confirmed_at, user_metadata, last_sign_in_at)
           VALUES ($1, CASE WHEN $2 THEN now() END, $3, now()) RETURNING *`,
          [
            profile.email,
            profile.emailVerified,
            { full_name: profile.name, avatar_url: profile.avatarUrl, provider_id: profile.id },
          ],
        )
      ).rows[0] as UserRow;
    }
    await c.query(
      `INSERT INTO auth.identities (user_id, provider, provider_id, email, identity_data, last_sign_in_at)
       VALUES ($1, $2, $3, $4, $5, now())`,
      [user.id, providerName, profile.id, profile.email, identityData],
    );
    return user;
  }

  // Step 3 (PKCE): the app exchanges the code plus its verifier for a session.
  ctx.auth.grants.set('pkce', async (req, body) => {
    const code = String(body.auth_code ?? '');
    const verifier = String(body.code_verifier ?? '');
    const flow = (await db.query(`DELETE FROM auth.flow_state WHERE auth_code = $1 RETURNING *`, [code])).rows[0];
    if (!flow || flow.expires_at < new Date())
      throw new ApiError(400, 'Invalid or expired auth code', 'flow_state_expired');
    const expected = flow.code_challenge_method === 'plain' ? verifier : s256(verifier);
    const a = Buffer.from(expected);
    const b = Buffer.from(flow.code_challenge);
    if (a.length !== b.length || !timingSafeEqual(a, b)) {
      throw new ApiError(400, 'code_verifier does not match the code challenge', 'bad_code_verifier');
    }
    const user = await findUserById(db, flow.user_id);
    if (!user || isBanned(user)) throw new ApiError(403, 'User is unavailable', 'user_banned');
    return ctx.auth.sessions.issue(db, user, { method: 'oauth', req });
  });

  // Remove a linked identity, as long as the user keeps another way to sign in.
  app.delete('/auth/v1/user/identities/:id', async (req: FastifyRequest, reply) => {
    const c = await requireUser(ctx, req);
    const { id } = req.params as { id: string };
    const user = await findUserById(db, c.sub);
    const others = await db.query(
      `SELECT count(*)::int AS n FROM auth.identities WHERE user_id = $1 AND id::text <> $2`,
      [c.sub, id],
    );
    if (!user?.password_hash && others.rows[0].n === 0) {
      throw new ApiError(422, 'Cannot remove the only way to sign in', 'single_identity_not_deletable');
    }
    const r = await db.query(`DELETE FROM auth.identities WHERE id::text = $1 AND user_id = $2`, [id, c.sub]);
    if (!r.rowCount) throw new ApiError(404, 'Identity not found', 'identity_not_found');
    return reply.code(204).send();
  });
}
