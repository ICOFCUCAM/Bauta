import { randomBytes } from 'node:crypto';
import { inflateRawSync } from 'node:zlib';
import { DOMParser } from '@xmldom/xmldom';
import { SAML, ValidateInResponseTo, generateServiceProviderMetadata, type CacheProvider } from '@node-saml/node-saml';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type pg from 'pg';
import { audit, claimsFor, requireService, type Ctx } from '../context.js';
import { ApiError } from '../rest/query.js';
import { guardedFetch } from '../storage/outbound.js';
import { validateWebhookUrl } from '../webhooks/index.js';
import { upsertExternalUser } from './oauth.js';
import { safeRedirect } from './otp.js';
import { isBanned } from './users.js';

/**
 * SAML 2.0 single sign-on (gap batch 6). Bauta is the service provider; each company's identity
 * provider (Okta, Entra ID, Google Workspace, OneLogin, JumpCloud...) is registered with its
 * metadata and the email domains it answers for. Users sign in with the SP-initiated flow only:
 * every response must answer a request Bauta made (no unsolicited, IdP-initiated responses).
 */

const RELAY_TTL_SEC = 600;
const AUTH_CODE_TTL_SEC = 300;
const MD = 'urn:oasis:names:tc:SAML:2.0:metadata';
const DS = 'http://www.w3.org/2000/09/xmldsig#';

interface ProviderRow {
  id: string;
  name: string | null;
  disabled: boolean;
  entity_id: string;
  sso_url: string;
  certificates: string[];
  metadata_xml: string | null;
  metadata_url: string | null;
  attribute_mapping: AttributeMapping;
  name_id_format: string | null;
  slo_url: string | null;
  want_encrypted_assertions: boolean;
  created_at: Date;
  updated_at: Date;
}

/** Which SAML attribute fills each user field: {keys: {email: {name: "mail"}, name: {names: [...]}}}. */
interface AttributeMapping {
  keys?: Record<string, { name?: string; names?: string[]; default?: unknown; array?: boolean }>;
}

/** What an identity provider's metadata says: its entity id, login URL and signing certificates. */
export function parseIdpMetadata(xml: string) {
  if (xml.length > 512 * 1024) throw new ApiError(400, 'Metadata is too large', 'saml_metadata_invalid');
  // Entities are never expanded (no DTDs): xmldom doesn't resolve external entities.
  if (/<!DOCTYPE/i.test(xml)) throw new ApiError(400, 'Metadata must not contain a DOCTYPE', 'saml_metadata_invalid');
  let doc;
  try {
    doc = new DOMParser({ errorHandler: { error: () => {}, fatalError: () => {}, warning: () => {} } }).parseFromString(
      xml,
      'text/xml',
    );
  } catch {
    throw new ApiError(400, 'Metadata is not valid XML', 'saml_metadata_invalid');
  }
  const entity = doc.getElementsByTagNameNS(MD, 'EntityDescriptor')[0];
  const idp = doc.getElementsByTagNameNS(MD, 'IDPSSODescriptor')[0];
  if (!entity || !idp)
    throw new ApiError(400, 'Metadata needs an EntityDescriptor with an IDPSSODescriptor', 'saml_metadata_invalid');
  const entityId = entity.getAttribute('entityID');
  if (!entityId) throw new ApiError(400, 'Metadata has no entityID', 'saml_metadata_invalid');

  const services = Array.from(idp.getElementsByTagNameNS(MD, 'SingleSignOnService'));
  const pick =
    services.find((s) => s.getAttribute('Binding')?.endsWith('HTTP-Redirect')) ??
    services.find((s) => s.getAttribute('Binding')?.endsWith('HTTP-POST'));
  const ssoUrl = pick?.getAttribute('Location');
  if (!ssoUrl) throw new ApiError(400, 'Metadata has no SingleSignOnService location', 'saml_metadata_invalid');

  const certificates: string[] = [];
  for (const key of Array.from(idp.getElementsByTagNameNS(MD, 'KeyDescriptor'))) {
    const use = key.getAttribute('use');
    if (use && use !== 'signing') continue;
    for (const c of Array.from(key.getElementsByTagNameNS(DS, 'X509Certificate'))) {
      const pem = (c.textContent ?? '').replace(/\s+/g, '');
      if (pem && !certificates.includes(pem)) certificates.push(pem);
    }
  }
  if (!certificates.length) throw new ApiError(400, 'Metadata has no signing certificate', 'saml_metadata_invalid');
  const nameIdFormat = idp.getElementsByTagNameNS(MD, 'NameIDFormat')[0]?.textContent?.trim() || null;
  // Single Logout (M6.15): the HTTP-Redirect binding, the one Bauta speaks.
  const slo = Array.from(idp.getElementsByTagNameNS(MD, 'SingleLogoutService')).find((x) =>
    x.getAttribute('Binding')?.endsWith('HTTP-Redirect'),
  );
  const sloUrl = slo?.getAttribute('Location') || null;
  return { entityId, ssoUrl, certificates: certificates.slice(0, 5), nameIdFormat, sloUrl };
}

const DOMAIN = /^(?=.{3,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;

export function ssoRoutes(app: FastifyInstance, ctx: Ctx) {
  const { db, cfg } = ctx;
  const spEntityId = () => `${cfg.auth.externalUrl}/auth/v1/sso/saml/metadata`;
  const acsUrl = () => `${cfg.auth.externalUrl}/auth/v1/sso/saml/acs`;
  const sloUrl = () => `${cfg.auth.externalUrl}/auth/v1/sso/saml/slo`;
  /** Bauta's own key: assertions encrypted to it are decrypted, and requests are signed with it. */
  const spKey = () => cfg.auth.saml.spPrivateKey;
  const spCert = () => cfg.auth.saml.spCertificate;

  const requireEnabled = () => {
    if (!cfg.auth.saml.enabled)
      throw new ApiError(404, 'SAML single sign-on is turned off (AUTH_SAML_ENABLED)', 'saml_provider_disabled');
  };

  /**
   * Request ids and used assertions live in the database, so any server can finish a sign-in
   * another started, and a response or assertion is accepted once across all of them.
   */
  function cacheFor(
    providerId: string,
    onSave?: (requestId: string) => Promise<void>,
    purpose: 'login' | 'logout' = 'login',
  ) {
    let consumed: { redirect_to: string; code_challenge: string | null; code_challenge_method: string | null } | null =
      null;
    const cache: CacheProvider = {
      saveAsync: async (key, value) => {
        if (!onSave) throw new Error('unexpected request');
        await onSave(key);
        return { value, createdAt: Date.now() };
      },
      getAsync: async (key) =>
        (
          await db.query(
            `SELECT created_at FROM auth.saml_relay_states
              WHERE request_id = $1 AND sso_provider_id = $2 AND expires_at > now()`,
            [key, providerId],
          )
        ).rows[0]?.created_at?.toISOString() ?? null,
      removeAsync: async (key) => {
        if (!key) return null;
        // Only this provider's pending messages of this kind: a failed sign-in can't retire a logout.
        const r = await db.query(
          `DELETE FROM auth.saml_relay_states
            WHERE request_id = $1 AND sso_provider_id = $2 AND purpose = $3 RETURNING created_at`,
          [key, providerId, purpose],
        );
        return r.rows[0]?.created_at?.toISOString() ?? null;
      },
      consumeAsync: async (key) => {
        const r = await db.query(
          `DELETE FROM auth.saml_relay_states
            WHERE request_id = $1 AND sso_provider_id = $2 AND purpose = $3 AND expires_at > now() RETURNING *`,
          [key, providerId, purpose],
        );
        if (!r.rows[0]) return null;
        consumed = r.rows[0];
        return (r.rows[0].created_at as Date).toISOString();
      },
      saveIfAbsentAsync: async (key, _value, expiresAtMs) => {
        const r = await db.query(
          `INSERT INTO auth.saml_used_assertions (assertion_id, expires_at) VALUES ($1, $2)
           ON CONFLICT DO NOTHING RETURNING 1`,
          [key.slice(0, 1000), new Date(expiresAtMs)],
        );
        return Boolean(r.rowCount);
      },
    };
    return { cache, consumed: () => consumed };
  }

  function samlFor(p: ProviderRow, cache: CacheProvider) {
    return new SAML({
      callbackUrl: acsUrl(),
      entryPoint: p.sso_url,
      issuer: spEntityId(),
      audience: spEntityId(),
      idpIssuer: p.entity_id,
      idpCert: p.certificates.map((c) => `-----BEGIN CERTIFICATE-----\n${c}\n-----END CERTIFICATE-----`),
      identifierFormat: p.name_id_format ?? 'urn:oasis:names:tc:SAML:1.1:nameid-format:emailAddress',
      wantAssertionsSigned: true,
      wantAuthnResponseSigned: false,
      validateInResponseTo: ValidateInResponseTo.always,
      requestIdExpirationPeriodMs: RELAY_TTL_SEC * 1000,
      rejectReplayedAssertions: true,
      acceptedClockSkewMs: 60_000,
      maxAssertionAgeMs: 10 * 60_000,
      disableRequestedAuthnContext: true,
      cacheProvider: cache,
      logoutUrl: p.slo_url ?? p.sso_url,
      logoutCallbackUrl: sloUrl(),
      ...(spKey() && {
        decryptionPvk: spKey(),
        privateKey: spKey(),
        signatureAlgorithm: 'sha256' as const,
      }),
    });
  }

  // ------------------------------------------------------------------ service provider metadata

  app.get('/auth/v1/sso/saml/metadata', async (req, reply) => {
    requireEnabled();
    const xml = generateServiceProviderMetadata({
      issuer: spEntityId(),
      callbackUrl: acsUrl(),
      identifierFormat: 'urn:oasis:names:tc:SAML:1.1:nameid-format:emailAddress',
      wantAssertionsSigned: true,
      logoutCallbackUrl: sloUrl(),
      // With Bauta's key: the certificate to encrypt assertions to, and to check signed requests.
      ...(spCert() && { decryptionPvk: spKey(), decryptionCert: spCert(), publicCerts: spCert() }),
    });
    const download = (req.query as { download?: string }).download === 'true';
    if (download) reply.header('content-disposition', 'attachment; filename="bauta-saml-metadata.xml"');
    return reply.type('application/xml').send(xml);
  });

  // ------------------------------------------------------------------ sign-in

  /** Start: by provider id or by the domain of the user's email. Returns the IdP login URL. */
  app.post('/auth/v1/sso', async (req) => {
    requireEnabled();
    await claimsFor(ctx, req);
    const body = (req.body ?? {}) as Record<string, unknown>;
    let provider: ProviderRow | undefined;
    if (typeof body.provider_id === 'string' && /^[0-9a-f-]{36}$/i.test(body.provider_id)) {
      provider = (await db.query(`SELECT * FROM auth.sso_providers WHERE id = $1`, [body.provider_id])).rows[0];
    } else if (typeof body.domain === 'string') {
      const domain = body.domain.trim().toLowerCase().replace(/^.*@/, '');
      provider = (
        await db.query(
          `SELECT p.* FROM auth.sso_providers p JOIN auth.sso_domains d ON d.sso_provider_id = p.id WHERE d.domain = $1`,
          [domain],
        )
      ).rows[0];
    } else throw new ApiError(400, 'provider_id or domain is required', 'validation_failed');
    if (!provider || provider.disabled)
      throw new ApiError(404, 'No single sign-on provider for that domain', 'sso_provider_not_found');

    const redirectTo = safeRedirect(cfg.auth, body.redirect_to);
    const challenge = typeof body.code_challenge === 'string' ? body.code_challenge : null;
    if (challenge && !/^[A-Za-z0-9._~-]{43,128}$/.test(challenge))
      throw new ApiError(400, 'Invalid code_challenge', 'validation_failed');
    const method = challenge
      ? String(body.code_challenge_method ?? 's256').toLowerCase() === 'plain'
        ? 'plain'
        : 's256'
      : null;

    const { cache } = cacheFor(provider.id, async (requestId) => {
      await db.query(
        `INSERT INTO auth.saml_relay_states
           (sso_provider_id, request_id, redirect_to, code_challenge, code_challenge_method, expires_at)
         VALUES ($1, $2, $3, $4, $5, now() + make_interval(secs => $6))`,
        [provider.id, requestId, redirectTo, challenge, method, RELAY_TTL_SEC],
      );
    });
    const url = await samlFor(provider, cache).getAuthorizeUrlAsync(randomBytes(16).toString('hex'), {});
    void db.query(`DELETE FROM auth.saml_relay_states WHERE expires_at < now()`).catch(() => {});
    void db.query(`DELETE FROM auth.saml_used_assertions WHERE expires_at < now()`).catch(() => {});
    return { url };
  });

  // The identity provider posts the signed response here (HTTP-POST binding).
  void app.register(async (scope) => {
    scope.addContentTypeParser(
      'application/x-www-form-urlencoded',
      { parseAs: 'string', bodyLimit: 1024 * 1024 },
      (_req, body, done) => done(null, Object.fromEntries(new URLSearchParams(body as string))),
    );
    scope.post('/auth/v1/sso/saml/acs', acs);
  });

  // ------------------------------------------------------------------ Single Logout (M6.15)

  /** End every session of the users this provider's NameID belongs to. */
  async function endSessionsFor(providerId: string, nameId: string) {
    const r = await db.query<{ user_id: string }>(
      `SELECT user_id FROM auth.identities WHERE provider = $1 AND provider_id = $2`,
      [`sso:${providerId}`, nameId],
    );
    const ids = r.rows.map((x) => x.user_id);
    if (ids.length) {
      await db.query(`UPDATE auth.refresh_tokens SET revoked = true WHERE user_id = ANY($1::uuid[]) AND NOT revoked`, [
        ids,
      ]);
      await ctx.jwt.revoked?.sync().catch(() => {});
    }
    return ids;
  }

  /**
   * The user signs out of Bauta and of their identity provider. Bauta's sessions end now; the
   * answer is the provider's logout URL (a signed LogoutRequest when Bauta has its key), or null
   * when the provider has no Single Logout endpoint.
   */
  app.post('/auth/v1/sso/saml/logout', async (req) => {
    requireEnabled();
    const claims = await claimsFor(ctx, req);
    if (!claims.sub || claims.role !== 'authenticated') throw new ApiError(401, 'Sign in first', 'no_authorization');
    const body = (req.body ?? {}) as Record<string, unknown>;
    const identity = (
      await db.query(
        `SELECT i.provider_id, i.identity_data, p.* FROM auth.identities i
           JOIN auth.sso_providers p ON i.provider = 'sso:' || p.id::text
          WHERE i.user_id = $1 ORDER BY i.last_sign_in_at DESC NULLS LAST LIMIT 1`,
        [claims.sub],
      )
    ).rows[0] as (ProviderRow & { provider_id: string; identity_data: Record<string, unknown> }) | undefined;
    await db.query(`UPDATE auth.refresh_tokens SET revoked = true WHERE user_id = $1 AND NOT revoked`, [claims.sub]);
    await ctx.jwt.revoked?.sync().catch(() => {});
    if (!identity || !identity.slo_url || identity.disabled) return { url: null };
    const redirectTo = safeRedirect(cfg.auth, body.redirect_to);
    const { cache } = cacheFor(
      identity.id,
      async (requestId) => {
        await db.query(
          `INSERT INTO auth.saml_relay_states (sso_provider_id, request_id, redirect_to, purpose, expires_at)
         VALUES ($1, $2, $3, 'logout', now() + make_interval(secs => $4))`,
          [identity.id, requestId, redirectTo, RELAY_TTL_SEC],
        );
      },
      'logout',
    );
    const url = await samlFor(identity, cache).getLogoutUrlAsync(
      {
        issuer: identity.entity_id,
        nameID: identity.provider_id,
        nameIDFormat: String(identity.identity_data.name_id_format ?? identity.name_id_format ?? ''),
        ...(identity.identity_data.session_index ? { sessionIndex: String(identity.identity_data.session_index) } : {}),
      },
      randomBytes(16).toString('hex'),
      {},
    );
    return { url };
  });

  /**
   * The identity provider's side, HTTP-Redirect binding: a signed LogoutRequest (the user signed
   * out elsewhere: their Bauta sessions end, and Bauta answers with a LogoutResponse), or the
   * signed LogoutResponse to Bauta's own request (back to where the user was going). Unsigned
   * messages are refused.
   */
  app.get('/auth/v1/sso/saml/slo', async (req, reply) => {
    const fail = (status: number, code: string, message: string) => {
      req.log.warn({ code, message }, 'saml logout refused');
      return reply.code(status).type('application/json').send({ code, message });
    };
    if (!cfg.auth.saml.enabled) return fail(404, 'saml_provider_disabled', 'SAML single sign-on is turned off');
    const raw = req.url.includes('?') ? req.url.slice(req.url.indexOf('?') + 1) : '';
    const q = new URLSearchParams(raw);
    const message = q.get('SAMLRequest') ?? q.get('SAMLResponse');
    if (!message || raw.length > 64 * 1024)
      return fail(400, 'saml_message_missing', 'SAMLRequest or SAMLResponse is required');
    let xml = '';
    try {
      xml = inflateRawSync(Buffer.from(message, 'base64'), { maxOutputLength: 256 * 1024 }).toString('utf8');
    } catch {
      return fail(400, 'saml_message_invalid', 'The message is not a deflated SAML message');
    }
    const issuer = /<(?:\w+:)?Issuer\b[^>]*>\s*([^<\s]+)\s*<\/(?:\w+:)?Issuer>/.exec(xml)?.[1];
    const provider: ProviderRow | undefined = issuer
      ? (await db.query(`SELECT * FROM auth.sso_providers WHERE entity_id = $1`, [issuer])).rows[0]
      : undefined;
    if (!provider || provider.disabled) return fail(400, 'saml_idp_not_found', 'Unknown or disabled identity provider');
    const { cache, consumed } = cacheFor(provider.id, undefined, 'logout');
    const saml = samlFor(provider, cache);
    let result;
    try {
      result = await saml.validateRedirectAsync(raw);
    } catch (e) {
      ctx.sentinel.record({
        ip: req.ip,
        kind: 'saml_logout_rejected',
        category: 'sso',
        severity: 2,
        detail: { provider: provider.id, reason: (e as Error).message.slice(0, 200) },
      });
      return fail(400, 'saml_logout_invalid', (e as Error).message.slice(0, 300));
    }
    if (q.get('SAMLRequest')) {
      const profile = result.profile;
      if (!profile?.nameID) return fail(400, 'saml_logout_invalid', 'The LogoutRequest names no one');
      const users = await endSessionsFor(provider.id, profile.nameID);
      await audit(ctx, req, { role: 'service_role', actor: `sso:${provider.id}` }, 'auth.sso.logout', provider.id, {
        users: users.length,
      });
      const url = await saml.getLogoutResponseUrlAsync(profile, result.relayState ?? '', {}, true);
      return reply.redirect(url, 303);
    }
    const relay = consumed();
    return reply.redirect(relay?.redirect_to ?? cfg.auth.siteUrl, 303);
  });

  async function acs(req: FastifyRequest, reply: FastifyReply) {
    const fail = (status: number, code: string, message: string) => {
      req.log.warn({ code, message }, 'saml sign-in refused');
      return reply.code(status).type('application/json').send({ code, message });
    };
    if (!cfg.auth.saml.enabled) return fail(404, 'saml_provider_disabled', 'SAML single sign-on is turned off');
    const form = (req.body ?? {}) as Record<string, unknown>;
    if (typeof form.SAMLResponse !== 'string' || form.SAMLResponse.length > 1024 * 1024)
      return fail(400, 'saml_response_missing', 'SAMLResponse is required');

    // Find the provider by the (still unverified) issuer; node-saml then checks the signature against
    // that provider's certificates and the issuer again.
    const xml = Buffer.from(form.SAMLResponse, 'base64').toString('utf8');
    const issuer = /<(?:\w+:)?Issuer\b[^>]*>\s*([^<\s]+)\s*<\/(?:\w+:)?Issuer>/.exec(xml)?.[1];
    const provider: ProviderRow | undefined = issuer
      ? (await db.query(`SELECT * FROM auth.sso_providers WHERE entity_id = $1`, [issuer])).rows[0]
      : undefined;
    if (!provider || provider.disabled) return fail(400, 'saml_idp_not_found', 'Unknown or disabled identity provider');

    // A provider that must encrypt: a response with a readable assertion is refused, whatever else.
    if (provider.want_encrypted_assertions && !/<(?:\w+:)?EncryptedAssertion\b/.test(xml))
      return fail(400, 'saml_assertion_not_encrypted', 'This provider must encrypt its assertions');
    const { cache, consumed } = cacheFor(provider.id);
    let profile;
    try {
      const result = await samlFor(provider, cache).validatePostResponseAsync({
        SAMLResponse: form.SAMLResponse,
        ...(typeof form.RelayState === 'string' && { RelayState: form.RelayState }),
      });
      profile = result.profile;
    } catch (e) {
      ctx.sentinel.record({
        ip: req.ip,
        kind: 'saml_response_rejected',
        category: 'sso',
        severity: 2,
        detail: { provider: provider.id, reason: (e as Error).message.slice(0, 200) },
      });
      return fail(400, 'saml_assertion_invalid', (e as Error).message.slice(0, 300));
    }
    const relay = consumed();
    if (!profile || !relay) return fail(400, 'saml_assertion_invalid', 'The response answers no pending sign-in');

    const attrs = {
      ...(profile as Record<string, unknown>),
      ...((profile.attributes as Record<string, unknown>) ?? {}),
    };
    const mapped = mapAttributes(provider.attribute_mapping, attrs);
    const email = String(
      mapped.email ?? profile.email ?? profile.mail ?? (/@/.test(profile.nameID) ? profile.nameID : '') ?? '',
    )
      .trim()
      .toLowerCase();
    // An address is trusted only within the domains this provider was registered for: an identity
    // provider can't claim accounts in someone else's domain.
    const domains = (
      await db.query(`SELECT domain FROM auth.sso_domains WHERE sso_provider_id = $1`, [provider.id])
    ).rows.map((r) => r.domain as string);
    const emailDomain = email.split('@')[1] ?? '';
    const trusted = !!email && domains.includes(emailDomain);

    let user;
    const c: pg.PoolClient = await db.pool.connect();
    try {
      await c.query('BEGIN');
      user = await upsertExternalUser(ctx, c, `sso:${provider.id}`, {
        id: profile.nameID,
        email: email || null,
        emailVerified: trusted,
        name: typeof mapped.name === 'string' ? mapped.name : undefined,
        raw: {
          sso_provider_id: provider.id,
          name_id: profile.nameID,
          name_id_format: profile.nameIDFormat,
          session_index: profile.sessionIndex,
          custom_claims: mapped,
        },
      });
      await c.query('COMMIT');
    } catch (e) {
      await c.query('ROLLBACK').catch(() => {});
      const err = e as ApiError;
      return fail(err.status && err.status < 500 ? err.status : 500, err.code ?? 'server_error', err.message);
    } finally {
      c.release();
    }
    if (isBanned(user)) return fail(403, 'user_banned', 'User is banned');

    if (relay.code_challenge) {
      const authCode = randomBytes(32).toString('base64url');
      await db.query(
        `INSERT INTO auth.flow_state (provider, provider_verifier, redirect_to, code_challenge, code_challenge_method,
                                      auth_code, user_id, expires_at)
         VALUES ($1, NULL, $2, $3, $4, $5, $6, now() + make_interval(secs => $7))`,
        [
          `sso:${provider.id}`,
          relay.redirect_to,
          relay.code_challenge,
          relay.code_challenge_method,
          authCode,
          user.id,
          AUTH_CODE_TTL_SEC,
        ],
      );
      const u = new URL(relay.redirect_to);
      u.searchParams.set('code', authCode);
      return reply.redirect(u.toString(), 303);
    }
    const session = await ctx.auth.sessions.issue(db, user, { method: 'sso/saml', req });
    const fragment = new URLSearchParams({
      access_token: session.access_token,
      refresh_token: session.refresh_token,
      expires_in: String(session.expires_in),
      expires_at: String(session.expires_at),
      token_type: 'bearer',
    });
    return reply.redirect(`${relay.redirect_to}#${fragment}`, 303);
  }

  function mapAttributes(mapping: AttributeMapping, attrs: Record<string, unknown>) {
    const out: Record<string, unknown> = {};
    for (const [key, rule] of Object.entries(mapping.keys ?? {})) {
      const names = [...(rule.name ? [rule.name] : []), ...(rule.names ?? [])];
      let value: unknown;
      for (const n of names) {
        if (attrs[n] !== undefined) {
          value = attrs[n];
          break;
        }
      }
      if (value === undefined) value = rule.default;
      if (value === undefined) continue;
      out[key] = rule.array ? [value].flat() : Array.isArray(value) ? value[0] : value;
    }
    return out;
  }

  // ------------------------------------------------------------------ admin: identity providers

  const view = async (p: ProviderRow) => ({
    id: p.id,
    name: p.name,
    disabled: p.disabled,
    saml: {
      entity_id: p.entity_id,
      sso_url: p.sso_url,
      metadata_url: p.metadata_url,
      metadata_xml: p.metadata_xml,
      attribute_mapping: p.attribute_mapping,
      name_id_format: p.name_id_format,
      certificates: p.certificates.length,
      slo_url: p.slo_url,
      want_encrypted_assertions: p.want_encrypted_assertions,
    },
    domains: (
      await db.query(`SELECT domain FROM auth.sso_domains WHERE sso_provider_id = $1 ORDER BY domain`, [p.id])
    ).rows.map((r) => ({ domain: r.domain })),
    sp: spInfo(),
    created_at: p.created_at,
    updated_at: p.updated_at,
  });

  const spInfo = () => ({
    entity_id: spEntityId(),
    acs_url: acsUrl(),
    slo_url: sloUrl(),
    metadata_url: spEntityId(),
    // Whether Bauta has its own key: needed to receive encrypted assertions.
    encryption: Boolean(spCert()),
  });

  function encryptedFrom(v: unknown): boolean | undefined {
    if (v === undefined) return undefined;
    if (typeof v !== 'boolean')
      throw new ApiError(400, 'want_encrypted_assertions must be true or false', 'validation_failed');
    if (v && !spCert())
      throw new ApiError(
        400,
        'Encrypted assertions need Bauta’s own key: set AUTH_SAML_SP_PRIVATE_KEY and AUTH_SAML_SP_CERTIFICATE',
        'saml_sp_key_missing',
      );
    return v;
  }

  /** Metadata from the request: pasted XML, or fetched from a URL (outbound guard applies). */
  async function metadataFrom(body: Record<string, unknown>) {
    if (typeof body.metadata_xml === 'string' && body.metadata_xml.trim())
      return { xml: body.metadata_xml.trim(), url: null as string | null };
    if (typeof body.metadata_url === 'string' && body.metadata_url.trim()) {
      const url = validateWebhookUrl(
        body.metadata_url.trim(),
        cfg.webhooks.allowPrivateNetworks,
        cfg.env === 'production',
      );
      if (cfg.env === 'production' && !url.startsWith('https:'))
        throw new ApiError(400, 'metadata_url must use https', 'validation_failed');
      let res;
      try {
        res = await guardedFetch(cfg.webhooks.allowPrivateNetworks, cfg.env === 'production')(url, {
          headers: { accept: 'application/samlmetadata+xml, application/xml, text/xml' },
        });
      } catch (e) {
        throw new ApiError(400, `Could not fetch the metadata: ${(e as Error).message}`, 'saml_metadata_fetch_failed');
      }
      if (!res.ok) throw new ApiError(400, `The metadata URL answered ${res.status}`, 'saml_metadata_fetch_failed');
      return { xml: (await res.text()).slice(0, 600 * 1024), url };
    }
    return null;
  }

  function domainsFrom(v: unknown): string[] | undefined {
    if (v === undefined) return undefined;
    if (!Array.isArray(v) || v.length > 50)
      throw new ApiError(400, 'domains must list up to 50 domains', 'validation_failed');
    const out = v.map((d) =>
      String(typeof d === 'object' && d ? (d as { domain?: unknown }).domain : d)
        .trim()
        .toLowerCase(),
    );
    for (const d of out)
      if (!DOMAIN.test(d)) throw new ApiError(400, `${d.slice(0, 100)} is not a domain`, 'validation_failed');
    return [...new Set(out)];
  }

  async function setDomains(c: pg.PoolClient, providerId: string, domains: string[]) {
    await c.query(`DELETE FROM auth.sso_domains WHERE sso_provider_id = $1`, [providerId]);
    for (const d of domains) {
      const taken = (await c.query(`SELECT sso_provider_id FROM auth.sso_domains WHERE domain = $1`, [d])).rows[0];
      if (taken) throw new ApiError(409, `${d} already belongs to another provider`, 'sso_domain_already_exists');
      await c.query(`INSERT INTO auth.sso_domains (domain, sso_provider_id) VALUES ($1, $2)`, [d, providerId]);
    }
  }

  function mappingFrom(v: unknown): AttributeMapping | undefined {
    if (v === undefined) return undefined;
    if (!v || typeof v !== 'object' || Array.isArray(v) || JSON.stringify(v).length > 10_000)
      throw new ApiError(
        400,
        'attribute_mapping must be an object like {"keys": {"email": {"name": "mail"}}}',
        'validation_failed',
      );
    return v as AttributeMapping;
  }

  async function tx<T>(fn: (c: pg.PoolClient) => Promise<T>) {
    const c = await db.pool.connect();
    try {
      await c.query('BEGIN');
      const out = await fn(c);
      await c.query('COMMIT');
      return out;
    } catch (e) {
      await c.query('ROLLBACK').catch(() => {});
      if ((e as { code?: string }).code === '23505')
        throw new ApiError(409, 'A provider with that entity ID already exists', 'saml_idp_already_exists');
      throw e;
    } finally {
      c.release();
    }
  }

  app.get('/auth/v1/admin/sso/providers', async (req) => {
    await requireService(ctx, req);
    const rows = (await db.query(`SELECT * FROM auth.sso_providers ORDER BY created_at DESC`)).rows as ProviderRow[];
    return { items: await Promise.all(rows.map(view)), enabled: cfg.auth.saml.enabled, sp: spInfo() };
  });

  app.post('/auth/v1/admin/sso/providers', async (req, reply) => {
    const admin = await requireService(ctx, req);
    const body = (req.body ?? {}) as Record<string, unknown>;
    if (body.type !== undefined && body.type !== 'saml')
      throw new ApiError(400, 'type must be saml', 'validation_failed');
    const meta = await metadataFrom(body);
    if (!meta) throw new ApiError(400, 'metadata_xml or metadata_url is required', 'validation_failed');
    const parsed = parseIdpMetadata(meta.xml);
    const domains = domainsFrom(body.domains) ?? [];
    const mapping = mappingFrom(body.attribute_mapping) ?? {};
    const name = typeof body.name === 'string' ? body.name.trim().slice(0, 100) || null : null;
    const encrypted = encryptedFrom(body.want_encrypted_assertions) ?? false;
    const row = await tx(async (c) => {
      const r = (
        await c.query(
          `INSERT INTO auth.sso_providers (name, entity_id, sso_url, certificates, metadata_xml, metadata_url,
                                           attribute_mapping, name_id_format, slo_url, want_encrypted_assertions)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10) RETURNING *`,
          [
            name,
            parsed.entityId,
            parsed.ssoUrl,
            parsed.certificates,
            meta.xml,
            meta.url,
            mapping,
            parsed.nameIdFormat,
            parsed.sloUrl,
            encrypted,
          ],
        )
      ).rows[0] as ProviderRow;
      await setDomains(c, r.id, domains);
      return r;
    });
    await audit(ctx, req, admin, 'auth.sso_provider.create', row.id, { entity_id: row.entity_id, domains });
    return reply.code(201).send(await view(row));
  });

  const providerOf = async (req: FastifyRequest) => {
    const id = (req.params as { id: string }).id;
    const row = /^[0-9a-f-]{36}$/i.test(id)
      ? ((await db.query(`SELECT * FROM auth.sso_providers WHERE id = $1`, [id])).rows[0] as ProviderRow | undefined)
      : undefined;
    if (!row) throw new ApiError(404, 'SSO provider not found', 'sso_provider_not_found');
    return row;
  };

  app.get('/auth/v1/admin/sso/providers/:id', async (req) => {
    await requireService(ctx, req);
    return view(await providerOf(req));
  });

  app.put('/auth/v1/admin/sso/providers/:id', async (req) => {
    const admin = await requireService(ctx, req);
    const p = await providerOf(req);
    const body = (req.body ?? {}) as Record<string, unknown>;
    const meta = await metadataFrom(body);
    const parsed = meta ? parseIdpMetadata(meta.xml) : null;
    if (parsed && parsed.entityId !== p.entity_id)
      throw new ApiError(400, 'The new metadata is for a different entity ID; add a new provider', 'validation_failed');
    const domains = domainsFrom(body.domains);
    const mapping = mappingFrom(body.attribute_mapping);
    if (body.disabled !== undefined && typeof body.disabled !== 'boolean')
      throw new ApiError(400, 'disabled must be true or false', 'validation_failed');
    const encrypted = encryptedFrom(body.want_encrypted_assertions);
    const row = await tx(async (c) => {
      const r = (
        await c.query(
          `UPDATE auth.sso_providers
              SET sso_url = coalesce($2, sso_url), certificates = coalesce($3, certificates),
                  metadata_xml = coalesce($4, metadata_xml), metadata_url = CASE WHEN $4::text IS NULL THEN metadata_url ELSE $5 END,
                  attribute_mapping = coalesce($6, attribute_mapping), disabled = coalesce($7, disabled),
                  name = CASE WHEN $8 THEN $9 ELSE name END,
                  slo_url = CASE WHEN $4::text IS NULL THEN slo_url ELSE $10 END,
                  want_encrypted_assertions = coalesce($11, want_encrypted_assertions), updated_at = now()
            WHERE id = $1 RETURNING *`,
          [
            p.id,
            parsed?.ssoUrl ?? null,
            parsed?.certificates ?? null,
            meta?.xml ?? null,
            meta?.url ?? null,
            mapping ?? null,
            body.disabled ?? null,
            typeof body.name === 'string',
            typeof body.name === 'string' ? body.name.trim().slice(0, 100) || null : null,
            parsed?.sloUrl ?? null,
            encrypted ?? null,
          ],
        )
      ).rows[0] as ProviderRow;
      if (domains) await setDomains(c, p.id, domains);
      return r;
    });
    await audit(ctx, req, admin, 'auth.sso_provider.update', p.id, { fields: Object.keys(body) });
    return view(row);
  });

  app.delete('/auth/v1/admin/sso/providers/:id', async (req) => {
    const admin = await requireService(ctx, req);
    const p = await providerOf(req);
    const out = await view(p);
    await db.query(`DELETE FROM auth.sso_providers WHERE id = $1`, [p.id]);
    await audit(ctx, req, admin, 'auth.sso_provider.delete', p.id, { entity_id: p.entity_id });
    return out;
  });
}
