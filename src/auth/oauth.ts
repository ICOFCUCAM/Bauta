import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type pg from 'pg';
import { PROVIDER_ALIASES } from '../config.js';
import { requireUser, type Ctx } from '../context.js';
import { ApiError } from '../rest/query.js';
import { safeRedirect } from './otp.js';
import { isOidc, Oidc, profileFromClaims, providerDef, type Http, type Profile } from './providers.js';
import { findUserByEmail, findUserById, isBanned, sha256, type UserRow } from './users.js';

const FLOW_TTL_SEC = 600;
const AUTH_CODE_TTL_SEC = 300;
const ID_TOKEN_MAX_LEN = 16_384;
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

  const oidc = new Oidc(http);

  const cleanup = setInterval(
    () => void db.query(`DELETE FROM auth.used_id_tokens WHERE expires_at < now()`).catch(() => {}),
    600_000,
  );
  cleanup.unref();
  app.addHook('onClose', async () => clearInterval(cleanup));

  const provider = (requested: unknown) => {
    const name = PROVIDER_ALIASES[String(requested)] ?? String(requested);
    const conf = Object.hasOwn(cfg.auth.oauth, name) ? cfg.auth.oauth[name] : undefined;
    const def = conf && providerDef(name, conf);
    if (!def || !conf) throw new ApiError(400, `Provider "${String(requested)}" is not enabled`, 'provider_disabled');
    return {
      name,
      def,
      conf: {
        ...conf,
        userinfoUrl: (conf.userinfoUrl ?? def.userinfoUrl)!,
        emailsUrl: conf.emailsUrl ?? def.emailsUrl,
      },
    };
  };
  type Provider = ReturnType<typeof provider>;

  /** Authorization and token endpoints: configured, built in, or from OpenID discovery. */
  async function endpoints(p: Provider) {
    if (!isOidc(p.def)) {
      return { authorize: p.conf.authorizeUrl ?? p.def.authorizeUrl!, token: p.conf.tokenUrl ?? p.def.tokenUrl! };
    }
    const doc = await oidc.discover(p.def.issuer!(p.conf));
    return {
      authorize: p.conf.authorizeUrl ?? doc.authorization_endpoint,
      token: p.conf.tokenUrl ?? doc.token_endpoint,
    };
  }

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
    const nonce = isOidc(p.def) ? b64url(randomBytes(24)) : null; // bound into the signed ID token
    const { authorize } = await endpoints(p);
    const { rows } = await db.query(
      `INSERT INTO auth.flow_state (provider, provider_verifier, redirect_to, code_challenge, code_challenge_method, nonce, expires_at)
       VALUES ($1, $2, $3, $4, $5, $6, now() + make_interval(secs => $7)) RETURNING id`,
      [p.name, verifier, redirectTo, challenge, method, nonce, FLOW_TTL_SEC],
    );
    const url = new URL(authorize);
    const scopes = typeof q.scopes === 'string' ? q.scopes.replace(/[^\w:./ -]/g, '').slice(0, 500) : '';
    url.search = new URLSearchParams({
      client_id: p.conf.clientId,
      redirect_uri: callbackUrl,
      response_type: 'code',
      scope: scopes ? `${p.def.scopes} ${scopes}` : p.def.scopes,
      state: rows[0].id,
      ...(p.def.pkce && { code_challenge: s256(verifier), code_challenge_method: 'S256' }),
      ...(nonce && { nonce }),
      ...p.def.authorizeParams,
    }).toString();
    return reply.redirect(url.toString(), 302);
  });

  // Step 2: the provider sends the browser back here (Apple POSTs a form instead).
  app.get('/auth/v1/callback', (req, reply) => callback(req, reply, req.query as Record<string, string>));
  void app.register(async (scope) => {
    scope.addContentTypeParser(
      'application/x-www-form-urlencoded',
      { parseAs: 'string', bodyLimit: 64 * 1024 },
      (_req, body, done) => done(null, Object.fromEntries(new URLSearchParams(body as string))),
    );
    scope.post('/auth/v1/callback', (req, reply) => callback(req, reply, (req.body ?? {}) as Record<string, string>));
  });

  async function callback(req: FastifyRequest, reply: FastifyReply, q: Record<string, string>) {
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
      const { token: tokenUrl } = await endpoints(p);
      const secret = await oidc.clientSecret(p.conf);
      const tokenRes = (await http(tokenUrl, {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' },
        body: new URLSearchParams({
          client_id: p.conf.clientId,
          ...(secret && { client_secret: secret }),
          code: q.code,
          redirect_uri: callbackUrl,
          grant_type: 'authorization_code',
          ...(p.def.pkce && { code_verifier: flow.provider_verifier }),
        }),
      })) as { access_token?: string; id_token?: string; error?: string };
      if (!tokenRes.access_token && !tokenRes.id_token)
        throw new ApiError(400, `Provider token exchange failed: ${tokenRes.error ?? 'no token'}`, 'oauth_failed');

      let profile: Profile;
      if (isOidc(p.def)) {
        // The identity comes from the signed ID token, which must carry the nonce of this very flow.
        if (typeof tokenRes.id_token !== 'string')
          throw new ApiError(400, 'The provider sent no ID token', 'oauth_failed');
        const claims = await oidc.verify(p.def, p.conf, tokenRes.id_token, {
          audiences: [p.conf.clientId],
          nonce: (n) => typeof n === 'string' && n === flow.nonce,
        });
        profile = profileFromClaims(p.def, p.conf, claims);
        // Apple sends the name (only on the first sign-in) in an unsigned form field: use it for display only.
        if (p.name === 'apple' && q.user && !profile.name) {
          try {
            const n = (JSON.parse(q.user) as { name?: { firstName?: string; lastName?: string } }).name;
            const full = [n?.firstName, n?.lastName]
              .filter((x) => typeof x === 'string' && x)
              .join(' ')
              .slice(0, 200);
            if (full) profile.name = full;
          } catch {
            // ignore a malformed user field
          }
        }
      } else {
        profile = await p.def.profile!(http, tokenRes.access_token!, p.conf);
      }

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
        ...(tokenRes.access_token && { provider_token: tokenRes.access_token }),
      });
      return reply.redirect(`${flow.redirect_to}#${fragment}`, 303);
    } catch (e) {
      ctx.log.warn({ err: e }, 'oauth callback failed');
      if ((e as ApiError).code === 'bad_id_token') {
        ctx.sentinel.record({
          ip: req.ip,
          kind: 'id_token_rejected',
          category: 'oidc',
          severity: 3,
          detail: { provider: flow.provider, reason: (e as Error).message.slice(0, 200) },
        });
      }
      return fail((e as ApiError).code ?? 'server_error', (e as Error).message);
    }
  }

  /**
   * Native sign-in: an app that signed the user in with the provider's own SDK
   * (Sign in with Apple on iOS, Google on Android or One Tap) sends the ID token.
   */
  ctx.auth.grants.set('id_token', async (req, body) => {
    const p = provider(body.provider);
    if (!p.def.issuer) {
      throw new ApiError(400, `${p.def.label} doesn't issue ID tokens; use the redirect flow`, 'provider_not_oidc');
    }
    const idToken = body.id_token ?? body.token;
    if (typeof idToken !== 'string' || idToken.length > ID_TOKEN_MAX_LEN)
      throw new ApiError(400, 'id_token is required');
    const rawNonce = typeof body.nonce === 'string' ? body.nonce : undefined;
    let claims;
    try {
      claims = await oidc.verify(p.def, p.conf, idToken, {
        audiences: [p.conf.clientId, ...p.conf.extraClientIds],
        // Apps put sha256(nonce) in the token request (Apple, Google) and send us the raw nonce.
        nonce: (claim) =>
          claim === undefined
            ? rawNonce === undefined
            : rawNonce !== undefined &&
              (claim === rawNonce || claim === createHash('sha256').update(rawNonce).digest('hex')),
      });
    } catch (e) {
      ctx.sentinel.record({
        ip: req.ip,
        kind: 'id_token_rejected',
        category: 'oidc',
        severity: 3,
        detail: { provider: p.name, reason: (e as Error).message.slice(0, 200) },
      });
      throw e;
    }
    // Each ID token works once: a token copied from a log, a proxy or another app can't be replayed.
    const used = await db.query(
      `INSERT INTO auth.used_id_tokens (token_hash, provider, expires_at) VALUES ($1, $2, to_timestamp($3))
       ON CONFLICT DO NOTHING`,
      [sha256(idToken), p.name, Number(claims.exp)],
    );
    if (!used.rowCount) {
      ctx.sentinel.record({
        ip: req.ip,
        kind: 'id_token_replay',
        category: 'oidc',
        severity: 4,
        detail: { provider: p.name },
      });
      throw new ApiError(400, 'This ID token was already used', 'bad_id_token');
    }
    const profile = profileFromClaims(p.def, p.conf, claims);
    const user = await tx((c) => upsertOAuthUser(c, p.name, profile));
    if (isBanned(user)) throw new ApiError(403, 'User is banned', 'user_banned');
    return ctx.auth.sessions.issue(db, user, { method: 'oauth', req });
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
      await ctx.auth.hooks.beforeUserCreated(
        { email: profile.email ?? null, user_metadata: { full_name: profile.name, avatar_url: profile.avatarUrl } },
        `oauth:${providerName}`,
      );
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
