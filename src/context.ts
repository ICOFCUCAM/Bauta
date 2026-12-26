import { claimsForActor, isAdminToken, type AccessService } from './admin/access.js';
import type { FastifyBaseLogger, FastifyRequest } from 'fastify';
import type { Config } from './config.js';
import { currentBranch, onMain, type Claims, type Database } from './db/index.js';
import type { Jwt } from './auth/jwt.js';
import type { SchemaCache } from './rest/schema.js';
import type { Sentinel } from './sentinel/index.js';
import type { Auditor } from './sentinel/auditor.js';
import { ApiError } from './rest/query.js';
import { raiseLeak } from './admin/secret-scanning.js';
import type { Metrics } from './metrics.js';
import type { SessionService } from './auth/session.js';
import type { OneTimeTokens } from './auth/otp.js';
import type { Mailer } from './auth/mailer.js';
import type { SmsSender } from './auth/sms.js';
import type { GrantHandler } from './auth/routes.js';

export interface Ctx {
  /** Scoped admin access tokens (design 02). */
  access: AccessService;
  cfg: Config;
  db: Database;
  jwt: Jwt;
  schema: SchemaCache;
  sentinel: Sentinel;
  /** Whether Sentinel may run here (src/licensing/sentinel.ts). */
  sentinelLicence?: import('./licensing/sentinel.js').SentinelLicence;
  auditor: Auditor;
  metrics: Metrics;
  /** The unified log, request statistics and traces (design 07). */
  /** Publishable and secret API keys (gap batch 7). */
  apiKeys?: import('./admin/api-keys.js').ApiKeyStore;
  /** Project event webhooks (gap batch 7): told of every audited action. */
  projectWebhooks?: import('./admin/project-webhooks.js').ProjectWebhooks;
  /** Runtime settings stored on top of the environment (gap batch 2). */
  settings?: import('./settings/store.js').SettingsStore;
  telemetry?: import('./observability/telemetry.js').Telemetry;
  /** Error tracking (M3.2): unhandled server errors and failed functions, grouped. */
  errors?: import('./observability/errors.js').ErrorTracker;
  /** The built-in connection pooler. */
  pooler?: import('./pooler/index.js').Pooler;
  /** Read replicas that answer REST reads while they keep up (gap batch 8). */
  replicas?: import('./db/replicas.js').ReplicaSet;
  /** Semantic search's embedding worker (M6.16). */
  embeddings?: import('./search/embeddings.js').EmbeddingWorker;
  log: FastifyBaseLogger;
  /** Drain and exit for a supervisor to restart (set by the process entry point; absent in tests). */
  restart?: () => void;
  auth: {
    sessions: SessionService;
    tokens: OneTimeTokens;
    mailer: Mailer;
    sms: SmsSender;
    /** Auth hooks, CAPTCHA and email templates (design 11). */
    hooks: import('./auth/hooks.js').AuthHooks;
    /** Asymmetric signing keys (design 11). */
    keys: import('./auth/keys.js').KeyRing;
    /** Token grant handlers by grant_type (password, refresh_token, pkce, ...). */
    grants: Map<string, GrantHandler>;
    /** Security notices emailed to users when their account changes (gap batch 6). */
    notices: import('./auth/notices.js').SecurityNotices;
    /** User and session risk, adaptive MFA and containment (SEC-08/09/11/12). */
    risk?: import('./auth/risk.js').RiskEngine;
  };
}

/**
 * Resolve the caller's identity. A user access token in Authorization wins;
 * otherwise the project API key (anon or service_role) in `apikey` is used.
 */
export async function claimsFor(ctx: Ctx, req: FastifyRequest, opts: { optional?: boolean } = {}): Promise<Claims> {
  const c = await resolveClaims(ctx, req, opts);
  req.callerClaims = c as { role?: string; sub?: string };
  return c;
}

async function resolveClaims(ctx: Ctx, req: FastifyRequest, opts: { optional?: boolean }): Promise<Claims> {
  const auth = req.headers.authorization;
  const bearer =
    typeof auth === 'string' && /^bearer\s+/i.test(auth) ? auth.replace(/^bearer\s+/i, '').trim() : undefined;
  const apikey = typeof req.headers.apikey === 'string' ? req.headers.apikey : undefined;
  const token = bearer || apikey;
  if (!token) {
    if (opts.optional) return { role: 'anon' };
    throw new ApiError(401, 'Missing apikey header or Authorization bearer token', 'no_credentials');
  }
  if (isAdminToken(token)) {
    // Normally resolved (and its permission checked) by the access hook before the handler runs.
    req.adminActor ??= await ctx.access.resolve(token, req);
    return claimsForActor(req.adminActor);
  }
  const claims = await ctx.jwt.verify(token, { allowStepUp: stepUpAllowed(req) });
  // A secret key belongs on servers: a browser page on another site must never hold one.
  if ((claims as { api_key_kind?: string }).api_key_kind === 'secret' && fromOtherSite(ctx, req)) {
    // Recorded so the advisor can say the key leaked and should be replaced (gap batch 9).
    ctx.telemetry?.log({
      service: 'security',
      level: 'warn',
      event: 'security.secret_key_in_browser',
      request_id: req.id,
      method: req.method,
      path: req.url.split('?')[0].slice(0, 300),
      ip: req.ip,
      message: 'A secret API key was sent from a browser page on another site',
      data: { api_key: (claims as { api_key?: string }).api_key, origin: String(req.headers.origin).slice(0, 200) },
    });
    // The first sighting marks the key leaked (shown on the API keys page, raised once).
    const keyId = (claims as { api_key?: string }).api_key;
    if (keyId && keyId !== 'internal' && ctx.apiKeys)
      void ctx.apiKeys
        .markLeaked(keyId, 'browser', String(req.headers.origin ?? '').slice(0, 200) || null)
        .then((k) => k && raiseLeak(ctx, req, k, false))
        .catch((err) => ctx.log.warn({ err }, 'could not mark the secret key leaked'));
    throw new ApiError(
      401,
      'Secret API keys can’t be used from a browser: use a publishable key there',
      'secret_key_in_browser',
    );
  }
  const imp = (claims as { impersonation?: { id: string; read_only: boolean; by: string } }).impersonation;
  if (imp && req.method !== 'GET' && req.method !== 'HEAD' && req.method !== 'OPTIONS') {
    // Acting as a user never creates or changes the user's credentials: an MFA factor or a passkey
    // verified here would mint a session of its own that outlives the impersonation, and changing
    // the password, email or phone would take the account over.
    const path = req.url.split('?')[0];
    const body = (req.body ?? {}) as Record<string, unknown>;
    if (
      /^\/auth\/v1\/(factors|passkeys|user\/identities)(\/|$)/.test(path) ||
      (path === '/auth/v1/user' && ['password', 'email', 'phone'].some((k) => body[k] !== undefined))
    )
      throw new ApiError(403, "Credentials can't be changed while acting as a user", 'impersonation_credentials');
  }
  if (imp && !['GET', 'HEAD', 'OPTIONS'].includes(req.method) && req.url.split('?')[0] !== '/auth/v1/logout') {
    if (imp.read_only) throw new ApiError(403, 'This impersonation is read-only', 'impersonation_read_only');
    // Changes made while acting as a user are recorded against the administrator (design 12).
    void audit(ctx, req, claims, 'auth.impersonation.write', String(claims.sub), {
      impersonation: imp.id,
      by: imp.by,
      method: req.method,
      path: req.url.split('?')[0],
    }).catch(() => {});
  }
  return claims;
}

/** Where a session waiting for an MFA step-up (a risky sign-in) may be used: to pass MFA or sign out. */
function stepUpAllowed(req: FastifyRequest) {
  const path = req.url.split('?')[0];
  return (
    /^\/auth\/v1\/factors(\/|$)/.test(path) ||
    path === '/auth/v1/logout' ||
    (path === '/auth/v1/user' && req.method === 'GET')
  );
}

/** A request a browser sent from a page on another site (its Origin isn't this server). */
function fromOtherSite(ctx: Ctx, req: FastifyRequest) {
  const origin = req.headers.origin;
  if (typeof origin !== 'string' || !origin || origin === 'null') return false;
  const own = new Set([new URL(ctx.cfg.auth.externalUrl).origin, `${req.protocol}://${req.headers.host ?? ''}`]);
  return !own.has(origin);
}

export async function requireService(ctx: Ctx, req: FastifyRequest): Promise<Claims> {
  const c = await claimsFor(ctx, req);
  if (c.role !== 'service_role') throw new ApiError(403, 'This endpoint requires the service_role key', 'forbidden');
  return c;
}

export async function requireUser(ctx: Ctx, req: FastifyRequest): Promise<Claims & { sub: string }> {
  const c = await claimsFor(ctx, req);
  if (c.role !== 'authenticated' || !c.sub)
    throw new ApiError(401, 'A signed-in user token is required', 'not_signed_in');
  // A token BautaBase issued to an OAuth app (gap batch 6) reads data under RLS, but never manages the
  // account: no password, email, factor, identity or consent changes. It may only end its own session.
  if (typeof c.client_id === 'string' && c.iss === 'bauta') {
    const ownLogout =
      req.routeOptions?.url === '/auth/v1/logout' &&
      ((req.query as { scope?: string } | undefined)?.scope ?? 'local') === 'local';
    if (!ownLogout)
      throw new ApiError(403, 'Tokens issued to OAuth apps can’t manage the account', 'oauth_app_token_not_allowed');
  }
  return c as Claims & { sub: string };
}

/**
 * Record an administrative action in the append-only audit log. A failed write
 * is logged loudly but does not undo the action that already happened.
 */
export async function audit(
  ctx: Ctx,
  req: FastifyRequest,
  claims: Claims,
  action: string,
  target: string | null,
  detail: Record<string, unknown> = {},
): Promise<void> {
  // The audit log is the project's, also for work done on a branch (Studio's branch switcher).
  const branch = currentBranch()?.name;
  if (branch) detail = { ...detail, branch };
  return onMain(() => auditOnMain(ctx, req, claims, action, target, detail));
}

async function auditOnMain(
  ctx: Ctx,
  req: FastifyRequest,
  claims: Claims,
  action: string,
  target: string | null,
  detail: Record<string, unknown>,
): Promise<void> {
  try {
    await ctx.db.query(
      `INSERT INTO bauta.audit_log (actor, action, target, ip, request_id, detail) VALUES ($1, $2, $3, $4, $5, $6)`,
      [(claims.actor as string | undefined) ?? claims.sub ?? claims.role, action, target, req.ip, req.id, detail],
    );
    // Every audited action is also a project event that webhooks can subscribe to. Queued before the
    // request returns, so the next delivery run sees it (emit never throws).
    await ctx.projectWebhooks?.emit(action, {
      actor: (claims.actor as string | undefined) ?? claims.sub ?? claims.role,
      target,
      detail,
      request_id: req.id,
    });
  } catch (err) {
    ctx.log.error({ err, action, target }, 'failed to write audit log entry');
  }
}
