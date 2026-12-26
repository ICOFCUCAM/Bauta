import { authAudit, writeAuthAudit } from './audit-trail.js';
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type pg from 'pg';
import { PROVIDER_ALIASES } from '../config.js';
import { requireService, requireUser, type Ctx } from '../context.js';
import { ApiError } from '../rest/query.js';
import { safeRedirect } from './otp.js';
import { oauth1Fetch } from './oauth1.js';
import { isOidc, Oidc, profileFromClaims, PROVIDERS, providerDef, type Http, type Profile } from './providers.js';
import { findUserByEmail, findUserById, isBanned, sha256, type UserRow } from './users.js';

const FLOW_TTL_SEC = 600;

/** A provider's display name for notices ("GitHub", "SAML (Acme)", "Ethereum wallet"). */
export function providerLabel(name: string) {
  if (name.startsWith('sso:')) return 'Single sign-on';
  if (name === 'web3') return 'A crypto wallet';
  return PROVIDERS[name]?.label ?? name;
}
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
    if (p.def.oauth1)
      return {
        authorize: p.conf.authorizeUrl ?? p.def.oauth1.authorizeUrl,
        token: p.conf.tokenUrl ?? p.def.oauth1.accessTokenUrl,
      };
    if (!isOidc(p.def)) {
      return { authorize: p.conf.authorizeUrl ?? p.def.authorizeUrl!, token: p.conf.tokenUrl ?? p.def.tokenUrl! };
    }
    const doc = await oidc.discover(p.def.issuer!(p.conf));
    return {
      authorize: p.conf.authorizeUrl ?? doc.authorization_endpoint,
      token: p.conf.tokenUrl ?? doc.token_endpoint,
    };
  }

  // ---------------------------------------------------------------- provider diagnostics (design 12)

  /** Configured login providers, with what to register at the provider. No secrets. */
  app.get('/admin/v1/auth/providers', async (req) => {
    await requireService(ctx, req);
    return Object.entries(cfg.auth.oauth).map(([name, conf]) => {
      const def = providerDef(name, conf);
      return {
        name,
        label: def?.label ?? name,
        deprecated: def?.deprecated ?? null,
        client_id: conf.clientId,
        has_secret: !!conf.secret || !!conf.appleKey,
        openid_connect: def ? isOidc(def) : false,
        issuer: def?.issuer ? def.issuer(conf) : null,
        scopes: def?.scopes ?? null,
        callback_url: callbackUrl,
      };
    });
  });

  /**
   * Check a provider's setup without signing anyone in: settings, callback URL, the provider's
   * endpoints and signing keys, whether it accepts the client id and secret (a token request with a
   * made-up code: "invalid grant" means the credentials were accepted), and the requested scopes.
   */
  app.post('/admin/v1/auth/providers/:name/test', async (req) => {
    await requireService(ctx, req);
    const p = provider((req.params as { name: string }).name);
    type Check = { check: string; status: 'ok' | 'warn' | 'fail'; detail: string };
    const checks: Check[] = [];
    const add = (check: string, status: Check['status'], detail: string) => checks.push({ check, status, detail });
    const probe = async (url: string, init: RequestInit = {}) => {
      const res = await fetch(url, { ...init, redirect: 'manual', signal: AbortSignal.timeout(10_000) });
      const text = (await res.text()).slice(0, 100_000);
      let body: Record<string, unknown> = {};
      try {
        body = JSON.parse(text);
      } catch {
        body = Object.fromEntries(new URLSearchParams(text));
      }
      return { status: res.status, body };
    };

    add(
      'client id',
      p.conf.clientId ? 'ok' : 'fail',
      p.conf.clientId ? `Client id ${p.conf.clientId}` : 'No client id set',
    );
    const secret = await oidc.clientSecret(p.conf).catch((e: Error) => {
      add('client secret', 'fail', `Can't build the client secret: ${e.message}`);
      return undefined;
    });
    if (secret !== undefined)
      add('client secret', secret ? 'ok' : 'warn', secret ? 'Set' : 'No secret: only public (PKCE-only) clients work');

    const cb = new URL(callbackUrl);
    const local = ['localhost', '127.0.0.1', '[::1]'].includes(cb.hostname);
    if (cfg.env === 'production' && cb.protocol !== 'https:')
      add(
        'callback URL',
        'fail',
        `${callbackUrl} is not https; providers refuse it in production. Set API_EXTERNAL_URL.`,
      );
    else if (cfg.env === 'production' && local)
      add('callback URL', 'fail', `${callbackUrl} points at this machine; set API_EXTERNAL_URL to the public URL.`);
    else add('callback URL', 'ok', `Register exactly ${callbackUrl} as the redirect URI at the provider.`);

    let tokenUrl: string | undefined;
    let supportedScopes: string[] | null = null;
    try {
      if (isOidc(p.def)) {
        const issuer = p.def.issuer!(p.conf);
        const doc = (await oidc.discover(issuer)) as Awaited<ReturnType<typeof oidc.discover>> & {
          scopes_supported?: string[];
        };
        add('discovery', 'ok', `${issuer}/.well-known/openid-configuration`);
        supportedScopes = Array.isArray(doc.scopes_supported) ? doc.scopes_supported : null;
        try {
          const jwks = await probe(doc.jwks_uri);
          const n = Array.isArray(jwks.body.keys) ? jwks.body.keys.length : 0;
          add(
            'signing keys',
            n ? 'ok' : 'fail',
            n ? `${n} key${n === 1 ? '' : 's'} at ${doc.jwks_uri}` : `No keys at ${doc.jwks_uri}`,
          );
        } catch (e) {
          add('signing keys', 'fail', `${doc.jwks_uri}: ${(e as Error).message}`);
        }
      }
      ({ token: tokenUrl } = await endpoints(p));
      add('endpoints', 'ok', `Token endpoint ${tokenUrl}`);
    } catch (e) {
      add(isOidc(p.def) ? 'discovery' : 'endpoints', 'fail', (e as Error).message);
    }
    if (p.def.oauth1) {
      // OAuth 1.0a: asking for a request token checks the key, the secret and the callback URL.
      tokenUrl = undefined;
      try {
        const r = await requestToken(p);
        add('credentials', 'ok', `The provider issued a request token (${r.requestTokenUrl})`);
      } catch (e) {
        add('credentials', 'fail', (e as Error).message);
      }
    }

    if (tokenUrl && p.conf.clientId) {
      try {
        const r = await probe(tokenUrl, {
          method: 'POST',
          headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' },
          body: new URLSearchParams({
            client_id: p.conf.clientId,
            ...(secret && { client_secret: secret }),
            code: 'bauta-diagnostic-not-a-real-code',
            redirect_uri: callbackUrl,
            grant_type: 'authorization_code',
            ...(p.def.pkce && { code_verifier: 'bauta-diagnostic-verifier-0000000000000000000000' }),
          }),
        });
        const err = String(r.body.error ?? '');
        if (['invalid_grant', 'bad_verification_code'].includes(err))
          add('credentials', 'ok', 'The provider accepted the client id and secret (it rejected only the test code)');
        else if (
          ['invalid_client', 'unauthorized_client', 'incorrect_client_credentials'].includes(err) ||
          r.status === 401
        )
          add('credentials', 'fail', `The provider rejected the client id or secret (${err || `HTTP ${r.status}`})`);
        else
          add(
            'credentials',
            'warn',
            `Inconclusive: the provider answered ${err || `HTTP ${r.status}`}. Try a real sign-in to confirm.`,
          );
      } catch (e) {
        add('credentials', 'fail', `Token endpoint unreachable: ${(e as Error).message}`);
      }
    }

    const wanted = (p.def.scopes ?? '').split(/[\s,]+/).filter(Boolean);
    if (supportedScopes) {
      const missing = wanted.filter((sc) => !supportedScopes!.includes(sc));
      add(
        'scopes',
        missing.length ? 'warn' : 'ok',
        missing.length ? `Not advertised by the provider: ${missing.join(', ')}` : `Requested: ${wanted.join(' ')}`,
      );
    } else if (wanted.length) add('scopes', 'ok', `Requested: ${wanted.join(' ')}`);

    const ok = !checks.some((c) => c.status === 'fail');
    return { provider: p.name, ok, callback_url: callbackUrl, checks };
  });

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

  /** OAuth 1.0a, step 1: a request token bound to our callback URL (signed with the consumer secret). */
  async function requestToken(p: Provider) {
    const requestTokenUrl = p.conf.requestTokenUrl ?? p.def.oauth1!.requestTokenUrl;
    const creds = { consumerKey: p.conf.clientId, consumerSecret: p.conf.secret ?? '' };
    const r = await oauth1Fetch('POST', requestTokenUrl, creds, { oauth_callback: callbackUrl });
    const f = new URLSearchParams(r.text);
    if (r.status !== 200 || !f.get('oauth_token') || !f.get('oauth_token_secret'))
      throw new ApiError(
        502,
        `The provider refused the request token (HTTP ${r.status}): check the API key, its secret and the callback URL`,
        'oauth_failed',
      );
    if (f.get('oauth_callback_confirmed') !== 'true')
      throw new ApiError(502, 'The provider did not confirm the callback URL', 'oauth_failed');
    return { token: f.get('oauth_token')!, secret: f.get('oauth_token_secret')!, requestTokenUrl };
  }

  // Step 1: the app sends the browser here; we redirect to the provider.
  app.get('/auth/v1/authorize', async (req, reply) => {
    const q = req.query as Record<string, string>;
    const p = provider(q.provider);
    if (p.def.oauth1) return authorizeOAuth1(p, q, safeRedirect(cfg.auth, q.redirect_to), reply);
    return reply.redirect(await authorizeUrl(q, null), 302);
  });

  /**
   * Manual linking (supabase.auth.linkIdentity): a signed-in user adds another provider to their own
   * account. The answer is the provider's URL (`{url}`, or a redirect without skip_http_redirect);
   * when the browser comes back, the identity is linked to this user and a session is issued.
   */
  app.get('/auth/v1/user/identities/authorize', async (req, reply) => {
    if (!cfg.auth.manualLinking)
      throw new ApiError(404, 'Manual linking is turned off (AUTH_MANUAL_LINKING)', 'manual_linking_disabled');
    const c = await requireUser(ctx, req);
    if (c.is_anonymous === true)
      throw new ApiError(
        422,
        'Anonymous users become permanent by setting an email first',
        'anonymous_provider_disabled',
      );
    // Once the user has MFA, adding a way in needs the second factor, as adding a factor does.
    const factors = await db.query(
      `SELECT 1 FROM auth.mfa_factors WHERE user_id = $1 AND status = 'verified' LIMIT 1`,
      [c.sub],
    );
    if (factors.rowCount && c.aal !== 'aal2')
      throw new ApiError(403, 'This action requires an MFA-verified session (aal2)', 'insufficient_aal');
    await ctx.auth.risk?.sensitive(req, c, 'identity_link');
    const q = req.query as Record<string, string>;
    if (provider(q.provider).def.oauth1)
      throw new ApiError(422, 'This provider can only sign in, not be linked', 'provider_not_linkable');
    const url = await authorizeUrl(q, c.sub);
    if (q.skip_http_redirect === 'true') return { url };
    return reply.redirect(url, 302);
  });

  /** The provider's authorization URL for an OAuth 2 / OIDC flow, remembered in auth.flow_state. */
  async function authorizeUrl(q: Record<string, string>, linkUserId: string | null): Promise<string> {
    const p = provider(q.provider);
    const redirectTo = safeRedirect(cfg.auth, q.redirect_to);
    let challenge: string | null = null;
    let method: 's256' | 'plain' | null = null;
    if (q.code_challenge) {
      if (!/^[A-Za-z0-9._~-]{43,128}$/.test(q.code_challenge)) throw new ApiError(400, 'Invalid code_challenge');
      challenge = q.code_challenge;
      method = (q.code_challenge_method ?? 's256').toLowerCase() === 'plain' ? 'plain' : 's256';
    }
    const verifier = b64url(randomBytes(32)); // PKCE between BautaBase and the provider
    const nonce = isOidc(p.def) ? b64url(randomBytes(24)) : null; // bound into the signed ID token
    const { authorize } = await endpoints(p);
    const { rows } = await db.query(
      `INSERT INTO auth.flow_state (provider, provider_verifier, redirect_to, code_challenge, code_challenge_method, nonce,
                                    link_user_id, expires_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, now() + make_interval(secs => $8)) RETURNING id`,
      [p.name, verifier, redirectTo, challenge, method, nonce, linkUserId, FLOW_TTL_SEC],
    );
    const url = new URL(authorize);
    const scopes = typeof q.scopes === 'string' ? q.scopes.replace(/[^\w:./ -]/g, '').slice(0, 500) : '';
    const scopeParam = p.def.scopeParam ?? 'scope';
    url.search = new URLSearchParams({
      client_id: p.conf.clientId,
      redirect_uri: callbackUrl,
      response_type: 'code',
      [scopeParam]: (scopes ? `${p.def.scopes} ${scopes}` : p.def.scopes).trim(),
      state: rows[0].id,
      ...(p.def.pkce && { code_challenge: s256(verifier), code_challenge_method: 'S256' }),
      ...(nonce && { nonce }),
      ...p.def.authorizeParams,
      ...p.conf.authorizeExtra,
      // Parameters an app may choose per sign-in (e.g. which WorkOS connection).
      ...Object.fromEntries(
        (p.def.passThrough ?? [])
          .filter((k) => typeof q[k] === 'string' && /^[\w.@:-]{1,200}$/.test(q[k]))
          .map((k) => [k === 'workos_provider' ? 'provider' : k, q[k]]),
      ),
    }).toString();
    if (!url.searchParams.get(scopeParam)) url.searchParams.delete(scopeParam);
    return url.toString();
  }

  /**
   * OAuth 1.0a sign-in (the deprecated Twitter one): get a request token, remember its secret with
   * the flow (keyed by the token, which the provider sends back), and send the browser to approve it.
   */
  async function authorizeOAuth1(p: Provider, q: Record<string, string>, redirectTo: string, reply: FastifyReply) {
    let challenge: string | null = null;
    let method: 's256' | 'plain' | null = null;
    if (q.code_challenge) {
      if (!/^[A-Za-z0-9._~-]{43,128}$/.test(q.code_challenge)) throw new ApiError(400, 'Invalid code_challenge');
      challenge = q.code_challenge;
      method = (q.code_challenge_method ?? 's256').toLowerCase() === 'plain' ? 'plain' : 's256';
    }
    const rt = await requestToken(p);
    if (!/^[\w.~-]{1,200}$/.test(rt.token)) throw new ApiError(502, 'Unexpected request token', 'oauth_failed');
    await db.query(
      `INSERT INTO auth.flow_state (provider, provider_verifier, redirect_to, code_challenge, code_challenge_method, expires_at)
       VALUES ($1, $2, $3, $4, $5, now() + make_interval(secs => $6))`,
      [p.name, `${rt.token} ${rt.secret}`, redirectTo, challenge, method, FLOW_TTL_SEC],
    );
    const { authorize } = await endpoints(p);
    const url = new URL(authorize);
    url.searchParams.set('oauth_token', rt.token);
    return reply.redirect(url.toString(), 302);
  }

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
    // OAuth 1.0a comes back with its request token (oauth_token, or denied=<token>), not a state.
    const oauth1Token = !q.state ? (q.oauth_token ?? q.denied) : undefined;
    const flow = await (
      oauth1Token
        ? db.query(
            `DELETE FROM auth.flow_state
              WHERE auth_code IS NULL AND provider_verifier <> '' AND split_part(provider_verifier, ' ', 1) = $1
                AND position(' ' in provider_verifier) > 0
              RETURNING *`,
            [oauth1Token],
          )
        : db.query(`DELETE FROM auth.flow_state WHERE id::text = $1 AND auth_code IS NULL RETURNING *`, [q.state ?? ''])
    ).then((r) => r.rows[0]);
    const target = flow?.redirect_to ?? cfg.auth.siteUrl;
    const fail = (code: string, description: string) =>
      reply.redirect(`${target}#${new URLSearchParams({ error: code, error_description: description })}`, 303);
    if (!flow || flow.expires_at < new Date()) return fail('invalid_request', 'OAuth state is missing or expired');
    if (q.error) return fail(q.error, q.error_description ?? 'The provider refused the sign-in');
    if (oauth1Token && q.denied) return fail('access_denied', 'The user did not allow the sign-in');
    if (!q.code && !oauth1Token) return fail('invalid_request', 'Missing authorization code');

    try {
      const p = provider(flow.provider);
      if (oauth1Token && !p.def.oauth1) return fail('invalid_request', 'OAuth state is missing or expired');
      if (p.def.oauth1) {
        if (!oauth1Token || !q.oauth_verifier) return fail('invalid_request', 'Missing oauth_verifier');
        const tokenSecret = String(flow.provider_verifier).split(' ')[1] ?? '';
        const { token: accessUrl } = await endpoints(p);
        const creds = { consumerKey: p.conf.clientId, consumerSecret: p.conf.secret ?? '' };
        const r = await oauth1Fetch(
          'POST',
          accessUrl,
          { ...creds, token: oauth1Token, tokenSecret },
          { oauth_verifier: q.oauth_verifier },
        );
        const f = new URLSearchParams(r.text);
        if (r.status !== 200 || !f.get('oauth_token') || !f.get('oauth_token_secret'))
          throw new ApiError(400, `Provider token exchange failed (HTTP ${r.status})`, 'oauth_failed');
        const profile = await p.def.oauth1.profile(
          { ...creds, token: f.get('oauth_token')!, tokenSecret: f.get('oauth_token_secret')! },
          p.conf,
        );
        return await finish(req, reply, flow, p, profile, f.get('oauth_token')!, fail);
      }
      const { token: tokenUrl } = await endpoints(p);
      const secret = await oidc.clientSecret(p.conf);
      const basic = p.def.tokenAuth === 'basic';
      const tokenRes = (await http(tokenUrl, {
        method: 'POST',
        headers: {
          'content-type': 'application/x-www-form-urlencoded',
          accept: 'application/json',
          ...(basic && {
            authorization: `Basic ${Buffer.from(`${encodeURIComponent(p.conf.clientId)}:${encodeURIComponent(secret ?? '')}`).toString('base64')}`,
          }),
        },
        body: new URLSearchParams({
          client_id: p.conf.clientId,
          ...(secret && !basic && { client_secret: secret }),
          code: q.code,
          redirect_uri: callbackUrl,
          grant_type: 'authorization_code',
          ...(p.def.pkce && { code_verifier: flow.provider_verifier }),
        }),
      })) as { access_token?: string; id_token?: string; error?: string; [k: string]: unknown };
      // Some providers put the user's token elsewhere (legacy Slack: authed_user.access_token).
      if (p.def.accessTokenFrom) tokenRes.access_token = p.def.accessTokenFrom(tokenRes);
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
      } else if (p.def.profileFromToken) {
        profile = p.def.profileFromToken(tokenRes);
      } else {
        profile = await p.def.profile!(http, tokenRes.access_token!, p.conf);
      }
      return await finish(req, reply, flow, p, profile, tokenRes.access_token, fail);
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

  /** Sign the provider's user in: link or create the account, then hand the app a session or a PKCE code. */
  async function finish(
    req: FastifyRequest,
    reply: FastifyReply,
    flow: Record<string, any>,
    p: Provider,
    profile: Profile,
    providerToken: string | undefined,
    fail: (code: string, description: string) => FastifyReply,
  ) {
    if (!profile.id || profile.id === 'undefined')
      throw new ApiError(502, 'The provider returned no user id', 'oauth_failed');

    const user = flow.link_user_id
      ? await tx((c) => linkIdentity(c, flow.link_user_id, p.name, profile, req))
      : await tx((c) => upsertOAuthUser(c, p.name, profile));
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
      ...(providerToken && { provider_token: providerToken }),
    });
    return reply.redirect(`${flow.redirect_to}#${fragment}`, 303);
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
  const upsertOAuthUser = (c: pg.PoolClient, providerName: string, profile: Profile) =>
    upsertExternalUser(ctx, c, providerName, profile);

  /**
   * Manual linking: add the provider's identity to the user who started the flow. An identity that
   * already belongs to another account is refused (it is that account's way in), never moved.
   */
  async function linkIdentity(
    c: pg.PoolClient,
    userId: string,
    providerName: string,
    profile: Profile,
    req: FastifyRequest,
  ): Promise<UserRow> {
    const user = await findUserById(c, userId);
    if (!user) throw new ApiError(404, 'User not found', 'user_not_found');
    const owner = await c.query(
      `SELECT user_id FROM auth.identities WHERE provider = $1 AND provider_id = $2 FOR UPDATE`,
      [providerName, profile.id],
    );
    const identityData = { ...profile.raw, email: profile.email, email_verified: profile.emailVerified };
    if (owner.rowCount) {
      if (owner.rows[0].user_id !== userId)
        throw new ApiError(422, 'This identity is already linked to another account', 'identity_already_exists');
      await c.query(
        `UPDATE auth.identities SET identity_data = $3, email = $4, last_sign_in_at = now() WHERE provider = $1 AND provider_id = $2`,
        [providerName, profile.id, identityData, profile.email],
      );
      return user;
    }
    await c.query(
      `INSERT INTO auth.identities (user_id, provider, provider_id, email, identity_data, last_sign_in_at)
       VALUES ($1, $2, $3, $4, $5, now())`,
      [userId, providerName, profile.id, profile.email, identityData],
    );
    await writeAuthAudit(c, cfg, req, {
      action: 'identity_linked',
      logType: 'account',
      actorId: userId,
      actorUsername: user.email ?? user.phone ?? '',
      traits: { provider: providerName },
    });
    ctx.auth.notices.send(user, 'identity_linked', { provider: providerLabel(providerName) });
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
    await ctx.auth.risk?.sensitive(req, c, 'identity_unlink');
    const { id } = req.params as { id: string };
    const user = await findUserById(db, c.sub);
    const others = await db.query(
      `SELECT count(*)::int AS n FROM auth.identities WHERE user_id = $1 AND id::text <> $2`,
      [c.sub, id],
    );
    if (!user?.password_hash && others.rows[0].n === 0) {
      throw new ApiError(422, 'Cannot remove the only way to sign in', 'single_identity_not_deletable');
    }
    const r = await db.query(`DELETE FROM auth.identities WHERE id::text = $1 AND user_id = $2 RETURNING provider`, [
      id,
      c.sub,
    ]);
    if (!r.rowCount) throw new ApiError(404, 'Identity not found', 'identity_not_found');
    await authAudit(ctx, req, {
      action: 'identity_unlinked',
      logType: 'account',
      actorId: c.sub,
      actorUsername: user?.email ?? user?.phone ?? '',
      traits: { provider: r.rows[0].provider },
    });
    if (user) ctx.auth.notices.send(user, 'identity_unlinked', { provider: providerLabel(r.rows[0].provider) });
    return reply.code(204).send();
  });
}

/**
 * Find or create the user behind an external identity (OAuth, SAML SSO, Web3) and record the identity.
 * An existing account is linked only through an email both sides have verified.
 */
export async function upsertExternalUser(
  ctx: Ctx,
  c: pg.PoolClient,
  providerName: string,
  profile: Profile,
): Promise<UserRow> {
  const { cfg } = ctx;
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

  // An address the provider hasn't verified proves nothing: it is kept on the identity only, never
  // as the account's email, so it can't claim the address before its owner (who would then sign in
  // to an account this identity is linked to) and can't link to an existing account.
  const verifiedEmail = profile.email && profile.emailVerified ? profile.email : null;
  let user = verifiedEmail ? await findUserByEmail(c, verifiedEmail) : undefined;
  const linking = !!user;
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
      { email: verifiedEmail, user_metadata: { full_name: profile.name, avatar_url: profile.avatarUrl } },
      `oauth:${providerName}`,
    );
    user = (
      await c.query(
        `INSERT INTO auth.users (email, email_confirmed_at, user_metadata, last_sign_in_at)
         VALUES ($1, CASE WHEN $2 THEN now() END, $3, now()) RETURNING *`,
        [
          verifiedEmail,
          verifiedEmail !== null,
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
  // A new way into an existing account: tell its owner.
  if (linking) ctx.auth.notices.send(user, 'identity_linked', { provider: providerLabel(providerName) });
  return user;
}
