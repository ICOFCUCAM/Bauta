import { createHmac, randomUUID } from 'node:crypto';
import type { FastifyRequest } from 'fastify';
import type { AuthConfig } from '../config.js';
import type { Database } from '../db/index.js';
import { ApiError } from '../rest/query.js';
import type { Mail } from './mailer.js';

/**
 * Auth hooks, CAPTCHA and email templates (design 11).
 *
 * A hook is a SQL function `(event jsonb) returns jsonb` or an HTTPS endpoint. HTTP hooks receive a
 * JSON POST signed like Standard Webhooks (`webhook-id`, `webhook-timestamp`, `webhook-signature:
 * v1,<base64 HMAC-SHA256 of "id.timestamp.body">` with AUTH_HOOK_SECRET). A hook rejects by returning
 * `{"error": {"message": "...", "http_code": 403}}`, as in Supabase; anything else allows.
 */

const HOOK_TIMEOUT_MS = 5000;

export const EMAIL_KINDS = [
  'signup',
  'recovery',
  'magiclink',
  'invite',
  'email_change',
  'reauthentication',
  'password_changed_notification',
  'email_changed_notification',
  'phone_changed_notification',
  'identity_linked_notification',
  'identity_unlinked_notification',
  'mfa_factor_enrolled_notification',
  'mfa_factor_unenrolled_notification',
  'mfa_recovery_code_used_notification',
  'new_sign_in_notification',
] as const;
export type EmailKind = (typeof EMAIL_KINDS)[number];

export interface EmailVars {
  ConfirmationURL: string;
  Token: string;
  TokenHash: string;
  SiteURL: string;
  Email: string;
  RedirectTo: string;
  ExpiresInMinutes: number;
  /** Security notices: the previous address, the new phone, the provider or the factor type. */
  OldEmail?: string;
  Phone?: string;
  Provider?: string;
  FactorType?: string;
  /** A new sign-in: the IP address, the device (from its user agent) and the signals that flagged it. */
  IP?: string;
  Device?: string;
  Reasons?: string;
}

export class AuthHooks {
  constructor(
    private db: Database,
    private cfg: AuthConfig,
    /**
     * For HTTPS hooks: the server passes the guarded fetch, which refuses private and internal
     * addresses (also after DNS answers change) unless WEBHOOK_ALLOW_PRIVATE_NETWORKS is set.
     */
    private fetcher: typeof fetch = fetch,
  ) {}

  get configured() {
    const h = this.cfg.hooks;
    return {
      custom_access_token: !!this.cfg.accessTokenHook,
      before_user_created: !!h.beforeUserCreated,
      before_user_login: !!h.beforeUserLogin,
      send_email: !!h.sendEmail,
      send_sms: !!h.sendSms,
      password_verification_attempt: !!h.passwordVerification,
      mfa_verification_attempt: !!h.mfaVerification,
      captcha: this.cfg.captcha?.provider ?? null,
    };
  }

  /** Runs before an account is created (sign-up, one-time-code sign-up, OAuth). Rejects with the hook's error. */
  async beforeUserCreated(
    user: { email?: string | null; phone?: string | null; user_metadata?: unknown },
    method: string,
  ) {
    // Sign-ups switched off: only admins (who don't come through here) and anonymous sign-ins
    // (governed by their own setting) can still create accounts.
    if (!this.cfg.signupEnabled && method !== 'anonymous')
      throw new ApiError(422, 'Signups not allowed for this instance', 'signup_disabled');
    const target = this.cfg.hooks.beforeUserCreated;
    if (!target) return;
    await this.call(target, 'before-user-created', {
      user: { email: user.email ?? null, phone: user.phone ?? null, user_metadata: user.user_metadata ?? {} },
      method,
    });
  }

  /** Runs after credentials are verified and before a session starts. */
  async beforeUserLogin(user: Record<string, unknown>, method: string, ip: string | undefined) {
    const target = this.cfg.hooks.beforeUserLogin;
    if (!target) return;
    await this.call(target, 'before-user-login', { user, method, ip: ip ?? null });
  }

  /** Hands an auth email to the send-email hook instead of SMTP. Returns false when no hook is set. */
  async sendEmail(user: { id: string; email: string }, kind: EmailKind, vars: EmailVars): Promise<boolean> {
    const target = this.cfg.hooks.sendEmail;
    if (!target) return false;
    await this.call(target, 'send-email', {
      user: { id: user.id, email: user.email },
      email_data: {
        token: vars.Token,
        token_hash: vars.TokenHash,
        redirect_to: vars.RedirectTo,
        email_action_type: kind,
        site_url: vars.SiteURL,
        confirmation_url: vars.ConfirmationURL,
      },
    });
    return true;
  }

  /** Sends a one-time code through the send-SMS hook instead of the SMS provider. */
  async sendSms(user: { id: string; phone: string }, otp: string, body: string) {
    const target = this.cfg.hooks.sendSms;
    if (!target) return false;
    await this.call(target, 'send-sms', { user: { id: user.id, phone: user.phone }, sms: { otp, message: body } });
    return true;
  }

  /**
   * Told of every password check (right or wrong). It may refuse the sign-in even with the right
   * password (`{"decision": "reject", "message": "...", "should_logout_user": true}`), e.g. after
   * too many failures of its own counting.
   */
  async passwordVerificationAttempt(userId: string, valid: boolean) {
    const target = this.cfg.hooks.passwordVerification;
    if (!target) return { reject: false, logout: false, message: '' };
    return decision(await this.call(target, 'password-verification-attempt', { user_id: userId, valid }));
  }

  /** Told of every MFA code check; may refuse it (`{"decision": "reject", "message": "..."}`). */
  async mfaVerificationAttempt(userId: string, factorId: string, factorType: string, valid: boolean) {
    const target = this.cfg.hooks.mfaVerification;
    if (!target) return { reject: false, logout: false, message: '' };
    return decision(
      await this.call(target, 'mfa-verification-attempt', {
        user_id: userId,
        factor_id: factorId,
        factor_type: factorType,
        valid,
      }),
    );
  }

  /**
   * Custom access token: receives {user_id, claims, authentication_method} and returns {claims}.
   * A SQL function or an https:// endpoint (signed like every other hook).
   */
  async customAccessToken(event: Record<string, unknown>): Promise<unknown> {
    const target = this.cfg.accessTokenHook;
    if (!target) return null;
    return this.call(target, 'custom-access-token', event);
  }

  private async call(target: string, name: string, event: Record<string, unknown>): Promise<unknown> {
    let out: unknown;
    if (/^https?:\/\//.test(target)) out = await this.callHttp(target, name, event);
    else {
      const [schema, fn] = target.split('.');
      try {
        out = (await this.db.query(`SELECT "${schema}"."${fn}"($1::jsonb) AS out`, [JSON.stringify(event)])).rows[0]
          ?.out;
      } catch (e) {
        throw new ApiError(500, `The ${name} hook failed: ${(e as Error).message}`, 'hook_failed');
      }
    }
    const err = (out as { error?: { message?: unknown; http_code?: unknown } } | null)?.error;
    if (err) {
      const code = Number(err.http_code);
      throw new ApiError(
        code >= 400 && code < 500 ? code : 403,
        typeof err.message === 'string' ? err.message : 'Rejected by an auth hook',
        'hook_rejected',
      );
    }
    return out;
  }

  private async callHttp(url: string, name: string, event: Record<string, unknown>) {
    const body = JSON.stringify(event);
    const id = `msg_${randomUUID()}`;
    const ts = String(Math.floor(Date.now() / 1000));
    const sig = createHmac('sha256', this.cfg.hooks.secret ?? '')
      .update(`${id}.${ts}.${body}`)
      .digest('base64');
    let res: Response;
    try {
      res = await this.fetcher(url, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'webhook-id': id,
          'webhook-timestamp': ts,
          'webhook-signature': `v1,${sig}`,
          'user-agent': 'Bauta-Auth-Hook',
        },
        body,
        redirect: 'error',
        signal: AbortSignal.timeout(HOOK_TIMEOUT_MS),
      });
    } catch (e) {
      throw new ApiError(500, `The ${name} hook could not be reached: ${(e as Error).message}`, 'hook_failed');
    }
    const text = await res.text();
    let out: unknown = {};
    if (text) {
      try {
        out = JSON.parse(text);
      } catch {
        if (res.ok) throw new ApiError(500, `The ${name} hook returned something other than JSON`, 'hook_failed');
      }
    }
    if (!res.ok && !(out as { error?: unknown }).error)
      throw new ApiError(500, `The ${name} hook answered HTTP ${res.status}`, 'hook_failed');
    return out;
  }

  // ------------------------------------------------------------------ CAPTCHA

  /** Require a solved CAPTCHA (hCaptcha or Turnstile) when one is configured. Server-side callers are exempt. */
  async verifyCaptcha(req: FastifyRequest, body: Record<string, unknown>, role: string) {
    const c = this.cfg.captcha;
    if (!c || role === 'service_role') return;
    const meta = body.gotrue_meta_security as { captcha_token?: unknown } | undefined;
    const token = meta?.captcha_token ?? body.captcha_token;
    if (typeof token !== 'string' || !token || token.length > 4096)
      throw new ApiError(400, 'A CAPTCHA token is required', 'captcha_failed');
    let ok = false;
    try {
      const res = await fetch(c.verifyUrl, {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ secret: c.secret, response: token, ...(req.ip && { remoteip: req.ip }) }),
        signal: AbortSignal.timeout(HOOK_TIMEOUT_MS),
      });
      ok = res.ok && ((await res.json()) as { success?: unknown }).success === true;
    } catch {
      throw new ApiError(503, 'CAPTCHA verification is unavailable; try again', 'captcha_unavailable');
    }
    if (!ok) throw new ApiError(400, 'CAPTCHA verification failed', 'captcha_failed');
  }

  // ------------------------------------------------------------------ email templates

  /** The saved template for a kind, rendered; undefined means "use the built-in email". */
  async renderTemplate(kind: EmailKind, to: string, vars: EmailVars): Promise<Mail | undefined> {
    const { rows } = await this.db.query(`SELECT subject, html, text_body FROM auth.email_templates WHERE kind = $1`, [
      kind,
    ]);
    if (!rows[0]) return undefined;
    return renderMail(rows[0], to, vars);
  }
}

/** A verification hook's answer: continue (the default) or reject. */
function decision(out: unknown) {
  const o = (out ?? {}) as { decision?: unknown; message?: unknown; should_logout_user?: unknown };
  return {
    reject: o.decision === 'reject',
    logout: o.should_logout_user === true,
    message: typeof o.message === 'string' && o.message ? o.message.slice(0, 300) : 'Rejected by an auth hook',
  };
}

const escapeHtml = (s: string) =>
  s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);

/** Fill `{{ .Name }}` placeholders; values are HTML-escaped in the HTML part. Unknown names render empty. */
export function fillTemplate(template: string, vars: EmailVars, html: boolean) {
  return template.replace(/\{\{\s*\.([A-Za-z]+)\s*\}\}/g, (_, name: string) => {
    const v = (vars as unknown as Record<string, unknown>)[name];
    const s = v === undefined ? '' : String(v);
    return html ? escapeHtml(s) : s;
  });
}

export function renderMail(t: { subject: string; html: string; text_body: string }, to: string, vars: EmailVars): Mail {
  return {
    to,
    subject: fillTemplate(t.subject, vars, false)
      .replace(/[\r\n]+/g, ' ')
      .slice(0, 300),
    html: fillTemplate(t.html, vars, true),
    text: fillTemplate(t.text_body, vars, false),
  };
}
