import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { SignJWT } from 'jose';
import { audit, claimsFor, requireService, requireUser, type Ctx } from '../context.js';
import { ApiError } from '../rest/query.js';
import { OAUTH_CLIENT, type Aal } from './session.js';
import { findUserById, isBanned, sha256, type UserRow } from './users.js';

/**
 * BautaBase as an OAuth 2.1 / OpenID Connect provider (gap batch 6): other apps, including MCP clients
 * and AI agents, sign their users in with BautaBase accounts. Authorization code flow with PKCE (S256)
 * only; no implicit flow, no password grant for apps. The project's own site hosts the consent
 * screen at AUTH_OAUTH_SERVER_AUTHORIZATION_PATH and calls the authorization endpoints below.
 */

export const OAUTH_SCOPES = ['openid', 'email', 'profile', 'phone'] as const;
const AUTHORIZATION_TTL_SEC = 600;
const CODE_TTL_SEC = 300;

interface ClientRow {
  id: string;
  client_id: string;
  client_secret_hash: string | null;
  client_type: 'public' | 'confidential';
  name: string;
  redirect_uris: string[];
  grant_types: string[];
  logo_uri: string | null;
  client_uri: string | null;
  registration_type: 'manual' | 'dynamic';
  created_at: Date;
  updated_at: Date;
}

/** OAuth error response (RFC 6749 section 5.2), not BautaBase's usual error shape: OAuth clients parse this. */
class OAuthError extends Error {
  constructor(
    readonly status: number,
    readonly error: string,
    description: string,
  ) {
    super(description);
  }
}

const newSecret = () => `bauta_cs_${randomBytes(32).toString('base64url')}`;

/** The app's view of a client: never the secret hash. */
function publicClient(c: ClientRow, secret?: string) {
  return {
    client_id: c.client_id,
    client_type: c.client_type,
    client_name: c.name,
    redirect_uris: c.redirect_uris,
    grant_types: c.grant_types,
    token_endpoint_auth_method: c.client_type === 'public' ? 'none' : 'client_secret_basic',
    logo_uri: c.logo_uri,
    client_uri: c.client_uri,
    registration_type: c.registration_type,
    created_at: c.created_at,
    updated_at: c.updated_at,
    ...(secret && { client_secret: secret }),
  };
}

/**
 * A redirect URI an app may register: https anywhere, http only on the loopback interface (native
 * apps, RFC 8252), or a private-use scheme with a dot (com.example.app:/callback). No fragments.
 */
export function redirectUriProblem(uri: unknown): string | null {
  if (typeof uri !== 'string' || uri.length > 2000) return 'must be a URL';
  let u: URL;
  try {
    u = new URL(uri);
  } catch {
    return 'must be an absolute URL';
  }
  if (u.hash) return 'must not contain a fragment';
  if (u.protocol === 'https:') return null;
  if (u.protocol === 'http:')
    return ['localhost', '127.0.0.1', '[::1]'].includes(u.hostname) ? null : 'must use https (http only for localhost)';
  const scheme = u.protocol.slice(0, -1);
  if (['javascript', 'data', 'file', 'vbscript', 'blob', 'about'].includes(scheme)) return 'uses a forbidden scheme';
  return scheme.includes('.') ? null : 'custom schemes must be reverse domain names (com.example.app)';
}

/** Validate an app definition from the admin API or dynamic registration. */
function clientFields(body: Record<string, unknown>, partial = false) {
  const out: Partial<{
    name: string;
    redirect_uris: string[];
    client_type: 'public' | 'confidential';
    logo_uri: string | null;
    client_uri: string | null;
  }> = {};
  const name = body.client_name ?? body.name;
  if (name !== undefined || !partial) {
    if (typeof name !== 'string' || !name.trim() || name.length > 100)
      throw new ApiError(400, 'client_name is required (at most 100 characters)', 'invalid_client_metadata');
    out.name = name.trim();
  }
  if (body.redirect_uris !== undefined || !partial) {
    const uris = body.redirect_uris;
    if (!Array.isArray(uris) || uris.length < 1 || uris.length > 20)
      throw new ApiError(400, 'redirect_uris must list 1 to 20 URLs', 'invalid_redirect_uri');
    for (const u of uris) {
      const problem = redirectUriProblem(u);
      if (problem)
        throw new ApiError(400, `Redirect URI ${String(u).slice(0, 200)} ${problem}`, 'invalid_redirect_uri');
    }
    out.redirect_uris = [...new Set(uris as string[])];
  }
  const type =
    body.client_type ?? (body.token_endpoint_auth_method === 'none' ? 'public' : partial ? undefined : 'confidential');
  if (type !== undefined) {
    if (type !== 'public' && type !== 'confidential')
      throw new ApiError(400, 'client_type must be public or confidential', 'invalid_client_metadata');
    out.client_type = type;
  }
  for (const k of ['logo_uri', 'client_uri'] as const) {
    const v = body[k];
    if (v === undefined) continue;
    if (v === null || v === '') {
      out[k] = null;
      continue;
    }
    if (typeof v !== 'string' || !/^https:\/\//.test(v) || v.length > 2000)
      throw new ApiError(400, `${k} must be an https URL`, 'invalid_client_metadata');
    out[k] = v;
  }
  return out;
}

export function oauthServerRoutes(app: FastifyInstance, ctx: Ctx) {
  const { db, cfg } = ctx;
  const conf = () => cfg.auth.oauthServer;
  const issuer = () => `${cfg.auth.externalUrl}/auth/v1`;

  const requireEnabled = () => {
    if (!conf().enabled)
      throw new ApiError(404, 'The OAuth server is turned off (AUTH_OAUTH_SERVER_ENABLED)', 'oauth_server_disabled');
  };

  const clientById = async (clientId: unknown) =>
    typeof clientId === 'string' && /^[0-9a-f-]{36}$/i.test(clientId)
      ? ((await db.query(`SELECT * FROM auth.oauth_clients WHERE client_id = $1`, [clientId])).rows[0] as
          ClientRow | undefined)
      : undefined;

  async function createClient(
    fields: ReturnType<typeof clientFields>,
    registration: 'manual' | 'dynamic',
  ): Promise<{ row: ClientRow; secret?: string }> {
    const id = randomUUID();
    const secret = fields.client_type === 'confidential' ? newSecret() : undefined;
    const row = (
      await db.query(
        `INSERT INTO auth.oauth_clients (id, client_id, client_secret_hash, client_type, name, redirect_uris,
                                         logo_uri, client_uri, registration_type)
         VALUES ($1::uuid, $1::text, $2, $3, $4, $5, $6, $7, $8) RETURNING *`,
        [
          id,
          secret ? sha256(secret) : null,
          fields.client_type,
          fields.name,
          fields.redirect_uris,
          fields.logo_uri ?? null,
          fields.client_uri ?? null,
          registration,
        ],
      )
    ).rows[0] as ClientRow;
    return { row, secret };
  }

  // ------------------------------------------------------------------ discovery

  const discovery = () => {
    requireEnabled();
    const signer = ctx.jwt.ring?.signer();
    const base = issuer();
    return {
      issuer: base,
      authorization_endpoint: `${base}/oauth/authorize`,
      token_endpoint: `${base}/oauth/token`,
      userinfo_endpoint: `${base}/oauth/userinfo`,
      jwks_uri: `${base}/.well-known/jwks.json`,
      ...(conf().dynamicRegistration && { registration_endpoint: `${base}/oauth/clients/register` }),
      // openid needs an asymmetric signing key: apps verify ID tokens with the public JWKS.
      scopes_supported: signer ? [...OAUTH_SCOPES] : OAUTH_SCOPES.filter((s) => s !== 'openid'),
      response_types_supported: ['code'],
      response_modes_supported: ['query'],
      grant_types_supported: ['authorization_code', 'refresh_token'],
      code_challenge_methods_supported: ['S256'],
      token_endpoint_auth_methods_supported: ['client_secret_basic', 'client_secret_post', 'none'],
      subject_types_supported: ['public'],
      id_token_signing_alg_values_supported: signer ? [signer.algorithm] : [],
      claims_supported: [
        'sub',
        'iss',
        'aud',
        'exp',
        'iat',
        'auth_time',
        'nonce',
        'email',
        'email_verified',
        'phone_number',
        'phone_number_verified',
        'name',
        'picture',
      ],
    };
  };
  app.get('/auth/v1/.well-known/openid-configuration', async () => discovery());
  app.get('/auth/v1/.well-known/oauth-authorization-server', async () => discovery());

  // ------------------------------------------------------------------ authorization

  /**
   * Step 1: the app sends the browser here. Errors before the redirect URI is known to be the app's
   * are shown as JSON (never redirected to an unverified URL); later errors go back to the app.
   */
  app.get('/auth/v1/oauth/authorize', async (req, reply) => {
    requireEnabled();
    const q = req.query as Record<string, string | undefined>;
    const client = await clientById(q.client_id);
    if (!client) throw new ApiError(400, 'Unknown client_id', 'invalid_client');
    const redirectUri = q.redirect_uri ?? (client.redirect_uris.length === 1 ? client.redirect_uris[0] : undefined);
    if (!redirectUri || !client.redirect_uris.includes(redirectUri))
      throw new ApiError(400, 'redirect_uri is not registered for this app', 'invalid_redirect_uri');

    const back = (error: string, description: string) => {
      const u = new URL(redirectUri);
      u.searchParams.set('error', error);
      u.searchParams.set('error_description', description);
      if (q.state) u.searchParams.set('state', q.state);
      u.searchParams.set('iss', issuer());
      return reply.redirect(u.toString(), 302);
    };
    if (q.response_type !== 'code') return back('unsupported_response_type', 'Only response_type=code is supported');
    if (!q.code_challenge || !/^[A-Za-z0-9_-]{43,128}$/.test(q.code_challenge))
      return back('invalid_request', 'PKCE is required: send code_challenge (S256)');
    if ((q.code_challenge_method ?? 'plain') !== 'S256')
      return back('invalid_request', 'code_challenge_method must be S256');
    const requested = (q.scope ?? 'email').split(/[\s+]+/).filter(Boolean);
    const supported = discovery().scopes_supported as string[];
    const unknown = requested.filter((s) => !supported.includes(s));
    if (unknown.length) return back('invalid_scope', `Unsupported scope: ${unknown.join(' ')}`);
    if ((q.state?.length ?? 0) > 2000 || (q.nonce?.length ?? 0) > 500)
      return back('invalid_request', 'state or nonce is too long');

    const id = (
      await db.query(
        `INSERT INTO auth.oauth_authorizations
           (client_id, redirect_uri, scope, state, nonce, code_challenge, code_challenge_method, expires_at)
         VALUES ($1, $2, $3, $4, $5, $6, 'S256', now() + make_interval(secs => $7)) RETURNING id`,
        [
          client.id,
          redirectUri,
          [...new Set(requested)].join(' '),
          q.state ?? null,
          q.nonce ?? null,
          q.code_challenge,
          AUTHORIZATION_TTL_SEC,
        ],
      )
    ).rows[0].id as string;
    const consent = new URL(conf().authorizationPath, cfg.auth.siteUrl);
    consent.searchParams.set('authorization_id', id);
    return reply.redirect(consent.toString(), 302);
  });

  /** A pending request, claimed by the first signed-in user who opens it. */
  async function pendingFor(id: string, userId: string) {
    if (!/^[0-9a-f-]{36}$/i.test(id)) throw new ApiError(404, 'Authorization request not found', 'not_found');
    const row = (
      await db.query(
        `UPDATE auth.oauth_authorizations SET user_id = coalesce(user_id, $2)
          WHERE id = $1 AND status = 'pending' AND expires_at > now() AND (user_id IS NULL OR user_id = $2)
          RETURNING *`,
        [id, userId],
      )
    ).rows[0];
    if (!row) throw new ApiError(404, 'Authorization request not found or expired', 'not_found');
    const client = (await db.query(`SELECT * FROM auth.oauth_clients WHERE id = $1`, [row.client_id])).rows[0] as
      ClientRow | undefined;
    if (!client) throw new ApiError(404, 'Authorization request not found', 'not_found');
    return { row, client };
  }

  /** Approve: a single-use code goes back to the app's redirect URI. */
  async function approve(
    row: { id: string; redirect_uri: string; state: string | null; scope: string; client_id: string },
    userId: string,
    aal: Aal,
  ) {
    const code = randomBytes(32).toString('base64url');
    await db.query(
      `UPDATE auth.oauth_authorizations
          SET status = 'approved', code_hash = $2, aal = $3, approved_at = now(),
              expires_at = now() + make_interval(secs => $4)
        WHERE id = $1`,
      [row.id, sha256(code), aal, CODE_TTL_SEC],
    );
    const scopes = row.scope.split(' ').filter(Boolean);
    await db.query(
      `INSERT INTO auth.oauth_consents (user_id, client_id, scopes) VALUES ($1, $2, $3)
       ON CONFLICT (user_id, client_id) DO UPDATE
         SET scopes = ARRAY(SELECT DISTINCT unnest(auth.oauth_consents.scopes || EXCLUDED.scopes)), granted_at = now()`,
      [userId, row.client_id, scopes],
    );
    const u = new URL(row.redirect_uri);
    u.searchParams.set('code', code);
    if (row.state) u.searchParams.set('state', row.state);
    u.searchParams.set('iss', issuer());
    return u.toString();
  }

  // Step 2: the consent screen loads the request. A user who already granted these scopes to the app
  // goes straight back to it.
  app.get('/auth/v1/oauth/authorizations/:id', async (req) => {
    requireEnabled();
    const claims = await requireUser(ctx, req);
    const { row, client } = await pendingFor((req.params as { id: string }).id, claims.sub);
    const scopes = (row.scope as string).split(' ').filter(Boolean);
    const consent = (
      await db.query(`SELECT scopes FROM auth.oauth_consents WHERE user_id = $1 AND client_id = $2`, [
        claims.sub,
        row.client_id,
      ])
    ).rows[0];
    if (consent && scopes.every((s) => (consent.scopes as string[]).includes(s)))
      return { redirect_url: await approve(row, claims.sub, (claims.aal as Aal) ?? 'aal1') };
    const user = await findUserById(db, claims.sub);
    return {
      authorization_id: row.id,
      redirect_uri: row.redirect_uri,
      scope: row.scope,
      client: {
        client_id: client.client_id,
        client_name: client.name,
        client_uri: client.client_uri,
        logo_uri: client.logo_uri,
      },
      user: { id: claims.sub, email: user?.email ?? null },
      expires_at: row.expires_at,
    };
  });

  // Step 3: the user approves or denies.
  app.post('/auth/v1/oauth/authorizations/:id/consent', async (req) => {
    requireEnabled();
    const claims = await requireUser(ctx, req);
    const action = ((req.body ?? {}) as { action?: unknown }).action;
    if (action !== 'approve' && action !== 'deny')
      throw new ApiError(400, 'action must be approve or deny', 'validation_failed');
    const { row } = await pendingFor((req.params as { id: string }).id, claims.sub);
    if (action === 'approve') {
      // Adaptive MFA: granting an app tokens from a risky session.
      await ctx.auth.risk?.sensitive(req, claims, 'oauth_consent', {
        nonce: (req.body as { nonce?: unknown } | undefined)?.nonce,
      });
      return { redirect_url: await approve(row, claims.sub, (claims.aal as Aal) ?? 'aal1') };
    }
    await db.query(`UPDATE auth.oauth_authorizations SET status = 'denied' WHERE id = $1`, [row.id]);
    const u = new URL(row.redirect_uri);
    u.searchParams.set('error', 'access_denied');
    u.searchParams.set('error_description', 'The user denied the request');
    if (row.state) u.searchParams.set('state', row.state);
    u.searchParams.set('iss', issuer());
    return { redirect_url: u.toString() };
  });

  // ------------------------------------------------------------------ token endpoint

  /** Client authentication: HTTP Basic or client_secret_post for confidential apps; public apps send only their id. */
  async function authenticateClient(req: FastifyRequest, body: Record<string, string>) {
    let id = body.client_id;
    let secret = body.client_secret;
    const header = req.headers.authorization;
    if (header?.startsWith('Basic ')) {
      const decoded = Buffer.from(header.slice(6), 'base64').toString();
      const i = decoded.indexOf(':');
      if (i < 0) throw new OAuthError(401, 'invalid_client', 'Malformed Basic credentials');
      id = decodeURIComponent(decoded.slice(0, i));
      secret = decodeURIComponent(decoded.slice(i + 1));
    }
    const client = await clientById(id);
    if (!client) throw new OAuthError(401, 'invalid_client', 'Unknown client');
    if (client.client_type === 'confidential') {
      const want = Buffer.from(client.client_secret_hash ?? '', 'hex');
      const got = createHash('sha256')
        .update(secret ?? '')
        .digest();
      if (!secret || want.length !== got.length || !timingSafeEqual(want, got))
        throw new OAuthError(401, 'invalid_client', 'Client authentication failed');
    }
    return client;
  }

  /** ID token: signed with the project's asymmetric key, so the app verifies it with the public JWKS. */
  async function idToken(user: UserRow, client: ClientRow, scopes: string[], nonce: string | null, authTime: number) {
    const signer = ctx.jwt.ring?.signer();
    if (!signer) return undefined;
    const meta = (user.user_metadata ?? {}) as Record<string, unknown>;
    const now = Math.floor(Date.now() / 1000);
    return new SignJWT({
      ...(nonce && { nonce }),
      auth_time: authTime,
      ...profileClaims(user, scopes, meta),
    })
      .setProtectedHeader({ alg: signer.algorithm, typ: 'JWT', kid: signer.kid })
      .setIssuer(issuer())
      .setSubject(user.id)
      .setAudience(client.client_id)
      .setIssuedAt(now)
      .setExpirationTime(now + cfg.accessTokenTtlSec)
      .sign(signer.privateKey);
  }

  function profileClaims(user: UserRow, scopes: string[], meta: Record<string, unknown>) {
    const out: Record<string, unknown> = {};
    if (scopes.includes('email') && user.email) {
      out.email = user.email;
      out.email_verified = Boolean(user.email_confirmed_at);
    }
    if (scopes.includes('phone') && user.phone) {
      out.phone_number = user.phone;
      out.phone_number_verified = Boolean(user.phone_confirmed_at);
    }
    if (scopes.includes('profile')) {
      const name = meta.full_name ?? meta.name;
      if (typeof name === 'string') out.name = name;
      const picture = meta.avatar_url ?? meta.picture;
      if (typeof picture === 'string') out.picture = picture;
    }
    return out;
  }

  async function token(req: FastifyRequest, reply: FastifyReply) {
    reply.header('cache-control', 'no-store');
    try {
      requireEnabled();
      const body = Object.fromEntries(
        Object.entries((req.body ?? {}) as Record<string, unknown>).filter(([, v]) => typeof v === 'string'),
      ) as Record<string, string>;
      const client = await authenticateClient(req, body);

      if (body.grant_type === 'authorization_code') {
        if (!body.code || !body.code_verifier)
          throw new OAuthError(400, 'invalid_request', 'code and code_verifier are required');
        // Single use: the code is spent here whether or not the rest succeeds.
        const row = (
          await db.query(
            `UPDATE auth.oauth_authorizations SET status = 'used'
              WHERE code_hash = $1 AND status = 'approved' RETURNING *`,
            [sha256(body.code)],
          )
        ).rows[0];
        if (!row || row.expires_at < new Date() || row.client_id !== client.id)
          throw new OAuthError(400, 'invalid_grant', 'The authorization code is invalid or expired');
        if ((body.redirect_uri ?? row.redirect_uri) !== row.redirect_uri)
          throw new OAuthError(400, 'invalid_grant', 'redirect_uri does not match the authorization request');
        const challenge = createHash('sha256').update(body.code_verifier).digest('base64url');
        if (challenge !== row.code_challenge) throw new OAuthError(400, 'invalid_grant', 'PKCE verification failed');
        const user = await findUserById(db, row.user_id);
        if (!user || isBanned(user)) throw new OAuthError(400, 'invalid_grant', 'The user is unavailable');
        const scope = row.scope as string;
        const session = await ctx.auth.sessions.issue(db, user, {
          method: 'oauth_provider/authorization_code',
          aal: (row.aal as Aal) ?? 'aal1',
          req,
          clientId: client.id,
          scope,
        });
        const scopes = scope.split(' ');
        const id_token = scopes.includes('openid')
          ? await idToken(user, client, scopes, row.nonce, Math.floor(new Date(row.approved_at).getTime() / 1000))
          : undefined;
        return {
          access_token: session.access_token,
          token_type: 'Bearer',
          expires_in: session.expires_in,
          refresh_token: session.refresh_token,
          scope,
          ...(id_token && { id_token }),
        };
      }

      if (body.grant_type === 'refresh_token') {
        if (!body.refresh_token) throw new OAuthError(400, 'invalid_request', 'refresh_token is required');
        const grant = ctx.auth.grants.get('refresh_token')!;
        try {
          const session = (await grant(req, { refresh_token: body.refresh_token, [OAUTH_CLIENT]: client.id })) as {
            access_token: string;
            expires_in: number;
            refresh_token: string;
            scope?: string;
          };
          return {
            access_token: session.access_token,
            token_type: 'Bearer',
            expires_in: session.expires_in,
            refresh_token: session.refresh_token,
            scope: session.scope ?? '',
          };
        } catch (e) {
          if (e instanceof ApiError && e.status < 500) throw new OAuthError(400, 'invalid_grant', e.message);
          throw e;
        }
      }
      throw new OAuthError(400, 'unsupported_grant_type', 'Use authorization_code or refresh_token');
    } catch (e) {
      if (e instanceof OAuthError) {
        if (e.status === 401) reply.header('www-authenticate', 'Basic realm="bauta"');
        return reply.code(e.status).send({ error: e.error, error_description: e.message });
      }
      if (e instanceof ApiError && e.status === 404)
        return reply.code(404).send({ error: 'not_found', error_description: e.message });
      throw e;
    }
  }

  // OAuth clients send the token request as a form; JSON is accepted too.
  void app.register(async (scope) => {
    scope.addContentTypeParser(
      'application/x-www-form-urlencoded',
      { parseAs: 'string', bodyLimit: 64 * 1024 },
      (_req, body, done) => done(null, Object.fromEntries(new URLSearchParams(body as string))),
    );
    scope.post('/auth/v1/oauth/token', token);
    scope.post('/auth/v1/oauth/userinfo', userinfo);
  });

  // ------------------------------------------------------------------ userinfo

  async function userinfo(req: FastifyRequest) {
    requireEnabled();
    const claims = await claimsFor(ctx, req);
    if (claims.role !== 'authenticated' || !claims.sub)
      throw new ApiError(401, 'A user access token is required', 'not_signed_in');
    const user = await findUserById(db, String(claims.sub));
    if (!user) throw new ApiError(401, 'User not found', 'not_signed_in');
    // A token issued to an app shows only what its scopes allow; the user's own token shows everything.
    const scopes =
      typeof claims.client_id === 'string' ? String(claims.scope ?? '').split(' ') : ['email', 'phone', 'profile'];
    return { sub: user.id, ...profileClaims(user, scopes, (user.user_metadata ?? {}) as Record<string, unknown>) };
  }
  app.get('/auth/v1/oauth/userinfo', userinfo);

  // ------------------------------------------------------------------ dynamic client registration (RFC 7591)

  app.post('/auth/v1/oauth/clients/register', async (req, reply) => {
    requireEnabled();
    if (!conf().dynamicRegistration)
      throw new ApiError(
        403,
        'Dynamic client registration is turned off (AUTH_OAUTH_SERVER_DYNAMIC_REGISTRATION)',
        'registration_disabled',
      );
    const body = (req.body ?? {}) as Record<string, unknown>;
    const grants = body.grant_types;
    if (
      grants !== undefined &&
      (!Array.isArray(grants) || grants.some((g) => g !== 'authorization_code' && g !== 'refresh_token'))
    )
      throw new ApiError(400, 'grant_types may list authorization_code and refresh_token', 'invalid_client_metadata');
    const { row, secret } = await createClient(clientFields(body), 'dynamic');
    req.log.info({ client_id: row.client_id }, 'oauth client registered dynamically');
    return reply.code(201).send({
      ...publicClient(row, secret),
      client_id_issued_at: Math.floor(row.created_at.getTime() / 1000),
      ...(secret && { client_secret_expires_at: 0 }),
    });
  });

  // ------------------------------------------------------------------ admin: OAuth apps

  app.get('/auth/v1/admin/oauth/clients', async (req) => {
    await requireService(ctx, req);
    const rows = (
      await db.query(
        `SELECT c.*, (SELECT count(*)::int FROM auth.oauth_consents g WHERE g.client_id = c.id) AS users
           FROM auth.oauth_clients c ORDER BY c.created_at DESC`,
      )
    ).rows as (ClientRow & { users: number })[];
    // Studio shows the endpoints alongside the apps, or that the server is off.
    return {
      clients: rows.map((r) => ({ ...publicClient(r), users: r.users })),
      server: conf().enabled ? discovery() : null,
    };
  });

  app.post('/auth/v1/admin/oauth/clients', async (req, reply) => {
    const admin = await requireService(ctx, req);
    const { row, secret } = await createClient(clientFields((req.body ?? {}) as Record<string, unknown>), 'manual');
    await audit(ctx, req, admin, 'auth.oauth_client.create', row.client_id, { name: row.name });
    return reply.code(201).send(publicClient(row, secret));
  });

  const adminClient = async (req: FastifyRequest) => {
    const c = await clientById((req.params as { id: string }).id);
    if (!c) throw new ApiError(404, 'OAuth app not found', 'not_found');
    return c;
  };

  app.get('/auth/v1/admin/oauth/clients/:id', async (req) => {
    await requireService(ctx, req);
    return publicClient(await adminClient(req));
  });

  app.put('/auth/v1/admin/oauth/clients/:id', async (req) => {
    const admin = await requireService(ctx, req);
    const c = await adminClient(req);
    const f = clientFields((req.body ?? {}) as Record<string, unknown>, true);
    if (f.client_type && f.client_type !== c.client_type)
      throw new ApiError(400, 'An app’s type can’t change; create a new app', 'validation_failed');
    const row = (
      await db.query(
        `UPDATE auth.oauth_clients SET name = coalesce($2, name), redirect_uris = coalesce($3, redirect_uris),
                logo_uri = CASE WHEN $4 THEN $5 ELSE logo_uri END,
                client_uri = CASE WHEN $6 THEN $7 ELSE client_uri END, updated_at = now()
          WHERE id = $1 RETURNING *`,
        [
          c.id,
          f.name ?? null,
          f.redirect_uris ?? null,
          'logo_uri' in f,
          f.logo_uri ?? null,
          'client_uri' in f,
          f.client_uri ?? null,
        ],
      )
    ).rows[0] as ClientRow;
    await audit(ctx, req, admin, 'auth.oauth_client.update', c.client_id, { fields: Object.keys(f) });
    return publicClient(row);
  });

  app.post('/auth/v1/admin/oauth/clients/:id/regenerate_secret', async (req) => {
    const admin = await requireService(ctx, req);
    const c = await adminClient(req);
    if (c.client_type !== 'confidential')
      throw new ApiError(400, 'Public apps have no secret (they use PKCE)', 'validation_failed');
    const secret = newSecret();
    const row = (
      await db.query(
        `UPDATE auth.oauth_clients SET client_secret_hash = $2, updated_at = now() WHERE id = $1 RETURNING *`,
        [c.id, sha256(secret)],
      )
    ).rows[0] as ClientRow;
    await audit(ctx, req, admin, 'auth.oauth_client.regenerate_secret', c.client_id, {});
    return publicClient(row, secret);
  });

  app.delete('/auth/v1/admin/oauth/clients/:id', async (req, reply) => {
    const admin = await requireService(ctx, req);
    const c = await adminClient(req);
    // Deleting the app ends every session it holds (refresh tokens cascade).
    const ended = (
      await db.query(`SELECT DISTINCT family FROM auth.refresh_tokens WHERE oauth_client_id = $1 AND NOT revoked`, [
        c.id,
      ])
    ).rows;
    await db.query(`DELETE FROM auth.oauth_clients WHERE id = $1`, [c.id]);
    for (const r of ended) ctx.jwt.revoked?.add(String(r.family));
    await audit(ctx, req, admin, 'auth.oauth_client.delete', c.client_id, { name: c.name });
    return reply.code(204).send();
  });

  // ------------------------------------------------------------------ the user's own grants

  app.get('/auth/v1/user/oauth/grants', async (req) => {
    const claims = await requireUser(ctx, req);
    const rows = (
      await db.query(
        `SELECT c.client_id, c.name, c.client_uri, c.logo_uri, g.scopes, g.granted_at
           FROM auth.oauth_consents g JOIN auth.oauth_clients c ON c.id = g.client_id
          WHERE g.user_id = $1 ORDER BY g.granted_at DESC`,
        [claims.sub],
      )
    ).rows;
    return rows.map((r) => ({
      client: { client_id: r.client_id, client_name: r.name, client_uri: r.client_uri, logo_uri: r.logo_uri },
      scopes: r.scopes,
      granted_at: r.granted_at,
    }));
  });

  // Revoking a grant ends the app's sessions for this user; it must ask again next time.
  app.delete('/auth/v1/user/oauth/grants', async (req, reply) => {
    const claims = await requireUser(ctx, req);
    const client = await clientById((req.query as { client_id?: string }).client_id);
    if (!client) throw new ApiError(404, 'No grant for that app', 'not_found');
    const gone = await db.query(`DELETE FROM auth.oauth_consents WHERE user_id = $1 AND client_id = $2`, [
      claims.sub,
      client.id,
    ]);
    if (!gone.rowCount) throw new ApiError(404, 'No grant for that app', 'not_found');
    const ended = (
      await db.query(
        `UPDATE auth.refresh_tokens SET revoked = true
          WHERE user_id = $1 AND oauth_client_id = $2 AND NOT revoked RETURNING family`,
        [claims.sub, client.id],
      )
    ).rows;
    for (const r of new Set(ended.map((r) => String(r.family)))) ctx.jwt.revoked?.add(r);
    return reply.code(204).send();
  });
}
