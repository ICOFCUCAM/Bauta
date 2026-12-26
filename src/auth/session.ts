import { randomBytes, randomUUID } from 'node:crypto';
import type { FastifyRequest } from 'fastify';
import type { Config } from '../config.js';
import type { Database } from '../db/index.js';
import { ApiError } from '../rest/query.js';
import type { Jwt } from './jwt.js';
import { publicUser, sha256, type DbLike, type UserRow } from './users.js';
import { userActor, writeAuthAudit } from './audit-trail.js';
import type { DeviceTrust, SignInDevice } from './devices.js';
import type { RiskEngine } from './risk.js';

export type Aal = 'aal1' | 'aal2';
export interface AmrEntry {
  method: string;
  timestamp: number;
}

export interface IssueOptions {
  /** Existing session id when rotating or upgrading; a new session otherwise. */
  family?: string;
  aal?: Aal;
  amr?: AmrEntry[];
  /** Sign-in method to append to amr (password, otp, oauth, totp, recovery, anonymous...). */
  method?: string;
  req?: FastifyRequest;
  /** An OAuth app (BautaBase as OAuth server) the session is issued to; its refresh tokens are bound to it. */
  clientId?: string | null;
  /** Scopes granted to that app. */
  scope?: string | null;
}

/**
 * Marks a refresh grant made through the OAuth server's token endpoint, by the app given here.
 * A symbol can't arrive in a request body, so callers of /auth/v1/token can't set it.
 */
export const OAUTH_CLIENT = Symbol('oauth_client');

/** Claims the custom access token hook may not change. */
const PROTECTED_CLAIMS = [
  'sub',
  'aud',
  'iss',
  'iat',
  'exp',
  'role',
  'session_id',
  'aal',
  'amr',
  'is_anonymous',
  'client_id',
  'scope',
  'device_id',
  'new_device',
  'step_up_required',
];

/**
 * Issues sessions: a refresh token (stored hashed, grouped by session id) and
 * an access token whose claims RLS policies can read through auth.jwt().
 */
export class SessionService {
  /** Before-user-login hook (design 11); set by the server. */
  beforeLogin?: (user: UserRow, method: string, ip: string | undefined) => Promise<void>;
  /** Device trust and sign-in risk; set by the server. */
  devices?: DeviceTrust;
  /** Must this user's sessions pass MFA (an OPALAVA require_mfa decision)? Set by the server. */
  mfaRequired?: (userId: string) => boolean;
  /** User and session risk (SEC-08/09/11/12); set by the server. */
  risk?: RiskEngine;

  constructor(
    private db: Database,
    private jwt: Jwt,
    private cfg: Config,
  ) {}

  async issue(client: DbLike, user: UserRow, opts: IssueOptions = {}) {
    // A new sign-in (not a refresh or an in-place MFA upgrade) can be vetoed by the before-login hook.
    if (opts.method && !opts.family && this.beforeLogin) await this.beforeLogin(user, opts.method, opts.req?.ip);
    // A locked account (or one that must reset its password) gets no session; OAuth app grants included.
    if (this.risk) await this.risk.checkState(client, user, opts.method, !!opts.family);
    const family = opts.family ?? randomUUID();
    const aal = opts.aal ?? 'aal1';
    const amr = [...(opts.amr ?? [])];
    if (opts.method) amr.push({ method: opts.method, timestamp: Math.floor(Date.now() / 1000) });

    // The session's device. A new sign-in records it and is judged for risk; a refresh or an MFA
    // upgrade keeps the session's device, and a pending MFA step-up until the session reaches aal2.
    let deviceId: string | null = null;
    let newDevice = false;
    let stepUp = false;
    let signIn: SignInDevice | undefined;
    if (opts.family) {
      const prev = (
        await client.query(
          `SELECT device_id, step_up FROM auth.refresh_tokens WHERE family = $1 ORDER BY id DESC LIMIT 1`,
          [family],
        )
      ).rows[0] as { device_id: string | null; step_up: boolean } | undefined;
      deviceId = prev?.device_id ?? null;
      stepUp = !!prev?.step_up && aal !== 'aal2';
      if (deviceId && !opts.method && opts.req && this.devices) await this.devices.seen(client, deviceId, opts.req);
    } else if (opts.method && !opts.clientId && opts.req && this.devices) {
      const d = await this.devices.signIn(client, user, opts.req, opts.method, aal);
      ({ deviceId, stepUp } = d);
      newDevice = d.isNew;
      signIn = d;
    }
    // Session risk: judged at sign-in and again on every refresh (only while AUTH_RISK_MODE is on).
    if (this.risk?.on && opts.req && !opts.clientId) {
      const r = !opts.family
        ? opts.method
          ? await this.risk.onSignIn(client, user, { family, device: signIn, method: opts.method, req: opts.req, aal })
          : { stepUp: false }
        : !opts.method
          ? await this.risk.onRefresh(client, user, { family, deviceId, req: opts.req, aal })
          : { stepUp: false };
      stepUp = stepUp || r.stepUp;
    }
    // require_mfa (OPALAVA): a new sign-in or a refresh below aal2 must step up, when the user has a
    // verified factor to step up with (without one there is nothing to ask for).
    if (!stepUp && aal !== 'aal2' && !opts.clientId && this.mfaRequired?.(user.id)) {
      const n = (
        await client.query(
          `SELECT count(*)::int AS n FROM auth.mfa_factors WHERE user_id = $1 AND status = 'verified'`,
          [user.id],
        )
      ).rows[0].n as number;
      stepUp = n > 0;
    }

    const refresh = randomBytes(32).toString('base64url');
    await client.query(
      `INSERT INTO auth.refresh_tokens (token_hash, user_id, family, expires_at, user_agent, ip, aal, amr,
                                        oauth_client_id, oauth_scope, device_id, step_up)
       VALUES ($1, $2, $3, now() + make_interval(secs => $4), $5, $6, $7, $8, $9, $10, $11, $12)`,
      [
        sha256(refresh),
        user.id,
        family,
        this.cfg.refreshTokenTtlSec,
        String(opts.req?.headers['user-agent'] ?? '').slice(0, 300) || null,
        opts.req?.ip ?? null,
        aal,
        JSON.stringify(amr),
        opts.clientId ?? null,
        opts.clientId ? (opts.scope ?? '') : null,
        deviceId,
        stepUp,
      ],
    );

    // The audit trail, in the same transaction: a sign-in, a refresh, or an in-place MFA upgrade.
    await writeAuthAudit(
      client,
      this.cfg,
      opts.req,
      !opts.family
        ? {
            action: 'login',
            logType: 'account',
            ...userActor(user),
            traits: { provider: opts.method ?? 'unknown', ...(opts.clientId && { client_id: opts.clientId }) },
          }
        : opts.method
          ? { action: 'mfa_verified', logType: 'factor', ...userActor(user), traits: { method: opts.method } }
          : { action: 'token_refreshed', logType: 'token', ...userActor(user) },
    );

    // Single session per user: a new sign-in ends the user's other sessions (not those of OAuth apps,
    // which are separate grants the user made).
    if (!opts.family && !opts.clientId && this.cfg.auth.sessions.singlePerUser) {
      const ended = await client.query(
        `UPDATE auth.refresh_tokens SET revoked = true
          WHERE user_id = $1 AND family <> $2 AND NOT revoked
          RETURNING family`,
        [user.id, family],
      );
      for (const r of ended.rows) this.jwt.revoked?.add(String(r.family));
    }

    const providers = (
      await client.query(`SELECT DISTINCT provider FROM auth.identities WHERE user_id = $1`, [user.id])
    ).rows.map((r) => r.provider as string);
    if (user.phone && !providers.includes('phone')) providers.unshift('phone');
    if (user.email) providers.unshift('email');
    let claims: Record<string, unknown> = {
      sub: user.id,
      role: 'authenticated', // users never receive the service role
      email: user.email,
      phone: user.phone,
      app_metadata: { ...user.app_metadata, provider: providers[0] ?? 'anonymous', providers },
      user_metadata: user.user_metadata,
      session_id: family,
      aal,
      amr,
      is_anonymous: user.is_anonymous,
      ...(opts.clientId && { client_id: opts.clientId, scope: opts.scope ?? '' }),
      ...(deviceId && { device_id: deviceId }),
      ...(newDevice && { new_device: true }),
      // A risky sign-in that must pass MFA: the token only works on the MFA endpoints (Jwt.verify).
      ...(stepUp && { step_up_required: true }),
    };
    claims = await this.applyHook(user, claims, opts.method ?? 'refresh');

    const access = await this.jwt.signClaims(claims);
    return {
      access_token: access,
      token_type: 'bearer' as const,
      expires_in: this.cfg.accessTokenTtlSec,
      expires_at: Math.floor(Date.now() / 1000) + this.cfg.accessTokenTtlSec,
      refresh_token: refresh,
      ...(opts.clientId && { scope: opts.scope ?? '' }),
      user: publicUser(user),
    };
  }

  /** Runs the custom access token hook (set by the server: a SQL function or an https:// endpoint). */
  accessTokenHook?: (event: Record<string, unknown>) => Promise<unknown>;

  /**
   * Custom access token hook: a SQL function `(event jsonb) returns jsonb`, or an https://
   * endpoint, that receives {user_id, claims, authentication_method} and returns {claims}.
   * It may add claims (e.g. a tenant or plan) but can't change protected ones.
   */
  private async applyHook(user: UserRow, claims: Record<string, unknown>, method: string) {
    const hook = this.cfg.auth.accessTokenHook;
    if (!hook) return claims;
    const event = { user_id: user.id, claims, authentication_method: method };
    let result: unknown;
    if (this.accessTokenHook) result = await this.accessTokenHook(event);
    else {
      const [schema, fn] = hook.split('.');
      try {
        const r = await this.db.query(`SELECT "${schema}"."${fn}"($1::jsonb) AS out`, [JSON.stringify(event)]);
        result = r.rows[0]?.out;
      } catch (e) {
        throw new ApiError(500, `Access token hook failed: ${(e as Error).message}`, 'hook_failed');
      }
    }
    const out = (result as { claims?: unknown } | null)?.claims;
    if (!out || typeof out !== 'object' || Array.isArray(out)) {
      throw new ApiError(500, 'Access token hook must return {"claims": {...}}', 'hook_failed');
    }
    const merged: Record<string, unknown> = { ...(out as Record<string, unknown>) };
    for (const k of PROTECTED_CLAIMS) {
      if (k in claims) merged[k] = claims[k];
      else delete merged[k];
    }
    return merged;
  }
}
