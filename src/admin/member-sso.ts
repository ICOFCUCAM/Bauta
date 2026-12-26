import { createHash, randomBytes } from 'node:crypto';
import { SAML, ValidateInResponseTo, generateServiceProviderMetadata, type CacheProvider } from '@node-saml/node-saml';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { audit, requireService, type Ctx } from '../context.js';
import { SecretBox } from '../auth/mfa.js';
import { Oidc, type Http, type ProviderDef } from '../auth/providers.js';
import { parseIdpMetadata } from '../auth/sso.js';
import type { OAuthProviderConfig } from '../config.js';
import { ApiError } from '../rest/query.js';
import { setStudioCookie, wantsCookie } from './studio-cookie.js';
import type { MemberService } from './members.js';

/**
 * Single sign-on for team members (gap batch 7): Studio sign-in through the company's OpenID
 * Connect identity provider (Okta, Entra ID, Google Workspace, Keycloak...), limited to the
 * company's email domains. Authorization code flow with PKCE, state and nonce; the ID token's
 * signature, issuer, audience and expiry are checked, and its email must be verified.
 *
 * Or through a SAML 2.0 identity provider (M6.15): ADMIN_SSO_SAML_METADATA holds its metadata. The
 * flow is SP-initiated only (every response must answer a request BautaBase made, once), the assertion
 * must be signed by a certificate in that metadata, and replayed assertions are refused. SAML has no
 * "email verified": the address is trusted only within ADMIN_SSO_DOMAINS, which may not be *.
 *
 * The browser comes back to Studio with a one-time code (60 seconds) that Studio exchanges for the
 * session, so the session token never appears in a URL.
 */

const FLOW_MINUTES = 10;
const EXCHANGE_SECONDS = 60;
const b64url = (b: Buffer) => b.toString('base64url');
const sha = (v: string) => createHash('sha256').update(v).digest();

const http: Http = async (url, init = {}) => {
  const res = await fetch(url, { ...init, signal: AbortSignal.timeout(10_000), redirect: 'error' });
  const text = await res.text();
  if (text.length > 1_000_000) throw new Error('identity provider response too large');
  if (!res.ok) throw new Error(`identity provider returned HTTP ${res.status}`);
  return JSON.parse(text);
};

export function memberSsoRoutes(app: FastifyInstance, ctx: Ctx, members: MemberService) {
  const { db, cfg } = ctx;
  const oidc = new Oidc(http);
  const box = new SecretBox(cfg.jwtSecret, 'admin-sso-exchange');
  const callback = () => `${cfg.auth.externalUrl}/admin/v1/session/sso/callback`;
  const studio = (hash: string) => {
    const u = new URL('/studio/', cfg.auth.externalUrl);
    u.hash = hash;
    return u.toString();
  };
  const conf = () => {
    if (!cfg.adminSso) throw new ApiError(404, 'Single sign-on is not set up', 'sso_disabled');
    return cfg.adminSso;
  };

  /**
   * Settings → Team access: check an identity provider before turning single sign-on on (or the
   * one in use). Fetches its discovery document; nothing is stored.
   */
  app.post('/admin/v1/settings/test-sso', async (req) => {
    const claims = await requireService(ctx, req);
    const body = (req.body ?? {}) as { issuer?: unknown; saml_metadata?: unknown };
    // SAML (M6.15): check the pasted metadata, or the metadata in use when no issuer is given.
    const metadata =
      typeof body.saml_metadata === 'string' && body.saml_metadata.trim()
        ? body.saml_metadata
        : !body.issuer && cfg.adminSso?.samlMetadata;
    if (metadata) {
      try {
        const p = parseIdpMetadata(metadata);
        await audit(ctx, req, claims, 'settings.test_sso', p.entityId, { ok: true, protocol: 'saml' });
        return {
          ok: true,
          protocol: 'saml',
          entity_id: p.entityId,
          sso_url: p.ssoUrl,
          certificates: p.certificates.length,
          acs_url: `${cfg.auth.externalUrl}/admin/v1/session/saml/acs`,
          metadata_url: `${cfg.auth.externalUrl}/admin/v1/session/saml/metadata`,
        };
      } catch (e) {
        await audit(ctx, req, claims, 'settings.test_sso', 'saml', { ok: false, protocol: 'saml' });
        return { ok: false, protocol: 'saml', error: (e as Error).message.slice(0, 300) };
      }
    }
    const given = String(body.issuer ?? '')
      .trim()
      .replace(/\/$/, '');
    const issuer = given || cfg.adminSso?.issuer;
    if (!issuer) throw new ApiError(400, 'Enter the issuer URL to test', 'issuer_required');
    const local = /^http:\/\/(localhost|127\.0\.0\.1)(:|\/|$)/.test(issuer);
    if (!/^https:\/\/[^\s]+$/.test(issuer) && !(local && cfg.env !== 'production'))
      throw new ApiError(400, 'The issuer must be an https URL', 'invalid_issuer');
    const started = Date.now();
    try {
      const doc = await new Oidc(http).discover(issuer);
      await audit(ctx, req, claims, 'settings.test_sso', issuer, { ok: true });
      return {
        ok: true,
        issuer,
        authorization_endpoint: doc.authorization_endpoint,
        token_endpoint: doc.token_endpoint,
        jwks_uri: doc.jwks_uri,
        redirect_url: callback(),
        ms: Date.now() - started,
      };
    } catch (e) {
      await audit(ctx, req, claims, 'settings.test_sso', issuer, { ok: false });
      return { ok: false, issuer, error: (e as Error).message.slice(0, 300), redirect_url: callback() };
    }
  });

  /** What the sign-in screen offers. Public: no secrets. */
  app.get('/admin/v1/session/options', async () => ({
    sso: cfg.adminSso ? { label: cfg.adminSso.label, domains: cfg.adminSso.domains } : null,
    password_reset: true,
  }));

  /** Start: off to the identity provider. */
  app.get('/admin/v1/session/sso', async (_req, reply) => {
    const sso = conf();
    if (sso.samlMetadata) {
      await db.query(`DELETE FROM bauta.admin_sso_flows WHERE expires_at < now()`);
      const cache = samlCache(async (requestId) => {
        await db.query(
          `INSERT INTO bauta.admin_sso_flows (state, nonce, verifier, expires_at)
           VALUES ($1, 'saml', '', now() + make_interval(mins => $2))`,
          [requestId, FLOW_MINUTES],
        );
      });
      const url = await samlClient(cache).getAuthorizeUrlAsync(b64url(randomBytes(16)), {});
      return reply.redirect(url, 302);
    }
    const doc = await oidc.discover(sso.issuer).catch((e: Error) => {
      throw new ApiError(502, `Could not reach the identity provider: ${e.message}`, 'sso_unavailable');
    });
    const state = b64url(randomBytes(24));
    const nonce = b64url(randomBytes(24));
    const verifier = b64url(randomBytes(32));
    await db.query(`DELETE FROM bauta.admin_sso_flows WHERE expires_at < now()`);
    await db.query(
      `INSERT INTO bauta.admin_sso_flows (state, nonce, verifier, expires_at)
       VALUES ($1, $2, $3, now() + make_interval(mins => $4))`,
      [state, nonce, verifier, FLOW_MINUTES],
    );
    const url = new URL(doc.authorization_endpoint);
    url.search = new URLSearchParams({
      response_type: 'code',
      client_id: sso.clientId,
      redirect_uri: callback(),
      scope: 'openid email profile',
      state,
      nonce,
      code_challenge: b64url(sha(verifier)),
      code_challenge_method: 'S256',
    }).toString();
    return reply.redirect(url.toString(), 302);
  });

  /** Back from the identity provider: check everything, start a session, hand Studio a one-time code. */
  app.get('/admin/v1/session/sso/callback', async (req, reply) => {
    const q = req.query as Record<string, string | undefined>;
    const fail = (message: string) => reply.redirect(studio(`#/signin?error=${encodeURIComponent(message)}`), 302);
    const sso = cfg.adminSso;
    if (!sso) return fail('Single sign-on is not set up');
    // The flow is used once, whatever happens next.
    const flow = q.state
      ? (
          await db.query(
            `DELETE FROM bauta.admin_sso_flows WHERE state = $1 AND expires_at > now() AND nonce <> 'exchange'
             RETURNING nonce, verifier`,
            [q.state],
          )
        ).rows[0]
      : undefined;
    if (!flow) return fail('This sign-in link expired: try again');
    if (q.error) return fail(`The identity provider said: ${String(q.error_description ?? q.error).slice(0, 200)}`);
    if (!q.code) return fail('The identity provider sent no code');
    try {
      const doc = await oidc.discover(sso.issuer);
      const tokens = (await http(doc.token_endpoint, {
        method: 'POST',
        headers: {
          'content-type': 'application/x-www-form-urlencoded',
          accept: 'application/json',
          authorization: `Basic ${Buffer.from(`${encodeURIComponent(sso.clientId)}:${encodeURIComponent(sso.secret)}`).toString('base64')}`,
        },
        body: new URLSearchParams({
          grant_type: 'authorization_code',
          code: q.code,
          redirect_uri: callback(),
          code_verifier: flow.verifier,
        }),
      })) as { id_token?: string };
      if (!tokens.id_token) throw new ApiError(502, 'The identity provider sent no ID token');
      const claims = await oidc.verify(
        { issuer: () => sso.issuer } as unknown as ProviderDef,
        { clientId: sso.clientId } as OAuthProviderConfig,
        tokens.id_token,
        { audiences: [sso.clientId], nonce: (n) => n === flow.nonce },
      );
      const email = typeof claims.email === 'string' ? claims.email : '';
      if (!email || claims.email_verified !== true)
        throw new ApiError(403, 'The identity provider did not confirm your email address');
      const name = typeof claims.name === 'string' ? claims.name.slice(0, 100) : null;
      return await finish(req, reply, { subject: `${claims.iss}|${claims.sub}`, email, name }, 'oidc');
    } catch (e) {
      return refused(req, e, fail);
    }
  });

  /** A verified identity: sign the member in and hand Studio a one-time code for the session. */
  async function finish(
    req: FastifyRequest,
    reply: FastifyReply,
    p: { subject: string; email: string; name: string | null },
    protocol: 'oidc' | 'saml',
  ) {
    const s = await members.ssoSignIn(p, req);
    const actor = { role: 'service_role' as const, actor: `member:${s.member.email}` };
    await audit(ctx, req, actor, s.joined ? 'member.join' : 'member.sign_in', s.member.id, {
      sso: true,
      protocol,
      role: s.member.role,
    });
    const code = b64url(randomBytes(32));
    await db.query(
      `INSERT INTO bauta.admin_sso_flows (state, nonce, verifier, expires_at)
       VALUES ($1, 'exchange', $2, now() + make_interval(secs => $3))`,
      [
        b64url(sha(code)),
        box.seal(Buffer.from(JSON.stringify({ t: s.token, e: s.expires_at, m: s.mfa }))),
        EXCHANGE_SECONDS,
      ],
    );
    // After the identity provider's POST, 303 so the browser follows with a GET.
    return reply.redirect(studio(`#/sso?code=${code}`), protocol === 'saml' ? 303 : 302);
  }

  function refused(req: FastifyRequest, e: unknown, fail: (m: string) => FastifyReply) {
    ctx.sentinel.record({
      ip: req.ip,
      kind: 'admin_sso_failed',
      category: 'auth',
      severity: 2,
      detail: { error: (e as Error).message.slice(0, 300) },
    });
    return fail(e instanceof ApiError ? e.message : 'Single sign-on failed: try again');
  }

  // ------------------------------------------------------------------ SAML (M6.15)

  const samlEntityId = () => `${cfg.auth.externalUrl}/admin/v1/session/saml/metadata`;
  const samlAcs = () => `${cfg.auth.externalUrl}/admin/v1/session/saml/acs`;
  let parsed: { xml: string; idp: ReturnType<typeof parseIdpMetadata> } | null = null;
  /** The identity provider's metadata, parsed once per value (a settings change replaces it). */
  const idp = () => {
    const xml = conf().samlMetadata;
    if (!xml) throw new ApiError(404, 'SAML single sign-on is not set up', 'sso_disabled');
    if (parsed?.xml !== xml) parsed = { xml, idp: parseIdpMetadata(xml) };
    return parsed.idp;
  };

  /**
   * Pending requests live in bauta.admin_sso_flows (nonce 'saml'), used once; assertion ids in
   * auth.saml_used_assertions under a prefix of their own, so none is accepted twice.
   */
  function samlCache(onSave?: (requestId: string) => Promise<void>) {
    let answered = false;
    const take = async (key: string) =>
      (
        await db.query(
          `DELETE FROM bauta.admin_sso_flows WHERE state = $1 AND nonce = 'saml' AND expires_at > now()
           RETURNING now() AS at`,
          [key],
        )
      ).rows[0]?.at as Date | undefined;
    const cache: CacheProvider = {
      saveAsync: async (key, value) => {
        if (!onSave) throw new Error('unexpected request');
        await onSave(key);
        return { value, createdAt: Date.now() };
      },
      getAsync: async (key) =>
        (
          await db.query(
            `SELECT now() AS at FROM bauta.admin_sso_flows WHERE state = $1 AND nonce = 'saml' AND expires_at > now()`,
            [key],
          )
        ).rows[0]?.at?.toISOString() ?? null,
      removeAsync: async (key) => (key ? ((await take(key))?.toISOString() ?? null) : null),
      consumeAsync: async (key) => {
        const at = await take(key);
        if (!at) return null;
        answered = true;
        return at.toISOString();
      },
      saveIfAbsentAsync: async (key, _value, expiresAtMs) => {
        const r = await db.query(
          `INSERT INTO auth.saml_used_assertions (assertion_id, expires_at) VALUES ($1, $2)
           ON CONFLICT DO NOTHING RETURNING 1`,
          [`studio:${key}`.slice(0, 1000), new Date(expiresAtMs)],
        );
        return Boolean(r.rowCount);
      },
    };
    return { cache, answered: () => answered };
  }

  function samlClient(c: { cache: CacheProvider }) {
    const p = idp();
    return new SAML({
      callbackUrl: samlAcs(),
      entryPoint: p.ssoUrl,
      issuer: samlEntityId(),
      audience: samlEntityId(),
      idpIssuer: p.entityId,
      idpCert: p.certificates.map((c) => `-----BEGIN CERTIFICATE-----\n${c}\n-----END CERTIFICATE-----`),
      identifierFormat: p.nameIdFormat ?? 'urn:oasis:names:tc:SAML:1.1:nameid-format:emailAddress',
      wantAssertionsSigned: true,
      wantAuthnResponseSigned: false,
      validateInResponseTo: ValidateInResponseTo.always,
      requestIdExpirationPeriodMs: FLOW_MINUTES * 60_000,
      rejectReplayedAssertions: true,
      acceptedClockSkewMs: 60_000,
      maxAssertionAgeMs: FLOW_MINUTES * 60_000,
      disableRequestedAuthnContext: true,
      cacheProvider: c.cache,
    });
  }

  /** BautaBase's service provider metadata, to give the identity provider. Public: no secrets. */
  app.get('/admin/v1/session/saml/metadata', async (_req, reply) => {
    idp();
    const xml = generateServiceProviderMetadata({
      issuer: samlEntityId(),
      callbackUrl: samlAcs(),
      identifierFormat: 'urn:oasis:names:tc:SAML:1.1:nameid-format:emailAddress',
      wantAssertionsSigned: true,
    });
    return reply.type('application/samlmetadata+xml').send(xml);
  });

  /** The identity provider posts its signed response here (HTTP-POST binding). */
  async function acs(req: FastifyRequest, reply: FastifyReply) {
    const fail = (message: string) => reply.redirect(studio(`#/signin?error=${encodeURIComponent(message)}`), 303);
    const sso = cfg.adminSso;
    if (!sso?.samlMetadata) return fail('SAML single sign-on is not set up');
    const form = (req.body ?? {}) as Record<string, unknown>;
    if (typeof form.SAMLResponse !== 'string' || form.SAMLResponse.length > 1024 * 1024)
      return fail('The identity provider sent no SAML response');
    try {
      const c = samlCache();
      const { profile } = await samlClient(c).validatePostResponseAsync({ SAMLResponse: form.SAMLResponse });
      if (!profile || !c.answered()) throw new ApiError(400, 'The response answers no pending sign-in');
      const attrs = {
        ...(profile as Record<string, unknown>),
        ...((profile.attributes as Record<string, unknown>) ?? {}),
      };
      const first = (...names: string[]) => {
        for (const n of names) {
          const v = [attrs[n]].flat()[0];
          if (typeof v === 'string' && v.trim()) return v.trim();
        }
        return '';
      };
      const email = (
        first('email', 'mail', 'emailAddress', 'http://schemas.xmlsoap.org/ws/2005/05/identity/claims/emailaddress') ||
        (/@/.test(profile.nameID) ? profile.nameID : '')
      ).toLowerCase();
      if (!email) throw new ApiError(403, 'The identity provider sent no email address');
      const name =
        first('displayName', 'name', 'http://schemas.microsoft.com/identity/claims/displayname').slice(0, 100) || null;
      return await finish(req, reply, { subject: `saml:${idp().entityId}|${profile.nameID}`, email, name }, 'saml');
    } catch (e) {
      return refused(req, e, fail);
    }
  }
  void app.register(async (scope) => {
    scope.addContentTypeParser(
      'application/x-www-form-urlencoded',
      { parseAs: 'string', bodyLimit: 2 * 1024 * 1024 },
      (_req, body, done) => done(null, Object.fromEntries(new URLSearchParams(body as string))),
    );
    scope.post('/admin/v1/session/saml/acs', acs);
  });

  /** Studio trades the one-time code for the session. */
  app.post('/admin/v1/session/sso/exchange', async (req, reply) => {
    const code = String(((req.body ?? {}) as { code?: unknown }).code ?? '');
    const bad = new ApiError(400, 'This sign-in code expired: sign in again', 'invalid_code');
    if (!/^[A-Za-z0-9_-]{43}$/.test(code)) throw bad;
    const r = await db.query(
      `DELETE FROM bauta.admin_sso_flows WHERE state = $1 AND nonce = 'exchange' AND expires_at > now() RETURNING verifier`,
      [b64url(sha(code))],
    );
    if (!r.rowCount) throw bad;
    const s = JSON.parse(box.open(r.rows[0].verifier).toString('utf8')) as { t: string; e: string; m: string };
    if (wantsCookie(req)) {
      setStudioCookie(reply, req, s.t);
      return { cookie: true, expires_at: s.e, mfa: s.m };
    }
    return { access_token: s.t, expires_at: s.e, mfa: s.m };
  });
}
