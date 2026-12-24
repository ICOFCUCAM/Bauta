import type { FastifyBaseLogger } from 'fastify';
import type { AuthConfig } from '../config.js';
import { renderMail, type AuthHooks, type EmailKind, type EmailVars } from './hooks.js';
import { noticeEmail, type Mailer } from './mailer.js';

/**
 * Security notices (gap batch 6): an email to the user when something sensitive changes on their
 * account, so a takeover doesn't go unnoticed. Each kind is switched on in
 * AUTH_SECURITY_NOTIFICATIONS. A saved email template (kind `<event>_notification`) or the send-email
 * hook replaces the built-in text. Sending never fails the change that caused it.
 */

export type NoticeEvent =
  | 'password_changed'
  | 'email_changed'
  | 'phone_changed'
  | 'identity_linked'
  | 'identity_unlinked'
  | 'mfa_factor_enrolled'
  | 'mfa_factor_unenrolled'
  | 'mfa_recovery_code_used'
  | 'new_sign_in';

export interface NoticeDetail {
  /** The address before an email change (the notice goes there). */
  oldEmail?: string | null;
  phone?: string | null;
  provider?: string;
  factorType?: string;
  /** A new sign-in: where it came from and why it was flagged. */
  ip?: string | null;
  userAgent?: string | null;
  reasons?: string[];
}

/** The built-in notices; `{{ .Name }}` placeholders are filled like email templates. */
export const NOTICE_COPY: Record<NoticeEvent, { subject: string; message: string }> = {
  password_changed: { subject: 'Your password was changed', message: 'The password of your account was changed.' },
  email_changed: {
    subject: 'Your email address was changed',
    message: 'The email address of your account was changed: {{ .OldEmail }} no longer signs in to it.',
  },
  phone_changed: {
    subject: 'Your phone number was changed',
    message: 'The phone number of your account was changed to {{ .Phone }}.',
  },
  identity_linked: {
    subject: 'A new sign-in method was added',
    message: '{{ .Provider }} can now be used to sign in to your account.',
  },
  identity_unlinked: {
    subject: 'A sign-in method was removed',
    message: '{{ .Provider }} can no longer be used to sign in to your account.',
  },
  mfa_factor_enrolled: {
    subject: 'A new verification method was added',
    message: 'A verification method ({{ .FactorType }}) was added to your account.',
  },
  mfa_factor_unenrolled: {
    subject: 'A verification method was removed',
    message: 'A verification method ({{ .FactorType }}) was removed from your account.',
  },
  mfa_recovery_code_used: {
    subject: 'A recovery code was used',
    message:
      'A recovery code was used instead of your verification method to sign in to your account. If this was not you, change your password and create new recovery codes.',
  },
  new_sign_in: {
    subject: 'New sign-in to your account',
    message:
      'Your account was signed in to from {{ .Device }} at IP address {{ .IP }} ({{ .Reasons }}). If this was not you, change your password and sign out your other devices.',
  },
};

/** How a sign-in risk signal reads in the new sign-in notice. */
const REASON_TEXT: Record<string, string> = {
  new_device: 'a new device',
  new_network: 'a new network',
  recent_failures: 'after failed sign-in attempts',
};

/** A short name for the browser or app behind a user agent ("Firefox on Linux"). */
export function describeUserAgent(ua: string | null | undefined): string {
  if (!ua) return 'an unknown device';
  const browser = /Edg\//.test(ua)
    ? 'Edge'
    : /Firefox\//.test(ua)
      ? 'Firefox'
      : /Chrome\//.test(ua)
        ? 'Chrome'
        : /Safari\//.test(ua)
          ? 'Safari'
          : ua.split(/[\s/]/)[0].slice(0, 40) || 'an app';
  const os = /Windows/.test(ua)
    ? 'Windows'
    : /Android/.test(ua)
      ? 'Android'
      : /iPhone|iPad|iOS/.test(ua)
        ? 'iOS'
        : /Mac OS X|Macintosh/.test(ua)
          ? 'macOS'
          : /Linux/.test(ua)
            ? 'Linux'
            : '';
  return os ? `${browser} on ${os}` : browser;
}

/** The built-in notice for a template kind, with its placeholders. */
export function noticeTemplate(event: NoticeEvent) {
  const c = NOTICE_COPY[event];
  const m = noticeEmail('{{ .Email }}', c.subject, c.message);
  return { subject: m.subject, html: m.html, text_body: m.text };
}

/** Mask a phone number for an email: only the last four digits. */
const maskedPhone = (p: string | null | undefined) => (p ? `•••• ${p.slice(-4)}` : '');

export class SecurityNotices {
  constructor(
    private cfg: AuthConfig,
    private mailer: Mailer,
    private hooks: AuthHooks,
    private log: FastifyBaseLogger,
  ) {}

  enabled(event: NoticeEvent) {
    return this.cfg.notifications.includes(event);
  }

  /**
   * Email the notice (to the old address for an email change). Returns at once; errors are logged.
   * The new sign-in notice is sent when the sign-in risk settings say so (`force`), not by
   * AUTH_SECURITY_NOTIFICATIONS.
   */
  send(user: { id: string; email: string | null }, event: NoticeEvent, detail: NoticeDetail = {}, force = false) {
    if (!force && !this.enabled(event)) return;
    const to = event === 'email_changed' ? (detail.oldEmail ?? null) : user.email;
    if (!to) return;
    void this.deliver({ id: user.id, email: to }, event, detail).catch((e) =>
      this.log.warn({ err: e, event }, 'security notice could not be sent'),
    );
  }

  private async deliver(user: { id: string; email: string }, event: NoticeEvent, detail: NoticeDetail) {
    const kind = `${event}_notification` as EmailKind;
    const vars: EmailVars = {
      ConfirmationURL: '',
      Token: '',
      TokenHash: '',
      SiteURL: this.cfg.siteUrl,
      Email: user.email,
      RedirectTo: '',
      ExpiresInMinutes: 0,
      OldEmail: detail.oldEmail ?? '',
      Phone: maskedPhone(detail.phone),
      Provider: detail.provider ?? 'A new provider',
      FactorType: detail.factorType === 'phone' ? 'SMS codes' : 'authenticator app',
      IP: detail.ip ?? 'unknown',
      Device: describeUserAgent(detail.userAgent),
      Reasons: (detail.reasons ?? []).map((r) => REASON_TEXT[r] ?? r).join(', '),
    };
    if (await this.hooks.sendEmail(user, kind, vars)) return;
    await this.mailer.send(
      (await this.hooks.renderTemplate(kind, user.email, vars)) ?? renderMail(noticeTemplate(event), user.email, vars),
    );
  }
}
