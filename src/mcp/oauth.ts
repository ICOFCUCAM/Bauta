import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { audit, requireService, type Ctx } from '../context.js';
import { ApiError } from '../rest/query.js';
import { hashToken, ROLES, type AdminActor, type Permission, type RoleName } from '../admin/access.js';

/**
 * Sign-in for MCP clients (gap batch 7): Claude.ai, ChatGPT and other AI apps connect to /mcp
 * the way the MCP authorization spec describes, instead of a member pasting an access token.
 *
 * 1. /mcp answers 401 with `WWW-Authenticate: Bearer resource_metadata=...`, pointing at the
 *    protected resource metadata (RFC 9728), which names this server as the authorization server.
 * 2. The app registers itself (dynamic client registration, RFC 7591) and sends the member to
 *    /admin/v1/oauth/authorize, which hands over to Studio's consent screen.
 * 3. The member signs in to Studio (with MFA), sees the app and what it may do, and approves —
 *    full access or read only, never more than their role allows.
 * 4. The app trades the code (with PKCE) for a one-hour access token and a refresh token that
 *    rotates on every use. Members see and disconnect their connected apps from their account.
 */

const CODE_MINUTES = 5;
const REQUEST_MINUTES = 15;
const ACCESS_SECONDS = 3600;
const REFRESH_DAYS = 30;
const MAX_CLIENTS = 500;
const REFRESH_RE = /^stp_mcr_[A-Za-z0-9_-]{43}$/;
const SCOPES = ['mcp', 'mcp:read'] as const;

const b64url = (b: Buffer) => b.toString('base64url');
const s256 = (v: string) => b64url(createHash('sha256').update(v).digest());

class OAuthError extends Error {
  constructor(
    readonly error: string,
    message: string,
    readonly status = 400,
  ) {
    super(message);
  }
}

/** Where an app may send the member back: https anywhere, or http only to this machine. */
function checkRedirect(raw: unknown): string {
  let u: URL;
  try {
    u = new URL(String(raw));
  } catch {
    throw new OAuthError('invalid_redirect_uri', `Not a URL: ${String(raw).slice(0, 100)}`);
  }
  const loopback = ['localhost', '127.0.0.1', '[::1]'].includes(u.hostname);
  if (u.protocol !== 'https:' && !(u.protocol === 'http:' && loopback))
    throw new OAuthError('invalid_redirect_uri', 'Redirect URIs must use https (http only for localhost)');
  if (u.hash || u.username || u.password)
    throw new OAuthError('invalid_redirect_uri', 'Redirect URIs cannot have a fragment or credentials');
  return u.toString();
}

/** The permissions a connection gets: the member's role, or only its read permissions. */
export function mcpPermissions(role: RoleName, readOnly: boolean): Permission[] {
  const all = ROLES[role] as readonly Permission[];
  return readOnly ? all.filter((p) => p.endsWith(':read')) : [...all];
}

export function mcpOAuthRoutes(app: FastifyInstance, ctx: Ctx) {
  const { db, cfg } = ctx;
  const base = () => cfg.auth.externalUrl.replace(/\/$/, '');
  const signKey = createHmac('sha256', cfg.jwtSecret).update('bauta-mcp-authorize-request').digest();
  const sign = (data: string) => b64url(createHmac('sha256', signKey).update(data).digest());

  const metadata = () => ({
    issuer: base(),
    authorization_endpoint: `${base()}/admin/v1/oauth/authorize`,
    token_endpoint: `${base()}/admin/v1/oauth/token`,
    registration_endpoint: `${base()}/admin/v1/oauth/register`,
    revocation_endpoint: `${base()}/admin/v1/oauth/revoke`,
    response_types_supported: ['code'],
    grant_types_supported: ['authorization_code', 'refresh_token'],
    code_challenge_methods_supported: ['S256'],
    token_endpoint_auth_methods_supported: ['none'],
    scopes_supported: [...SCOPES],
    service_documentation: `${base()}/docs/api-access`,
  });
  const resourceMetadata = () => ({
    resource: `${base()}/mcp`,
    authorization_servers: [base()],
    scopes_supported: [...SCOPES],
    bearer_methods_supported: ['header'],
    resource_name: 'Bauta MCP server',
    resource_documentation: `${base()}/docs/mcp`,
  });

  const enabled = () => {
    if (!cfg.mcp.enabled) throw new OAuthError('not_found', 'The MCP server is turned off', 404);
  };

  app.get('/.well-known/oauth-protected-resource', async () => resourceMetadata());
  app.get('/.well-known/oauth-protected-resource/mcp', async () => resourceMetadata());
  app.get('/.well-known/oauth-authorization-server', async () => metadata());

  // Tell MCP clients where to sign in when they arrive without (or with an expired) token.
  app.addHook('onSend', async (req, reply, payload) => {
    if (req.routeOptions.url === '/mcp' && reply.statusCode === 401 && cfg.mcp.enabled)
      reply.header(
        'www-authenticate',
        `Bearer resource_metadata="${base()}/.well-known/oauth-protected-resource/mcp", scope="mcp"`,
      );
    return payload;
  });

  const oauthReply = (reply: FastifyReply, e: unknown) => {
    if (e instanceof OAuthError) return reply.code(e.status).send({ error: e.error, error_description: e.message });
    throw e;
  };

  // ------------------------------------------------------------------ registration (RFC 7591)

  app.post('/admin/v1/oauth/register', async (req, reply) => {
    try {
      enabled();
      const b = (req.body ?? {}) as Record<string, unknown>;
      const uris = b.redirect_uris;
      if (!Array.isArray(uris) || uris.length < 1 || uris.length > 10)
        throw new OAuthError('invalid_redirect_uri', 'redirect_uris must list 1 to 10 URIs');
      const redirects = uris.map(checkRedirect);
      if (b.token_endpoint_auth_method !== undefined && b.token_endpoint_auth_method !== 'none')
        throw new OAuthError('invalid_client_metadata', 'Only public clients (token_endpoint_auth_method "none")');
      const name =
        String(b.client_name ?? 'MCP client')
          .replace(/[\p{Cc}<>]/gu, '')
          .trim()
          .slice(0, 100) || 'MCP client';
      let clientUri: string | null = null;
      if (typeof b.client_uri === 'string') {
        try {
          const u = new URL(b.client_uri);
          if (u.protocol === 'https:') clientUri = u.toString();
        } catch {
          /* ignored */
        }
      }
      // Registration is open, so the table can't grow without bound: unused clients go first.
      await db.query(
        `DELETE FROM bauta.mcp_oauth_clients c WHERE c.created_at < now() - interval '1 day'
            AND c.last_used_at IS NULL AND NOT EXISTS (SELECT 1 FROM bauta.mcp_oauth_grants g WHERE g.client_id = c.id)`,
      );
      const count = (await db.query(`SELECT count(*)::int AS n FROM bauta.mcp_oauth_clients`)).rows[0].n;
      if (count >= MAX_CLIENTS) throw new OAuthError('temporarily_unavailable', 'Too many registered clients', 429);
      const clientId = `mcp_${b64url(randomBytes(18))}`;
      await db.query(
        `INSERT INTO bauta.mcp_oauth_clients (client_id, name, redirect_uris, client_uri) VALUES ($1, $2, $3, $4)`,
        [clientId, name, redirects, clientUri],
      );
      return reply.code(201).send({
        client_id: clientId,
        client_id_issued_at: Math.floor(Date.now() / 1000),
        client_name: name,
        redirect_uris: redirects,
        ...(clientUri && { client_uri: clientUri }),
        grant_types: ['authorization_code', 'refresh_token'],
        response_types: ['code'],
        token_endpoint_auth_method: 'none',
      });
    } catch (e) {
      return oauthReply(reply, e);
    }
  });

  // ------------------------------------------------------------------ authorize → Studio consent

  const clientOf = async (clientId: unknown) => {
    const r = await db.query(
      `SELECT id, client_id, name, redirect_uris, client_uri FROM bauta.mcp_oauth_clients WHERE client_id = $1`,
      [String(clientId ?? '')],
    );
    if (!r.rowCount) throw new OAuthError('invalid_client', 'Unknown client: register it first');
    return r.rows[0] as {
      id: string;
      client_id: string;
      name: string;
      redirect_uris: string[];
      client_uri: string | null;
    };
  };

  interface AuthRequest {
    client_id: string;
    redirect_uri: string;
    state: string | null;
    code_challenge: string;
    scope: string;
    resource: string | null;
    exp: number;
  }

  /** A signed, short-lived copy of the request, carried through Studio's consent screen. */
  const seal = (r: AuthRequest) => {
    const data = b64url(Buffer.from(JSON.stringify(r)));
    return `${data}.${sign(data)}`;
  };
  const unseal = (raw: unknown): AuthRequest => {
    const [data, mac] = String(raw ?? '').split('.');
    const bad = new ApiError(400, 'This connection request expired: start again from the app', 'invalid_request');
    if (!data || !mac) throw bad;
    const want = Buffer.from(sign(data));
    const got = Buffer.from(mac);
    if (want.length !== got.length || !timingSafeEqual(want, got)) throw bad;
    const r = JSON.parse(Buffer.from(data, 'base64url').toString('utf8')) as AuthRequest;
    if (r.exp < Date.now()) throw bad;
    return r;
  };

  app.get('/admin/v1/oauth/authorize', async (req, reply) => {
    const q = req.query as Record<string, string | undefined>;
    const page = (message: string) =>
      reply.redirect(
        new URL(`/studio/#/mcp-consent?error=${encodeURIComponent(message)}`, cfg.auth.externalUrl).toString(),
        302,
      );
    if (!cfg.mcp.enabled) return page('The MCP server is turned off');
    let client;
    try {
      client = await clientOf(q.client_id);
    } catch (e) {
      return page((e as Error).message);
    }
    // Errors are only sent back to a redirect URI the client registered.
    if (!q.redirect_uri || !client.redirect_uris.includes(q.redirect_uri))
      return page('The app sent a redirect URI it did not register');
    const back = (error: string, description: string) => {
      const u = new URL(q.redirect_uri!);
      u.searchParams.set('error', error);
      u.searchParams.set('error_description', description);
      if (q.state) u.searchParams.set('state', q.state);
      return reply.redirect(u.toString(), 302);
    };
    if (q.response_type !== 'code') return back('unsupported_response_type', 'Only response_type=code');
    if (q.code_challenge_method !== 'S256' || !/^[A-Za-z0-9_-]{43}$/.test(q.code_challenge ?? ''))
      return back('invalid_request', 'PKCE with S256 is required');
    const scopes = (q.scope ?? 'mcp').split(/\s+/).filter(Boolean);
    if (!scopes.every((s) => (SCOPES as readonly string[]).includes(s)))
      return back('invalid_scope', `Scopes: ${SCOPES.join(', ')}`);
    if (q.resource && q.resource.replace(/\/$/, '') !== `${base()}/mcp`)
      return back('invalid_target', `This server's resource is ${base()}/mcp`);
    const sealed = seal({
      client_id: client.client_id,
      redirect_uri: q.redirect_uri,
      state: q.state ?? null,
      code_challenge: q.code_challenge!,
      scope: scopes.includes('mcp') ? 'mcp' : 'mcp:read',
      resource: q.resource ?? null,
      exp: Date.now() + REQUEST_MINUTES * 60_000,
    });
    return reply.redirect(new URL(`/studio/#/mcp-consent?request=${sealed}`, cfg.auth.externalUrl).toString(), 302);
  });

  /** Consent needs a member fully signed in to Studio. */
  const memberOf = async (req: FastifyRequest): Promise<AdminActor & { member: NonNullable<AdminActor['member']> }> => {
    await requireService(ctx, req);
    const a = req.adminActor;
    if (a?.kind !== 'member' || !a.member)
      throw new ApiError(403, 'Sign in to Studio as a team member to connect an app', 'member_required');
    if (a.member.mfa !== 'ok') throw new ApiError(403, 'Finish signing in (two-factor code) first', 'mfa_required');
    return a as AdminActor & { member: NonNullable<AdminActor['member']> };
  };

  app.get('/admin/v1/me/mcp-authorize', async (req) => {
    const actor = await memberOf(req);
    const r = unseal((req.query as { request?: string }).request);
    const client = await clientOf(r.client_id).catch(() => {
      throw new ApiError(404, 'This app is no longer registered', 'invalid_client');
    });
    const role = actor.member.role as RoleName;
    return {
      client: { name: client.name, client_uri: client.client_uri, redirect_host: new URL(r.redirect_uri).host },
      scope: r.scope,
      role,
      permissions: { full: mcpPermissions(role, false), read_only: mcpPermissions(role, true) },
    };
  });

  app.post('/admin/v1/me/mcp-authorize', async (req) => {
    const actor = await memberOf(req);
    const b = (req.body ?? {}) as { request?: unknown; approve?: unknown; read_only?: unknown };
    const r = unseal(b.request);
    const back = new URL(r.redirect_uri);
    if (r.state) back.searchParams.set('state', r.state);
    if (b.approve !== true) {
      back.searchParams.set('error', 'access_denied');
      back.searchParams.set('error_description', 'The member declined');
      return { redirect: back.toString() };
    }
    const client = await clientOf(r.client_id).catch(() => {
      throw new ApiError(404, 'This app is no longer registered', 'invalid_client');
    });
    const readOnly = r.scope === 'mcp:read' || b.read_only === true;
    const scopes = mcpPermissions(actor.member.role as RoleName, readOnly);
    const code = b64url(randomBytes(32));
    await db.query(
      `INSERT INTO bauta.mcp_oauth_codes (code_hash, client_id, member_id, scopes, redirect_uri, code_challenge, resource, expires_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, now() + make_interval(mins => $8::int))`,
      [hashToken(code), client.id, actor.member.id, scopes, r.redirect_uri, r.code_challenge, r.resource, CODE_MINUTES],
    );
    await audit(ctx, req, { role: 'service_role', actor: actor.label }, 'mcp.connect', client.client_id, {
      app: client.name,
      read_only: readOnly,
    });
    back.searchParams.set('code', code);
    back.searchParams.set('iss', base());
    return { redirect: back.toString() };
  });

  // ------------------------------------------------------------------ tokens

  /** An access token for a connection: an ordinary member access token, tied to the grant. */
  const mint = async (grant: { id: string; member_id: string; scopes: string[]; app: string; email: string }) => {
    const token = `stp_pat_${b64url(randomBytes(32))}`;
    const name = `mcp:${grant.app.replace(/[^\w .@:-]/g, '').slice(0, 56) || 'app'}`;
    await db.query(
      `INSERT INTO bauta.access_tokens (name, prefix, token_hash, scopes, created_by, expires_at, member_id, mcp_grant_id)
       VALUES ($1, $2, $3, $4, $5, now() + make_interval(secs => $6::int), $7, $8)`,
      [
        name,
        token.slice(0, 12),
        hashToken(token),
        grant.scopes,
        `member:${grant.email} via MCP`,
        ACCESS_SECONDS,
        grant.member_id,
        grant.id,
      ],
    );
    return token;
  };

  const issue = async (grant: { id: string; member_id: string; scopes: string[]; app: string; email: string }) => {
    const refresh = `stp_mcr_${b64url(randomBytes(32))}`;
    await db.query(
      `UPDATE bauta.mcp_oauth_grants SET refresh_hash = $2, refreshed_at = now(),
              expires_at = now() + make_interval(days => $3::int) WHERE id = $1`,
      [grant.id, hashToken(refresh), REFRESH_DAYS],
    );
    await db.query(
      `UPDATE bauta.mcp_oauth_clients c SET last_used_at = now() FROM bauta.mcp_oauth_grants g
                     WHERE g.id = $1 AND c.id = g.client_id`,
      [grant.id],
    );
    return {
      access_token: await mint(grant),
      token_type: 'Bearer',
      expires_in: ACCESS_SECONDS,
      refresh_token: refresh,
      scope: grant.scopes.every((p) => p.endsWith(':read')) ? 'mcp:read' : 'mcp',
    };
  };

  async function token(req: FastifyRequest, reply: FastifyReply) {
    reply.header('cache-control', 'no-store');
    try {
      enabled();
      const b = (req.body ?? {}) as Record<string, string | undefined>;
      if (b.grant_type === 'authorization_code') {
        const r = await db.query(
          `UPDATE bauta.mcp_oauth_codes SET used_at = now()
            WHERE code_hash = $1 AND used_at IS NULL AND expires_at > now()
            RETURNING client_id, member_id, scopes, redirect_uri, code_challenge`,
          [hashToken(String(b.code ?? ''))],
        );
        const c = r.rows[0];
        if (!c) throw new OAuthError('invalid_grant', 'The code is invalid, expired or already used');
        const client = await clientOf(b.client_id);
        if (client.id !== c.client_id) throw new OAuthError('invalid_grant', 'The code was issued to another client');
        if (b.redirect_uri !== c.redirect_uri) throw new OAuthError('invalid_grant', 'redirect_uri does not match');
        if (!b.code_verifier || s256(b.code_verifier) !== c.code_challenge)
          throw new OAuthError('invalid_grant', 'PKCE verification failed');
        const m = await db.query(`SELECT email FROM bauta.admin_members WHERE id = $1 AND status = 'active'`, [
          c.member_id,
        ]);
        if (!m.rowCount) throw new OAuthError('invalid_grant', 'The member is no longer active');
        const g = await db.query(
          `INSERT INTO bauta.mcp_oauth_grants (client_id, member_id, scopes, refresh_hash, expires_at)
           VALUES ($1, $2, $3, $4, now()) RETURNING id`,
          [c.client_id, c.member_id, c.scopes, `pending:${randomBytes(16).toString('hex')}`],
        );
        return await issue({
          id: g.rows[0].id,
          member_id: c.member_id,
          scopes: c.scopes,
          app: client.name,
          email: m.rows[0].email,
        });
      }
      if (b.grant_type === 'refresh_token') {
        const rt = String(b.refresh_token ?? '');
        if (!REFRESH_RE.test(rt)) throw new OAuthError('invalid_grant', 'Invalid refresh token');
        const r = await db.query(
          `SELECT g.id, g.member_id, g.scopes, c.client_id, c.name AS app, m.email
             FROM bauta.mcp_oauth_grants g JOIN bauta.mcp_oauth_clients c ON c.id = g.client_id
             JOIN bauta.admin_members m ON m.id = g.member_id AND m.status = 'active'
            WHERE g.refresh_hash = $1 AND g.revoked_at IS NULL AND g.expires_at > now()`,
          [hashToken(rt)],
        );
        const g = r.rows[0];
        if (!g) throw new OAuthError('invalid_grant', 'The refresh token is invalid, expired or revoked');
        if (g.client_id !== b.client_id)
          throw new OAuthError('invalid_grant', 'The token was issued to another client');
        // The member's role may have changed since: a connection never does more than the role allows now.
        const role = (await db.query(`SELECT role FROM bauta.admin_members WHERE id = $1`, [g.member_id])).rows[0].role;
        const allowed = new Set<string>(ROLES[role as RoleName]);
        const scopes = (g.scopes as string[]).filter((p) => allowed.has(p));
        return await issue({ ...g, scopes });
      }
      throw new OAuthError('unsupported_grant_type', 'grant_type must be authorization_code or refresh_token');
    } catch (e) {
      return oauthReply(reply, e);
    }
  }

  async function revoke(req: FastifyRequest, reply: FastifyReply) {
    const t = String(((req.body ?? {}) as Record<string, unknown>).token ?? '');
    if (REFRESH_RE.test(t)) {
      await revokeGrant(`refresh_hash = $1`, [hashToken(t)]);
    } else if (/^stp_pat_/.test(t)) {
      await revokeGrant(`id = (SELECT mcp_grant_id FROM bauta.access_tokens WHERE token_hash = $1)`, [hashToken(t)]);
    }
    // RFC 7009: the answer is the same whatever the token was.
    return reply.code(200).send({});
  }

  /** End a connection: its refresh token and every access token it issued stop working. */
  async function revokeGrant(where: string, params: unknown[]) {
    const r = await db.query(
      `UPDATE bauta.mcp_oauth_grants SET revoked_at = now() WHERE ${where} AND revoked_at IS NULL RETURNING id`,
      params,
    );
    if (!r.rowCount) return 0;
    await db.query(
      `UPDATE bauta.access_tokens SET revoked_at = now(), revoked_by = 'mcp disconnect'
        WHERE mcp_grant_id = ANY($1::uuid[]) AND revoked_at IS NULL`,
      [r.rows.map((x) => x.id)],
    );
    ctx.access.forgetAll();
    return r.rowCount ?? 0;
  }

  void app.register(async (scope) => {
    scope.addContentTypeParser(
      'application/x-www-form-urlencoded',
      { parseAs: 'string', bodyLimit: 64 * 1024 },
      (_req, body, done) => done(null, Object.fromEntries(new URLSearchParams(body as string))),
    );
    scope.post('/admin/v1/oauth/token', token);
    scope.post('/admin/v1/oauth/revoke', revoke);
  });

  // ------------------------------------------------------------------ one's connected apps

  app.get('/admin/v1/me/mcp-connections', async (req) => {
    const actor = await memberOf(req);
    const r = await db.query(
      `SELECT g.id, c.name AS app, c.client_uri, g.scopes, g.created_at, g.refreshed_at, g.expires_at,
              (SELECT max(t.last_used_at) FROM bauta.access_tokens t WHERE t.mcp_grant_id = g.id) AS last_used_at
         FROM bauta.mcp_oauth_grants g JOIN bauta.mcp_oauth_clients c ON c.id = g.client_id
        WHERE g.member_id = $1 AND g.revoked_at IS NULL AND g.expires_at > now()
        ORDER BY g.created_at DESC`,
      [actor.member.id],
    );
    return {
      items: r.rows.map((g) => ({ ...g, read_only: (g.scopes as string[]).every((p) => p.endsWith(':read')) })),
    };
  });

  app.delete('/admin/v1/me/mcp-connections/:id', async (req, reply) => {
    const actor = await memberOf(req);
    const id = (req.params as { id: string }).id;
    if (!/^[0-9a-f-]{36}$/i.test(id)) throw new ApiError(404, 'Connection not found', 'not_found');
    if (!(await revokeGrant(`id = $1 AND member_id = $2`, [id, actor.member.id])))
      throw new ApiError(404, 'Connection not found', 'not_found');
    await audit(ctx, req, { role: 'service_role', actor: actor.label }, 'mcp.disconnect', id);
    return reply.code(204).send();
  });

  /** Owners and admins with access:manage see every connection and can end any of them. */
  app.get('/admin/v1/mcp-connections', async (req) => {
    await requireService(ctx, req);
    const r = await db.query(
      `SELECT g.id, c.name AS app, m.email AS member, g.scopes, g.created_at, g.refreshed_at, g.expires_at
         FROM bauta.mcp_oauth_grants g JOIN bauta.mcp_oauth_clients c ON c.id = g.client_id
         JOIN bauta.admin_members m ON m.id = g.member_id
        WHERE g.revoked_at IS NULL AND g.expires_at > now() ORDER BY g.created_at DESC`,
    );
    return { items: r.rows };
  });

  app.delete('/admin/v1/mcp-connections/:id', async (req, reply) => {
    const claims = await requireService(ctx, req);
    const id = (req.params as { id: string }).id;
    if (!/^[0-9a-f-]{36}$/i.test(id) || !(await revokeGrant(`id = $1`, [id])))
      throw new ApiError(404, 'Connection not found', 'not_found');
    await audit(ctx, req, claims, 'mcp.disconnect', id);
    return reply.code(204).send();
  });
}
