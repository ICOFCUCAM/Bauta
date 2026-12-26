import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { exportJWK, generateKeyPair, importJWK, SignJWT, type JWK } from 'jose';
import { audit, requireService, type Ctx } from '../context.js';
import { SecretBox } from '../auth/mfa.js';
import { ApiError } from '../rest/query.js';
import { SERVICE_KEY_ACTOR } from './access.js';

/**
 * The organisation (transformation plan, phase D1).
 *
 * One BautaBase project acts as the organisation: it is an OpenID Connect provider for its own team
 * members, at `<this project>/org/v1`. Each of the organisation's other projects sets this issuer
 * as its Studio single sign-on (Settings → Team access), with the client id and secret made here.
 * A member then signs in to any of them with their organisation account and two-factor.
 *
 * What crosses between projects is only a signed statement that this member (email, name, the
 * role they hold in the organisation) is signing in now, given to the project they approved,
 * for five minutes. Every project still decides who may enter and with which role, and keeps its
 * own sessions and audit log. No password, session or key leaves either project.
 */

const REQUEST_MINUTES = 10;
const CODE_SECONDS = 60;
const ID_TOKEN_SECONDS = 300;
const sha = (v: string) => createHash('sha256').update(v).digest('base64url');
const b64 = (n: number) => randomBytes(n).toString('base64url');

function same(a: string, b: string) {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}

export function orgRoutes(app: FastifyInstance, ctx: Ctx) {
  const { db, cfg } = ctx;
  const box = new SecretBox(cfg.jwtSecret, 'org-id-token-key');
  const issuer = () => `${cfg.auth.externalUrl}/org/v1`;
  const studio = (hash: string) => {
    const u = new URL('/studio/', cfg.auth.externalUrl);
    u.hash = hash;
    return u.toString();
  };

  /** The signing key, made on first use. */
  let key: { kid: string; privateKey: CryptoKey | Uint8Array; jwk: JWK } | undefined;
  async function signingKey() {
    if (key) return key;
    let row = (
      await db.query(`SELECT kid, private_enc, public_jwk FROM bauta.org_keys ORDER BY created_at DESC LIMIT 1`)
    ).rows[0];
    if (!row) {
      const pair = await generateKeyPair('RS256', { extractable: true, modulusLength: 2048 });
      const kid = b64(12);
      const pub = { ...(await exportJWK(pair.publicKey)), kid, alg: 'RS256', use: 'sig' };
      const priv = await exportJWK(pair.privateKey);
      await db.query(
        `INSERT INTO bauta.org_keys (kid, private_enc, public_jwk) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING`,
        [kid, box.seal(Buffer.from(JSON.stringify(priv))), pub],
      );
      row = (await db.query(`SELECT kid, private_enc, public_jwk FROM bauta.org_keys ORDER BY created_at DESC LIMIT 1`))
        .rows[0];
    }
    const priv = JSON.parse(box.open(row.private_enc).toString('utf8')) as JWK;
    key = { kid: row.kid, privateKey: await importJWK(priv, 'RS256'), jwk: row.public_jwk };
    return key;
  }

  /** The provider is there once at least one project of the organisation is registered. */
  const enabled = async () =>
    Boolean((await db.query(`SELECT 1 FROM bauta.org_projects WHERE revoked_at IS NULL LIMIT 1`)).rowCount);
  const notFound = (reply: FastifyReply) => reply.code(404).send({ error: 'not_found' });

  // ------------------------------------------------------------------ the provider

  app.get('/org/v1/.well-known/openid-configuration', async (_req, reply) => {
    if (!(await enabled())) return notFound(reply);
    const iss = issuer();
    return {
      issuer: iss,
      authorization_endpoint: `${iss}/authorize`,
      token_endpoint: `${iss}/token`,
      jwks_uri: `${iss}/jwks`,
      response_types_supported: ['code'],
      grant_types_supported: ['authorization_code'],
      subject_types_supported: ['public'],
      id_token_signing_alg_values_supported: ['RS256'],
      code_challenge_methods_supported: ['S256'],
      token_endpoint_auth_methods_supported: ['client_secret_basic', 'client_secret_post'],
      scopes_supported: ['openid', 'email', 'profile'],
      claims_supported: ['sub', 'email', 'email_verified', 'name', 'bauta_org_role'],
    };
  });

  app.get('/org/v1/jwks', async (_req, reply) => {
    if (!(await enabled())) return notFound(reply);
    const rows = (await db.query<{ public_jwk: JWK }>(`SELECT public_jwk FROM bauta.org_keys`)).rows;
    if (!rows.length) await signingKey();
    return {
      keys: (await db.query<{ public_jwk: JWK }>(`SELECT public_jwk FROM bauta.org_keys`)).rows.map(
        (r) => r.public_jwk,
      ),
    };
  });

  /** A project sends the member here; they approve in this project's Studio. */
  app.get('/org/v1/authorize', async (req, reply) => {
    const q = req.query as Record<string, string | undefined>;
    const p = q.client_id
      ? (
          await db.query(
            `SELECT id, redirect_uri FROM bauta.org_projects WHERE client_id = $1 AND revoked_at IS NULL`,
            [q.client_id],
          )
        ).rows[0]
      : undefined;
    // Never redirect anywhere but the project's registered address.
    if (!p || q.redirect_uri !== p.redirect_uri)
      return reply
        .code(400)
        .send({ error: 'invalid_request', error_description: 'Unknown client or redirect address' });
    const back = (error: string) => {
      const u = new URL(p.redirect_uri);
      u.searchParams.set('error', error);
      if (q.state) u.searchParams.set('state', q.state);
      return reply.redirect(u.toString(), 302);
    };
    if (q.response_type !== 'code') return back('unsupported_response_type');
    if (q.code_challenge_method !== 'S256' || !/^[A-Za-z0-9_-]{43}$/.test(q.code_challenge ?? ''))
      return back('invalid_request');
    if (!q.state || q.state.length > 200 || (q.nonce && q.nonce.length > 200)) return back('invalid_request');
    if (
      !String(q.scope ?? '')
        .split(' ')
        .includes('openid')
    )
      return back('invalid_scope');
    await db.query(`DELETE FROM bauta.org_requests WHERE expires_at < now() - interval '1 hour'`);
    const r = await db.query(
      `INSERT INTO bauta.org_requests (project_id, state, nonce, code_challenge, expires_at)
       VALUES ($1, $2, $3, $4, now() + make_interval(mins => $5)) RETURNING id`,
      [p.id, q.state, q.nonce ?? null, q.code_challenge, REQUEST_MINUTES],
    );
    return reply.redirect(studio(`#/org-signin?request=${r.rows[0].id}`), 302);
  });

  /** The project trades the one-time code for the signed ID token. */
  async function token(req: FastifyRequest, reply: FastifyReply) {
    const b = (req.body ?? {}) as Record<string, string | undefined>;
    let clientId = b.client_id;
    let secret = b.client_secret;
    const basic = /^Basic (.+)$/i.exec(String(req.headers.authorization ?? ''));
    if (basic) {
      const [i, s] = Buffer.from(basic[1], 'base64').toString('utf8').split(':');
      clientId = decodeURIComponent(i ?? '');
      secret = decodeURIComponent(s ?? '');
    }
    const fail = (status: number, error: string, description: string) =>
      reply.code(status).header('cache-control', 'no-store').send({ error, error_description: description });
    const p = clientId
      ? (
          await db.query(
            `SELECT id, client_id, secret_hash, redirect_uri, roles FROM bauta.org_projects WHERE client_id = $1 AND revoked_at IS NULL`,
            [clientId],
          )
        ).rows[0]
      : undefined;
    if (!p || !secret || !same(sha(secret), p.secret_hash)) return fail(401, 'invalid_client', 'Unknown client');
    if (b.grant_type !== 'authorization_code') return fail(400, 'unsupported_grant_type', 'Only authorization_code');
    if (b.redirect_uri !== p.redirect_uri) return fail(400, 'invalid_grant', 'Wrong redirect address');
    const r = (
      await db.query(
        `UPDATE bauta.org_requests SET status = 'used'
          WHERE code_hash = $1 AND project_id = $2 AND status = 'approved' AND expires_at > now()
          RETURNING member_id, nonce, code_challenge`,
        [sha(String(b.code ?? '')), p.id],
      )
    ).rows[0];
    if (!r) return fail(400, 'invalid_grant', 'This code is unknown, used or expired');
    if (!b.code_verifier || sha(b.code_verifier) !== r.code_challenge)
      return fail(400, 'invalid_grant', 'The PKCE verifier does not match');
    const m = (
      await db.query(`SELECT id, email, name, role, status FROM bauta.admin_members WHERE id = $1`, [r.member_id])
    ).rows[0];
    if (!m || m.status !== 'active') return fail(400, 'invalid_grant', 'This member is no longer active');
    const k = await signingKey();
    const now = Math.floor(Date.now() / 1000);
    const idToken = await new SignJWT({
      email: m.email,
      email_verified: true,
      name: m.name ?? m.email,
      bauta_org_role: m.role,
      ...(r.nonce ? { nonce: r.nonce } : {}),
    })
      .setProtectedHeader({ alg: 'RS256', kid: k.kid, typ: 'JWT' })
      .setIssuer(issuer())
      .setAudience(p.client_id)
      .setSubject(m.id)
      .setIssuedAt(now)
      .setExpirationTime(now + ID_TOKEN_SECONDS)
      .sign(k.privateKey);
    await db.query(`UPDATE bauta.org_projects SET last_used_at = now() WHERE id = $1`, [p.id]);
    return reply.header('cache-control', 'no-store').send({
      // The ID token is all a project needs; the access token opens nothing here.
      access_token: b64(32),
      token_type: 'Bearer',
      expires_in: ID_TOKEN_SECONDS,
      id_token: idToken,
    });
  }
  void app.register(async (scope) => {
    scope.addContentTypeParser(
      'application/x-www-form-urlencoded',
      { parseAs: 'string', bodyLimit: 16 * 1024 },
      (_req, body, done) => done(null, Object.fromEntries(new URLSearchParams(body as string))),
    );
    scope.post('/org/v1/token', token);
  });

  // ------------------------------------------------------------------ the member approves

  /** A signed-in member with two-factor done, allowed into the project that asks. */
  async function pending(req: FastifyRequest) {
    const id = (req.params as { id: string }).id;
    if (!/^[0-9a-f-]{36}$/.test(id)) throw new ApiError(404, 'Sign-in request not found', 'request_not_found');
    const r = (
      await db.query(
        `SELECT r.id, r.state, r.status, r.expires_at, p.id AS project_id, p.name, p.url, p.redirect_uri, p.roles
           FROM bauta.org_requests r JOIN bauta.org_projects p ON p.id = r.project_id
          WHERE r.id = $1 AND p.revoked_at IS NULL`,
        [id],
      )
    ).rows[0];
    if (!r || r.status !== 'pending' || new Date(r.expires_at) <= new Date())
      throw new ApiError(404, 'This sign-in request expired: start again from the other project', 'request_not_found');
    await requireService(ctx, req);
    const actor = req.adminActor;
    if (actor?.kind !== 'member' || !actor.member || actor.member.mfa !== 'ok')
      throw new ApiError(403, 'Sign in to this Studio with your own account to continue', 'member_required');
    const allowed = !r.roles || r.roles.includes(actor.member.role);
    return { r, actor, allowed };
  }

  app.get('/admin/v1/org/requests/:id', async (req) => {
    const { r, allowed } = await pending(req);
    return { project: { name: r.name, url: r.url }, allowed, expires_at: r.expires_at };
  });

  app.post('/admin/v1/org/requests/:id/:decision', async (req) => {
    const decision = (req.params as { decision: string }).decision;
    if (decision !== 'approve' && decision !== 'deny') throw new ApiError(404, 'Not found');
    const { r, actor, allowed } = await pending(req);
    const u = new URL(r.redirect_uri);
    u.searchParams.set('state', r.state);
    const claims = { role: 'service_role' as const, actor: actor.label };
    if (decision === 'deny' || !allowed) {
      await db.query(`UPDATE bauta.org_requests SET status = 'denied' WHERE id = $1`, [r.id]);
      u.searchParams.set('error', 'access_denied');
      if (!allowed)
        await audit(ctx, req, claims, 'org.sign_in_refused', r.name, {
          project: r.project_id,
          role: actor.member!.role,
        });
      return { redirect: u.toString() };
    }
    const code = b64(32);
    const ok = await db.query(
      `UPDATE bauta.org_requests SET status = 'approved', member_id = $2, code_hash = $3,
              expires_at = now() + make_interval(secs => $4)
        WHERE id = $1 AND status = 'pending' RETURNING id`,
      [r.id, actor.member!.id, sha(code), CODE_SECONDS],
    );
    if (!ok.rowCount) throw new ApiError(409, 'This sign-in request was used meanwhile', 'request_used');
    await audit(ctx, req, claims, 'org.sign_in', r.name, { project: r.project_id });
    u.searchParams.set('code', code);
    return { redirect: u.toString() };
  });

  // ------------------------------------------------------------------ the organisation's projects

  const manager = async (req: FastifyRequest) => {
    await requireService(ctx, req);
    return req.adminActor ?? SERVICE_KEY_ACTOR;
  };

  app.get('/admin/v1/org/projects', async (req) => {
    await manager(req);
    const rows = (
      await db.query(
        `SELECT id, name, url, client_id, redirect_uri, roles, environment, created_by, created_at, last_used_at
           FROM bauta.org_projects WHERE revoked_at IS NULL ORDER BY created_at`,
      )
    ).rows;
    return { issuer: issuer(), projects: rows };
  });

  app.post('/admin/v1/org/projects', async (req, reply) => {
    const a = await manager(req);
    const b = (req.body ?? {}) as { name?: unknown; url?: unknown; roles?: unknown };
    const name = String(b.name ?? '').trim();
    if (!name || name.length > 100) throw new ApiError(400, 'name is required (up to 100 characters)');
    let url: URL;
    try {
      url = new URL(String(b.url ?? ''));
    } catch {
      throw new ApiError(400, 'url must be the other project’s address, e.g. https://app.example.com');
    }
    const local = ['localhost', '127.0.0.1'].includes(url.hostname) && cfg.env !== 'production';
    if ((url.protocol !== 'https:' && !(local && url.protocol === 'http:')) || url.username || url.password)
      throw new ApiError(400, 'url must start with https://');
    const base = url.origin;
    if (base === new URL(cfg.auth.externalUrl).origin)
      throw new ApiError(400, 'This is the organisation itself: add the organisation’s other projects');
    const roles =
      b.roles === undefined || b.roles === null
        ? null
        : Array.isArray(b.roles) && b.roles.length && b.roles.every((x) => typeof x === 'string')
          ? (b.roles as string[])
          : (() => {
              throw new ApiError(400, 'roles must be a list of role names, or left out for every member');
            })();
    const clientId = `bauta_org_${b64(12)}`;
    const secret = `bauta_orgsec_${b64(32)}`;
    const r = await db.query(
      `INSERT INTO bauta.org_projects (name, url, client_id, secret_hash, redirect_uri, roles, created_by)
       VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING id, name, url, client_id, redirect_uri, roles, created_at`,
      [name, base, clientId, sha(secret), `${base}/admin/v1/session/sso/callback`, roles, a.label],
    );
    await signingKey();
    await audit(ctx, req, { role: 'service_role', actor: a.label }, 'org.project_added', name, { url: base, roles });
    return reply.code(201).send({
      ...r.rows[0],
      client_secret: secret,
      // What to set on the other project (Settings → Team access → Single sign-on).
      settings: {
        ADMIN_SSO_ISSUER: issuer(),
        ADMIN_SSO_CLIENT_ID: clientId,
        ADMIN_SSO_SECRET: secret,
        ADMIN_SSO_LABEL: 'Organisation account',
      },
    });
  });

  app.delete('/admin/v1/org/projects/:id', async (req, reply) => {
    const a = await manager(req);
    const id = (req.params as { id: string }).id;
    if (!/^[0-9a-f-]{36}$/.test(id)) throw new ApiError(404, 'Project not found');
    const r = await db.query(
      `UPDATE bauta.org_projects SET revoked_at = now() WHERE id = $1 AND revoked_at IS NULL RETURNING name`,
      [id],
    );
    if (!r.rowCount) throw new ApiError(404, 'Project not found');
    await db.query(`DELETE FROM bauta.org_requests WHERE project_id = $1`, [id]);
    await audit(ctx, req, { role: 'service_role', actor: a.label }, 'org.project_removed', r.rows[0].name, {});
    return reply.code(204).send();
  });
}
