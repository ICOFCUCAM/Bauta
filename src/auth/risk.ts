import type { FastifyInstance, FastifyRequest } from 'fastify';
import { RISK_CONTAINMENT, type RiskFactor } from '../config.js';
import { audit, requireService, type Ctx } from '../context.js';
import type { Claims } from '../db/index.js';
import { ApiError } from '../rest/query.js';
import { writeAuthAudit } from './audit-trail.js';
import { networkOf, type SignInDevice } from './devices.js';
import type { Target } from './otp.js';
import type { Aal } from './session.js';
import type { DbLike, UserRow } from './users.js';

/**
 * User and session risk (SEC-08, SEC-09), adaptive MFA (SEC-11) and automated containment (SEC-12).
 *
 * Every event that makes an account riskier is stored as a factor with its weight and time
 * (auth.risk_factors). A user's score is the sum of the factors' weights, each halved every
 * AUTH_RISK_HALF_LIFE seconds, at most 100: it explains itself and decays without a job. A factor
 * tied to a session counts towards that session's risk; a factor tied to none (failed sign-ins,
 * refresh-token reuse, MFA removed, Sentinel events) towards every session of the user.
 *
 * A session is judged when it is issued (a new device or IP network, a password reset followed by a
 * new device) and again on every refresh (its IP network, user agent family or device changed).
 * Networks are IP prefixes (/24, /48): no geolocation database is used.
 *
 * AUTH_RISK_MODE is off by default. In monitor mode the scores and what would have happened are
 * recorded and shown in Studio, and requests behave exactly as before. In enforce mode a risky
 * session must step up to aal2, sensitive actions need aal2, and the containment the owner turned
 * on (AUTH_RISK_CONTAINMENT, none by default) applies; never to protected accounts, and at most
 * AUTH_RISK_CONTAINMENT_MAX_PER_HOUR times an hour.
 */

/** Factors older than this no longer count (their weight has decayed to nothing long before). */
const FACTOR_DAYS = 30;
/** A password reset followed by a sign-in from a new device within this long is a factor. */
const RESET_WINDOW_SEC = 86_400;
/** An automatic containment of a user is not repeated within this long. */
const CONTAIN_COOLDOWN_SEC = 3600;

export type RiskLevel = 'low' | 'medium' | 'high' | 'critical';
export const levelOf = (score: number): RiskLevel =>
  score >= 80 ? 'critical' : score >= 60 ? 'high' : score >= 30 ? 'medium' : 'low';

/** The browser (or client library) and operating system a user agent names: minor updates don't change it. */
export function uaFamily(ua: string | null | undefined): string | null {
  const s = String(ua ?? '').slice(0, 300);
  if (!s) return null;
  const browsers: [RegExp, string][] = [
    [/Edg(e|A|iOS)?\//, 'Edge'],
    [/OPR\/|Opera/, 'Opera'],
    [/SamsungBrowser\//, 'Samsung Internet'],
    [/Firefox\/|FxiOS\//, 'Firefox'],
    [/Chrome\/|CriOS\/|Chromium\//, 'Chrome'],
    [/Safari\//, 'Safari'],
    [/^curl\//i, 'curl'],
    [/okhttp/i, 'okhttp'],
    [/supabase|postgrest|gotrue/i, 'Supabase client'],
    [/node|undici|axios|deno|bun/i, 'Server runtime'],
    [/CFNetwork|Darwin/, 'Apple app'],
    [/Dart|Flutter/i, 'Flutter'],
  ];
  const oses: [RegExp, string][] = [
    [/Windows/, 'Windows'],
    [/Android/, 'Android'],
    [/iPhone|iPad|iOS|CFNetwork/, 'iOS'],
    [/Mac OS X|Macintosh/, 'macOS'],
    [/CrOS/, 'ChromeOS'],
    [/Linux|X11/, 'Linux'],
  ];
  const browser = browsers.find(([re]) => re.test(s))?.[1] ?? s.split(/[/\s]/)[0].slice(0, 40);
  const os = oses.find(([re]) => re.test(s))?.[1];
  return os ? `${browser} on ${os}` : browser;
}

interface Plan {
  userId: string;
  score: number;
  outcome: 'applied' | 'monitored' | 'refused_protected' | 'rate_capped';
  responses: string[];
  trigger: string;
  reason?: string;
}

export class RiskEngine {
  private pending = new Set<Promise<unknown>>();
  private timer?: NodeJS.Timeout;

  constructor(private ctx: Ctx) {}

  private get cfg() {
    return this.ctx.cfg.auth.risk;
  }
  get on() {
    return this.cfg.mode !== 'off';
  }
  private get enforce() {
    return this.cfg.mode === 'enforce';
  }

  /** Work started in the background (containment after a refresh, Sentinel events) has finished. */
  async settled() {
    while (this.pending.size) await Promise.allSettled([...this.pending]);
  }

  private track(p: Promise<unknown>) {
    const q = p.catch((e: Error) => this.ctx.log.warn(`risk: ${e.message}`)).finally(() => this.pending.delete(q));
    this.pending.add(q);
  }

  start() {
    this.timer = setInterval(() => void this.prune().catch(() => {}), 3600_000);
    this.timer.unref();
  }
  stop() {
    if (this.timer) clearInterval(this.timer);
  }

  /** Forget factors that no longer count, and old session state. */
  async prune() {
    const db = this.ctx.db;
    await db.query(`DELETE FROM auth.risk_factors WHERE at < now() - make_interval(days => $1)`, [FACTOR_DAYS]);
    await db.query(
      `DELETE FROM auth.session_risk s WHERE last_seen_at < now() - make_interval(secs => $1)
          AND NOT EXISTS (SELECT 1 FROM auth.refresh_tokens t WHERE t.family = s.session_id AND NOT t.revoked)`,
      [this.ctx.cfg.refreshTokenTtlSec],
    );
    await db.query(`DELETE FROM auth.risk_actions WHERE at < now() - interval '180 days'`);
  }

  // ------------------------------------------------------------------ scores

  private scoreSql(session: boolean) {
    return `SELECT least(100, round(coalesce(sum(weight * power(0.5, extract(epoch FROM now() - at) / $2)), 0)))::int AS score
              FROM auth.risk_factors
             WHERE user_id = $1 AND at > now() - make_interval(days => ${FACTOR_DAYS})
               ${session ? 'AND (session_id IS NULL OR session_id = $3)' : ''}`;
  }

  /** The user's score now: all their factors, decayed. */
  async userScore(userId: string, db: DbLike = this.ctx.db): Promise<number> {
    return (await db.query(this.scoreSql(false), [userId, this.cfg.halfLifeSec])).rows[0].score as number;
  }

  /** A session's risk now: its own factors and the user's factors tied to no session. */
  async sessionScore(userId: string, sessionId: string | null | undefined, db: DbLike = this.ctx.db) {
    if (!sessionId) return this.userScore(userId, db);
    return (await db.query(this.scoreSql(true), [userId, this.cfg.halfLifeSec, sessionId])).rows[0].score as number;
  }

  /** Record a factor (when scoring is on). Returns false when it was not recorded. */
  async record(
    userId: string,
    factor: RiskFactor,
    o: { sessionId?: string | null; detail?: Record<string, unknown>; weight?: number } = {},
  ) {
    if (!this.on) return false;
    const weight = Math.max(0, Math.min(100, o.weight ?? this.cfg.weights[factor]));
    await this.ctx.db.query(
      `INSERT INTO auth.risk_factors (user_id, session_id, factor, weight, detail) VALUES ($1, $2, $3, $4, $5)`,
      [userId, o.sessionId ?? null, factor, weight, JSON.stringify(o.detail ?? {})],
    );
    return true;
  }

  /** Record a factor outside a session (a failed sign-in, MFA removed...) and judge containment. */
  async event(userId: string, factor: RiskFactor, detail: Record<string, unknown> = {}, sessionId?: string) {
    if (!(await this.record(userId, factor, { detail, sessionId }))) return;
    const plan = await this.plan(userId, factor);
    if (plan) await this.apply(plan);
  }

  /** A Sentinel event about a user (one the engine doesn't already score itself). */
  sentinelEvent(e: { kind: string; severity: number; detail?: Record<string, unknown> }) {
    if (!this.on) return;
    const userId = e.detail?.user_id;
    if (typeof userId !== 'string' || !/^[0-9a-f-]{36}$/i.test(userId)) return;
    if (['risky_sign_in', 'token_reuse'].includes(e.kind)) return;
    const weight = Math.min(100, this.cfg.weights.sentinel_event * Math.max(1, e.severity));
    this.track(
      (async () => {
        const exists = await this.ctx.db.query(`SELECT 1 FROM auth.users WHERE id = $1`, [userId]);
        if (!exists.rowCount) return;
        await this.record(userId, 'sentinel_event', { weight, detail: { kind: e.kind, severity: e.severity } });
        const plan = await this.plan(userId, `sentinel:${e.kind}`);
        if (plan) await this.apply(plan);
      })(),
    );
  }

  // ------------------------------------------------------------------ account state (locks, resets)

  /** Refuse a sign-in or refresh while the account is locked or must reset its password. */
  async checkState(db: DbLike, user: UserRow, method: string | undefined, refresh: boolean) {
    const r = (
      await db.query(`SELECT locked_at, locked_until, password_reset_required FROM auth.user_risk WHERE user_id = $1`, [
        user.id,
      ])
    ).rows[0] as { locked_at: Date | null; locked_until: Date | null; password_reset_required: boolean } | undefined;
    if (!r) return;
    if (r.locked_at && (!r.locked_until || r.locked_until > new Date()))
      throw new ApiError(
        403,
        'This account is locked for a security review. An administrator can release it.',
        'user_locked',
      );
    // A forced reset: only the recovery flow signs in (and its session refreshes) until the password changes.
    if (r.password_reset_required && !refresh && method !== 'recovery')
      throw new ApiError(
        403,
        'This account must reset its password before signing in: use the password recovery flow',
        'password_reset_required',
      );
  }

  /** The password was changed: a forced reset is done. */
  async passwordChanged(userId: string) {
    await this.ctx.db.query(
      `UPDATE auth.user_risk SET password_reset_required = false, updated_at = now()
        WHERE user_id = $1 AND password_reset_required`,
      [userId],
    );
  }

  // ------------------------------------------------------------------ sessions

  private async hasFactor(db: DbLike, userId: string) {
    const r = await db.query(
      `SELECT (SELECT count(*) FROM auth.mfa_factors WHERE user_id = $1 AND status = 'verified')
            + (SELECT count(*) FROM auth.passkeys WHERE user_id = $1) AS n`,
      [userId],
    );
    return Number(r.rows[0].n) > 0;
  }

  /**
   * A new sign-in: record what was new about it, the session's starting state, and decide whether
   * it must step up. Throws when it is refused (a user without a factor, by AUTH_RISK_NO_FACTOR_ACTION,
   * or containment).
   */
  async onSignIn(
    client: DbLike,
    user: UserRow,
    o: { family: string; device?: SignInDevice; method: string; req: FastifyRequest; aal: Aal },
  ): Promise<{ stepUp: boolean }> {
    if (!this.on || user.is_anonymous) return { stepUp: false };
    const { family, device, method, req } = o;
    const network = networkOf(req.ip);
    const ua = uaFamily(String(req.headers['user-agent'] ?? ''));
    let recorded = false;
    if (method === 'recovery')
      recorded = (await this.record(user.id, 'password_reset', { sessionId: family })) || recorded;
    if (device?.novel?.device) {
      recorded =
        (await this.record(user.id, 'new_device', { sessionId: family, detail: { ua_family: ua } })) || recorded;
      const reset =
        method === 'recovery' ||
        (
          await this.ctx.db.query(
            `SELECT 1 FROM auth.risk_factors WHERE user_id = $1 AND factor = 'password_reset'
                AND at > now() - make_interval(secs => $2) LIMIT 1`,
            [user.id, RESET_WINDOW_SEC],
          )
        ).rowCount;
      if (reset) await this.record(user.id, 'reset_new_device', { sessionId: family });
    }
    if (device?.novel?.network)
      recorded = (await this.record(user.id, 'new_network', { sessionId: family, detail: { network } })) || recorded;

    const score = await this.sessionScore(user.id, family);
    await client.query(
      `INSERT INTO auth.session_risk (session_id, user_id, score, network, ua_family, device_id)
       VALUES ($1, $2, $3, $4, $5, $6) ON CONFLICT (session_id) DO NOTHING`,
      [family, user.id, score, network, ua, device?.deviceId ?? null],
    );

    // Containment first: a contained user doesn't get a session.
    if (recorded) {
      const plan = await this.plan(user.id, 'sign_in');
      if (plan?.outcome === 'applied') {
        // The sign-in may run in a transaction that holds the user's rows: contain once it has ended.
        this.track(this.apply(plan));
        this.refuse(plan.responses);
      } else if (plan) await this.apply(plan);
    }
    return this.stepUpFor(client, user, { score, sessionId: family, aal: o.aal, method, refresh: false });
  }

  /**
   * A refresh: compare the request with the session's network, user agent family and device, record
   * what changed, then end the session or make it step up when its risk is high enough.
   */
  async onRefresh(
    client: DbLike,
    user: UserRow,
    o: { family: string; deviceId: string | null; req: FastifyRequest; aal: Aal },
  ): Promise<{ stepUp: boolean }> {
    if (!this.on) return { stepUp: false };
    const { family, req } = o;
    const network = networkOf(req.ip);
    const ua = uaFamily(String(req.headers['user-agent'] ?? ''));
    const prev = (
      await client.query(`SELECT network, ua_family, last_seen_at FROM auth.session_risk WHERE session_id = $1`, [
        family,
      ])
    ).rows[0] as { network: string | null; ua_family: string | null; last_seen_at: Date } | undefined;
    let recorded = false;
    if (prev) {
      if (prev.network && network && network !== prev.network) {
        const fast =
          this.cfg.velocityWindowSec > 0 &&
          Date.now() - prev.last_seen_at.getTime() < this.cfg.velocityWindowSec * 1000;
        await this.record(user.id, fast ? 'network_velocity' : 'session_network_change', {
          sessionId: family,
          detail: { from: prev.network, to: network },
        });
        recorded = true;
      }
      if (prev.ua_family && ua && ua !== prev.ua_family) {
        await this.record(user.id, 'session_ua_change', {
          sessionId: family,
          detail: { from: prev.ua_family, to: ua },
        });
        recorded = true;
      }
    }
    const devices = this.ctx.auth.sessions.devices;
    if (o.deviceId && devices && (await devices.matches(client, o.deviceId, req)) === false) {
      await this.record(user.id, 'session_device_change', { sessionId: family });
      recorded = true;
    }
    const score = await this.sessionScore(user.id, family);
    await client.query(
      `INSERT INTO auth.session_risk (session_id, user_id, score, network, ua_family, device_id)
       VALUES ($1, $2, $3, $4, $5, $6)
       ON CONFLICT (session_id) DO UPDATE SET score = EXCLUDED.score, network = coalesce(EXCLUDED.network, auth.session_risk.network),
         ua_family = coalesce(EXCLUDED.ua_family, auth.session_risk.ua_family), last_seen_at = now()`,
      [family, user.id, score, network, ua, o.deviceId],
    );

    if (recorded) {
      const plan = await this.plan(user.id, 'refresh');
      if (plan?.outcome === 'applied') {
        // The refresh holds this session's token row: contain once its transaction has ended.
        this.track(this.apply(plan));
        this.refuse(plan.responses);
      } else if (plan) await this.apply(plan);
    }
    if (this.cfg.revokeThreshold > 0 && score >= this.cfg.revokeThreshold) {
      if (this.enforce) {
        await this.note(user.id, 'revoke_session', 'applied', true, score, { session_id: family });
        this.track(this.endSessions(user.id, [family]));
        throw new ApiError(401, 'Session ended because its risk is too high; sign in again', 'session_risk_revoked');
      }
      await this.note(user.id, 'revoke_session', 'monitored', true, score, { session_id: family }, family);
    }
    return this.stepUpFor(client, user, { score, sessionId: family, aal: o.aal, refresh: true });
  }

  /** Refuse the current sign-in or refresh after containment. */
  private refuse(responses: string[]): never {
    if (responses.includes('lock'))
      throw new ApiError(
        403,
        'This account is locked for a security review. An administrator can release it.',
        'user_locked',
      );
    if (responses.includes('password_reset'))
      throw new ApiError(
        403,
        'This account must reset its password before signing in: use the password recovery flow',
        'password_reset_required',
      );
    throw new ApiError(
      401,
      'Session ended because the account’s risk is too high; sign in again',
      'session_risk_revoked',
    );
  }

  private async stepUpFor(
    client: DbLike,
    user: UserRow,
    o: { score: number; sessionId: string; aal: Aal; method?: string; refresh: boolean },
  ): Promise<{ stepUp: boolean }> {
    const t = this.cfg.mfaThreshold;
    if (t <= 0 || o.score < t || o.aal === 'aal2') return { stepUp: false };
    const detail = { session_id: o.sessionId, ...(o.method && { method: o.method }) };
    const dedupe = o.refresh ? o.sessionId : undefined;
    if (!this.enforce) {
      await this.note(user.id, 'step_up', 'monitored', true, o.score, detail, dedupe);
      return { stepUp: false };
    }
    if (await this.hasFactor(client, user.id)) {
      await this.note(user.id, 'step_up', 'required', true, o.score, detail, dedupe);
      return { stepUp: true };
    }
    const nf = this.cfg.noFactorAction;
    // Signed in with a code just sent to the user's email or phone: that is the proof email_otp asks for.
    const byCode = !!o.method && ['otp', 'recovery', 'email/signup', 'phone_change'].includes(o.method);
    if (nf === 'allow' || (nf === 'email_otp' && byCode)) {
      await this.note(
        user.id,
        'step_up',
        nf === 'allow' ? 'allowed_no_factor' : 'email_code',
        true,
        o.score,
        detail,
        dedupe,
      );
      return { stepUp: false };
    }
    await this.note(user.id, 'step_up', 'refused_no_factor', true, o.score, detail, dedupe);
    if (o.refresh) {
      this.track(this.endSessions(user.id, [o.sessionId]));
      throw new ApiError(401, 'Session ended because its risk is too high; sign in again', 'session_risk_revoked');
    }
    if (nf === 'email_otp')
      throw new ApiError(
        403,
        'This sign-in looks risky: sign in with a code sent to your email or phone instead',
        'risk_email_otp_required',
      );
    throw new ApiError(403, 'This sign-in looks risky and the account has no MFA factor to confirm it', 'risk_blocked');
  }

  // ------------------------------------------------------------------ sensitive actions (adaptive MFA)

  /**
   * A sensitive action: with enough session risk it needs aal2 (or, for a user without a factor,
   * what AUTH_RISK_NO_FACTOR_ACTION says). Returns whether a reauthentication code was consumed.
   */
  async sensitive(
    req: FastifyRequest,
    claims: Claims,
    action: string,
    o: { nonce?: unknown } = {},
  ): Promise<{ reauthenticated: boolean }> {
    const done = { reauthenticated: false };
    if (!this.on || !this.cfg.sensitiveActions.includes(action)) return done;
    const userId = String(claims.sub ?? '');
    if (!userId || claims.role !== 'authenticated' || claims.aal === 'aal2') return done;
    // Setting a new password from a recovery session (a code just sent to the user) is the way out of a
    // risky state, a forced reset included: it is not held back.
    const amr = Array.isArray(claims.amr) ? (claims.amr as { method?: string; timestamp?: number }[]) : [];
    if (
      action === 'password_change' &&
      amr.some((a) => a.method === 'recovery' && Date.now() / 1000 - Number(a.timestamp) < 3600)
    )
      return done;
    const sessionId = typeof claims.session_id === 'string' ? claims.session_id : null;
    const score = await this.sessionScore(userId, sessionId);
    const t = this.cfg.sensitiveThreshold;
    if (t > 0 && score < t) return done;
    const detail = { sensitive_action: action, ...(sessionId && { session_id: sessionId }) };
    if (!this.enforce) {
      await this.note(userId, 'sensitive_action', 'monitored', true, score, detail, `${sessionId}:${action}`);
      return done;
    }
    if (await this.hasFactor(this.ctx.db, userId)) {
      await this.note(userId, 'sensitive_action', 'required', true, score, detail);
      throw new ApiError(
        403,
        'This action needs an MFA-verified session (aal2) because the session looks risky',
        'insufficient_aal',
      );
    }
    const nf = this.cfg.noFactorAction;
    if (nf === 'allow') {
      await this.note(userId, 'sensitive_action', 'allowed_no_factor', true, score, detail);
      return done;
    }
    if (nf === 'email_otp') {
      const nonce = o.nonce ?? req.headers['x-reauthentication-nonce'];
      if (nonce === undefined || nonce === '')
        throw new ApiError(
          400,
          'This action needs reauthentication: request a code (POST /reauthenticate), then send it as nonce',
          'reauthentication_needed',
        );
      const u = (await this.ctx.db.query(`SELECT email, phone FROM auth.users WHERE id = $1`, [userId])).rows[0];
      const target: Target | null = u?.email ? { email: u.email } : u?.phone ? { phone: u.phone } : null;
      try {
        if (!target) throw new Error('no address');
        const tok = await this.ctx.auth.tokens.consumeCode(this.ctx.db, target, String(nonce), ['reauthentication']);
        if (tok.user_id !== userId) throw new Error('not this user');
      } catch {
        throw new ApiError(400, 'Reauthentication code is invalid or has expired', 'reauthentication_not_valid');
      }
      await this.note(userId, 'sensitive_action', 'reauthenticated', true, score, detail);
      return { reauthenticated: true };
    }
    await this.note(userId, 'sensitive_action', 'refused_no_factor', true, score, detail);
    throw new ApiError(
      403,
      'This action is refused because the session looks risky and the account has no MFA factor',
      'risk_blocked',
    );
  }

  // ------------------------------------------------------------------ containment

  /** Accounts containment never applies to: Studio owners and admins, service_role users, OPALAVA_PROTECTED_USERS. */
  async protectedReason(userId: string): Promise<string | null> {
    if (this.ctx.cfg.opalava.protectedUsers.includes(userId)) return 'listed in OPALAVA_PROTECTED_USERS';
    const u = (await this.ctx.db.query(`SELECT email, role FROM auth.users WHERE id = $1`, [userId])).rows[0];
    if (!u) return null;
    if (u.role === 'service_role') return 'a service_role user';
    if (u.email) {
      const m = await this.ctx.db.query(
        `SELECT 1 FROM bauta.admin_members WHERE email = lower($1) AND role IN ('owner', 'admin') AND status = 'active'`,
        [u.email],
      );
      if (m.rowCount) return 'a Studio owner or admin';
    }
    return null;
  }

  /** What automatic containment would do for this user now, if anything. */
  private async plan(userId: string, trigger: string): Promise<Plan | null> {
    const responses = this.cfg.containment.filter((r) => (RISK_CONTAINMENT as readonly string[]).includes(r));
    if (!this.on || !responses.length) return null;
    const score = await this.userScore(userId);
    if (score < this.cfg.containmentThreshold) return null;
    const recent = await this.ctx.db.query(
      `SELECT 1 FROM auth.risk_actions WHERE user_id = $1 AND action = 'contain' AND automatic
          AND at > now() - make_interval(secs => $2) LIMIT 1`,
      [userId, CONTAIN_COOLDOWN_SEC],
    );
    if (recent.rowCount) return null;
    const base = { userId, score, responses, trigger };
    const why = await this.protectedReason(userId);
    if (why) return { ...base, outcome: 'refused_protected', reason: why };
    if (!this.enforce) return { ...base, outcome: 'monitored' };
    const n = (
      await this.ctx.db.query(
        `SELECT count(*)::int AS n FROM auth.risk_actions
          WHERE action = 'contain' AND automatic AND outcome = 'applied' AND at > now() - interval '1 hour'`,
      )
    ).rows[0].n as number;
    if (n >= this.cfg.containmentMaxPerHour) return { ...base, outcome: 'rate_capped' };
    return { ...base, outcome: 'applied' };
  }

  private async apply(p: Plan) {
    await this.note(p.userId, 'contain', p.outcome, true, p.score, {
      responses: p.responses,
      trigger: p.trigger,
      ...(p.reason && { reason: p.reason }),
    });
    if (p.outcome !== 'applied') return;
    await this.perform(p.userId, p.responses, `automatic containment (risk ${p.score})`, this.cfg.lockSec);
    await this.auditLog('risk-engine', 'user.risk.contain', p.userId, {
      responses: p.responses,
      score: p.score,
      trigger: p.trigger,
    });
  }

  /** Revoke sessions, lock, force a password reset. */
  private async perform(userId: string, responses: string[], reason: string, lockSec: number) {
    if (responses.includes('lock'))
      await this.ctx.db.query(
        `INSERT INTO auth.user_risk (user_id, locked_at, locked_until, lock_reason) VALUES ($1, now(),
                CASE WHEN $2::int > 0 THEN now() + make_interval(secs => $2) END, $3)
         ON CONFLICT (user_id) DO UPDATE SET locked_at = now(), locked_until = EXCLUDED.locked_until,
                lock_reason = EXCLUDED.lock_reason, updated_at = now()`,
        [userId, lockSec, reason.slice(0, 300)],
      );
    if (responses.includes('password_reset'))
      await this.ctx.db.query(
        `INSERT INTO auth.user_risk (user_id, password_reset_required) VALUES ($1, true)
         ON CONFLICT (user_id) DO UPDATE SET password_reset_required = true, updated_at = now()`,
        [userId],
      );
    // Every response ends the user's sessions: a lock or a reset that left them working would contain nothing.
    await this.endSessions(userId);
    await writeAuthAudit(this.ctx.db, this.ctx.cfg, undefined, {
      action: 'risk_contained',
      logType: 'account',
      actorId: userId,
      traits: { responses, reason },
    }).catch(() => {});
  }

  /** End sessions everywhere: their refresh tokens and (by session id, on every server) their access tokens. */
  async endSessions(userId: string, families?: string[]) {
    const ended = await this.ctx.db.query(
      `UPDATE auth.refresh_tokens SET revoked = true
        WHERE user_id = $1 AND NOT revoked ${families ? 'AND family = ANY($2::uuid[])' : ''}
        RETURNING family::text AS f`,
      families ? [userId, families] : [userId],
    );
    const ids = [...new Set([...ended.rows.map((r) => String(r.f)), ...(families ?? [])])];
    for (const id of ids) {
      await this.ctx.db.query(
        `INSERT INTO auth.session_revocations (session_id, user_id) VALUES ($1, $2) ON CONFLICT DO NOTHING`,
        [id, userId],
      );
      this.ctx.jwt.revoked?.add(id);
      await this.ctx.db.query(`SELECT pg_notify('bauta_coordination', $1)`, [
        JSON.stringify({ type: 'session_revoked', id, from: 'database' }),
      ]);
    }
    await this.ctx.jwt.revoked?.sync().catch(() => {});
    return ids.length;
  }

  /** Record what was decided (visible in Studio). With a dedupe key, the same note isn't repeated within an hour. */
  private async note(
    userId: string,
    action: string,
    outcome: string,
    automatic: boolean,
    score: number | null,
    detail: Record<string, unknown>,
    dedupe?: string,
    actor?: string,
  ) {
    if (dedupe) {
      const seen = await this.ctx.db.query(
        `SELECT 1 FROM auth.risk_actions WHERE user_id = $1 AND action = $2 AND outcome = $3
            AND detail->>'dedupe' = $4 AND at > now() - interval '1 hour' LIMIT 1`,
        [userId, action, outcome, dedupe],
      );
      if (seen.rowCount) return;
    }
    await this.ctx.db.query(
      `INSERT INTO auth.risk_actions (user_id, action, outcome, automatic, actor, score, detail)
       VALUES ($1, $2, $3, $4, $5, $6, $7)`,
      [
        userId,
        action,
        outcome,
        automatic,
        actor ?? null,
        score,
        JSON.stringify({ ...detail, ...(dedupe && { dedupe }) }),
      ],
    );
    if (automatic && outcome !== 'monitored')
      this.ctx.telemetry?.log({
        service: 'auth',
        level: 'warn',
        event: `auth.risk.${action}`,
        user_id: userId,
        message: `Risk ${action}: ${outcome}${score !== null ? ` (score ${score})` : ''}`,
        data: { outcome, score, ...detail },
      });
  }

  private async auditLog(actor: string, action: string, target: string, detail: Record<string, unknown>) {
    await this.ctx.db.query(`INSERT INTO bauta.audit_log (actor, action, target, detail) VALUES ($1, $2, $3, $4)`, [
      actor,
      action,
      target,
      detail,
    ]);
    void this.ctx.projectWebhooks?.emit(action, { actor, target, ...detail }).catch(() => {});
  }

  // ------------------------------------------------------------------ administration

  /** The riskiest users now, with their state. */
  async riskyUsers(limit = 100) {
    const { rows } = await this.ctx.db.query(
      `WITH s AS (
         SELECT user_id,
                least(100, round(sum(weight * power(0.5, extract(epoch FROM now() - at) / $1))))::int AS score,
                max(at) AS last_factor_at,
                (array_agg(factor ORDER BY weight * power(0.5, extract(epoch FROM now() - at) / $1) DESC))[1:3] AS top
           FROM auth.risk_factors WHERE at > now() - make_interval(days => ${FACTOR_DAYS})
          GROUP BY user_id)
       SELECT u.id, u.email, u.phone, coalesce(s.score, 0) AS score, s.last_factor_at, coalesce(s.top, '{}') AS top_factors,
              r.locked_at, r.locked_until, r.lock_reason, coalesce(r.password_reset_required, false) AS password_reset_required
         FROM auth.users u
         LEFT JOIN s ON s.user_id = u.id
         LEFT JOIN auth.user_risk r ON r.user_id = u.id
        WHERE coalesce(s.score, 0) > 0 OR (r.locked_at IS NOT NULL AND (r.locked_until IS NULL OR r.locked_until > now()))
              OR r.password_reset_required
        ORDER BY score DESC, s.last_factor_at DESC NULLS LAST LIMIT $2`,
      [this.cfg.halfLifeSec, limit],
    );
    return rows.map((r) => ({ ...r, level: levelOf(r.score), locked: this.isLocked(r) }));
  }

  private isLocked(r: { locked_at: Date | null; locked_until: Date | null }) {
    return !!r.locked_at && (!r.locked_until || new Date(r.locked_until) > new Date());
  }

  /** One user's score, factors (with what each contributes now), sessions with their risk, and actions. */
  async userDetail(userId: string) {
    const db = this.ctx.db;
    const hl = this.cfg.halfLifeSec;
    const user = (await db.query(`SELECT id, email, phone FROM auth.users WHERE id = $1`, [userId])).rows[0];
    if (!user) throw new ApiError(404, 'User not found', 'user_not_found');
    const [score, factors, sessions, actions, state, why] = await Promise.all([
      this.userScore(userId),
      db.query(
        `SELECT id, factor, weight, session_id, detail, at,
                round((weight * power(0.5, extract(epoch FROM now() - at) / $2))::numeric, 1)::float AS contribution
           FROM auth.risk_factors WHERE user_id = $1 AND at > now() - make_interval(days => ${FACTOR_DAYS})
          ORDER BY at DESC LIMIT 200`,
        [userId, hl],
      ),
      db.query(
        `SELECT t.family AS session_id, min(t.created_at) AS created_at, max(t.created_at) AS refreshed_at,
                (array_agg(t.aal ORDER BY t.id DESC))[1] AS aal, bool_or(t.step_up AND NOT t.revoked) AS step_up,
                (array_agg(t.ip ORDER BY t.id DESC))[1] AS ip, sr.network, sr.ua_family, sr.device_id
           FROM auth.refresh_tokens t LEFT JOIN auth.session_risk sr ON sr.session_id = t.family
          WHERE t.user_id = $1 AND NOT t.revoked AND t.expires_at > now() AND t.oauth_client_id IS NULL
          GROUP BY t.family, sr.network, sr.ua_family, sr.device_id ORDER BY refreshed_at DESC LIMIT 50`,
        [userId],
      ),
      db.query(
        `SELECT id, action, outcome, automatic, actor, score, detail - 'dedupe' AS detail, at
           FROM auth.risk_actions WHERE user_id = $1 ORDER BY at DESC LIMIT 100`,
        [userId],
      ),
      db.query(
        `SELECT locked_at, locked_until, lock_reason, password_reset_required FROM auth.user_risk WHERE user_id = $1`,
        [userId],
      ),
      this.protectedReason(userId),
    ]);
    const withScores = await Promise.all(
      sessions.rows.map(async (s) => {
        const sc = await this.sessionScore(userId, s.session_id);
        return { ...s, score: sc, level: levelOf(sc) };
      }),
    );
    const st = state.rows[0] ?? {
      locked_at: null,
      locked_until: null,
      lock_reason: null,
      password_reset_required: false,
    };
    return {
      user,
      score,
      level: levelOf(score),
      mode: this.cfg.mode,
      protected: why,
      state: { ...st, locked: this.isLocked(st) },
      factors: factors.rows,
      sessions: withScores,
      actions: actions.rows,
    };
  }

  /** An administrator's action on a user. */
  async adminAction(userId: string, action: string, actor: string, o: { reason?: string; lockSec?: number } = {}) {
    const exists = await this.ctx.db.query(`SELECT 1 FROM auth.users WHERE id = $1`, [userId]);
    if (!exists.rowCount) throw new ApiError(404, 'User not found', 'user_not_found');
    const score = await this.userScore(userId);
    const reason = (o.reason ?? '').slice(0, 300) || `by ${actor}`;
    let detail: Record<string, unknown> = {};
    if (action === 'revoke_sessions') detail = { sessions: await this.endSessions(userId) };
    else if (action === 'lock' || action === 'password_reset')
      await this.perform(userId, [action], reason, o.lockSec ?? 0);
    else if (action === 'release') {
      await this.ctx.db.query(
        `UPDATE auth.user_risk SET locked_at = NULL, locked_until = NULL, lock_reason = NULL, updated_at = now()
          WHERE user_id = $1`,
        [userId],
      );
    } else if (action === 'clear_password_reset') await this.passwordChanged(userId);
    else if (action === 'reset_score') {
      const r = await this.ctx.db.query(`DELETE FROM auth.risk_factors WHERE user_id = $1`, [userId]);
      detail = { factors: r.rowCount };
    } else
      throw new ApiError(
        400,
        'action must be one of revoke_sessions, lock, release, password_reset, clear_password_reset, reset_score',
        'validation_failed',
      );
    await this.note(
      userId,
      action,
      'applied',
      false,
      score,
      { ...detail, ...(o.reason && { reason }) },
      undefined,
      actor,
    );
    return { action, score, ...detail };
  }

  /** The most recent decisions for the whole project. */
  async recentActions(limit = 50) {
    return (
      await this.ctx.db.query(
        `SELECT a.id, a.user_id, u.email, a.action, a.outcome, a.automatic, a.actor, a.score, a.detail - 'dedupe' AS detail, a.at
           FROM auth.risk_actions a LEFT JOIN auth.users u ON u.id = a.user_id ORDER BY a.at DESC LIMIT $1`,
        [limit],
      )
    ).rows;
  }
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Studio's User risk page: the riskiest users, one user's factors, sessions and actions, and manual actions. */
export function riskRoutes(app: FastifyInstance, ctx: Ctx) {
  const engine = () => {
    const r = ctx.auth.risk;
    if (!r) throw new ApiError(503, 'The risk engine is not running', 'unavailable');
    return r;
  };

  app.get('/admin/v1/auth/risk', async (req) => {
    await requireService(ctx, req);
    const r = engine();
    const c = ctx.cfg.auth.risk;
    return {
      settings: {
        mode: c.mode,
        half_life: c.halfLifeSec,
        weights: c.weights,
        mfa_threshold: c.mfaThreshold,
        sensitive_threshold: c.sensitiveThreshold,
        sensitive_actions: c.sensitiveActions,
        no_factor_action: c.noFactorAction,
        revoke_threshold: c.revokeThreshold,
        containment: c.containment,
        containment_threshold: c.containmentThreshold,
        containment_max_per_hour: c.containmentMaxPerHour,
        lock_duration: c.lockSec,
      },
      users: await r.riskyUsers(),
      actions: await r.recentActions(),
    };
  });

  app.get('/admin/v1/auth/risk/users/:id', async (req) => {
    await requireService(ctx, req);
    const { id } = req.params as { id: string };
    if (!UUID.test(id)) throw new ApiError(404, 'User not found', 'user_not_found');
    return engine().userDetail(id);
  });

  app.post('/admin/v1/auth/risk/users/:id/actions', async (req) => {
    const admin = await requireService(ctx, req);
    const { id } = req.params as { id: string };
    if (!UUID.test(id)) throw new ApiError(404, 'User not found', 'user_not_found');
    const b = (req.body ?? {}) as { action?: unknown; reason?: unknown; lock_seconds?: unknown };
    if (b.reason !== undefined && (typeof b.reason !== 'string' || b.reason.length > 300))
      throw new ApiError(400, 'reason must be text (at most 300 characters)', 'validation_failed');
    if (
      b.lock_seconds !== undefined &&
      (!Number.isInteger(b.lock_seconds) || (b.lock_seconds as number) < 0 || (b.lock_seconds as number) > 365 * 86_400)
    )
      throw new ApiError(
        400,
        'lock_seconds must be a whole number of seconds (0: until released)',
        'validation_failed',
      );
    const actor = String(admin.actor ?? admin.sub ?? admin.role);
    const out = await engine().adminAction(id, String(b.action ?? ''), actor, {
      reason: b.reason as string | undefined,
      lockSec: b.lock_seconds as number | undefined,
    });
    await audit(ctx, req, admin, `user.risk.${out.action}`, id, { ...out });
    return out;
  });
}
