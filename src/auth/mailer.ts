import nodemailer, { type Transporter } from 'nodemailer';
import type { FastifyBaseLogger } from 'fastify';

export interface Mail {
  to: string;
  subject: string;
  text: string;
  html: string;
}

export interface MailerConfig {
  /** smtp(s)://user:pass@host:port, or "log" (development) or "memory" (tests). */
  transport: string;
  from: string;
}

/**
 * Sends auth emails. With no SMTP server configured, emails are written to
 * the log so local development still works; tests use an in-memory outbox.
 */
export class Mailer {
  /** Emails captured by the "memory" transport. */
  readonly outbox: Mail[] = [];
  private smtp?: Transporter;

  constructor(
    private cfg: MailerConfig,
    private log: FastifyBaseLogger,
  ) {
    this.reconfigure(cfg);
  }

  /** Switch transport or sender in place (runtime settings): everyone holding this mailer sees the change. */
  reconfigure(cfg: MailerConfig) {
    if (this.smtp && (cfg.transport !== this.cfg.transport || !/^smtps?:\/\//.test(cfg.transport))) {
      this.smtp.close();
      this.smtp = undefined;
    }
    this.cfg = cfg;
    if (!this.smtp && /^smtps?:\/\//.test(cfg.transport)) this.smtp = nodemailer.createTransport(cfg.transport);
  }

  /** Check the SMTP connection and credentials without sending anything. */
  async verify(): Promise<void> {
    if (this.smtp) await this.smtp.verify();
  }

  get mode(): 'smtp' | 'log' | 'memory' {
    return this.smtp ? 'smtp' : this.cfg.transport === 'memory' ? 'memory' : 'log';
  }

  async send(mail: Mail): Promise<void> {
    if (this.smtp) {
      await this.smtp.sendMail({ from: this.cfg.from, ...mail });
    } else if (this.cfg.transport === 'memory') {
      this.outbox.push(mail);
    } else {
      this.log.warn({ to: mail.to, subject: mail.subject }, `email (no SMTP configured):\n${mail.text}`);
    }
  }
}

export const escapeHtml = (s: string) =>
  s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);

const COPY: Record<string, { subject: string; intro: string; action: string }> = {
  signup: {
    subject: 'Confirm your email',
    intro: 'Confirm your email address to finish signing up.',
    action: 'Confirm email',
  },
  recovery: {
    subject: 'Reset your password',
    intro: 'Use this link to sign in and choose a new password.',
    action: 'Reset password',
  },
  magiclink: { subject: 'Your sign-in link', intro: 'Use this link to sign in.', action: 'Sign in' },
  invite: {
    subject: "You've been invited",
    intro: 'You have been invited to create an account.',
    action: 'Accept invitation',
  },
  email_change: {
    subject: 'Confirm your new email',
    intro: 'Confirm this address to make it your new sign-in email.',
    action: 'Confirm new email',
  },
  reauthentication: {
    subject: 'Confirm it’s you',
    intro: 'Enter this code to confirm a change to your account.',
    action: 'Confirm',
  },
};

/** Build an auth email containing both a one-click link and a 6-digit code. */
export function authEmail(kind: string, to: string, link: string, code: string, ttlMinutes: number): Mail {
  const c = COPY[kind];
  const text =
    `${c.intro}\n\n${link ? `${c.action}: ${link}\n\nOr enter this code` : 'Code'}: ${code}\n\n` +
    `This expires in ${ttlMinutes} minutes. If you didn't request it, you can ignore this email.`;
  const html =
    `<p>${escapeHtml(c.intro)}</p>` +
    (link ? `<p><a href="${escapeHtml(link)}">${escapeHtml(c.action)}</a></p>` : '') +
    `<p>${link ? 'Or enter this code' : 'Code'}: <strong style="font-size:1.4em;letter-spacing:.2em">${code}</strong></p>` +
    `<p style="color:#666">This expires in ${ttlMinutes} minutes. If you didn't request it, you can ignore this email.</p>`;
  return { to, subject: c.subject, text, html };
}

/** A plain security notice (no link or code), e.g. "a passkey was added to your account". */
export function noticeEmail(to: string, subject: string, message: string): Mail {
  const text = `${message}\n\nIf this wasn't you, sign in and remove it, then change your password.`;
  const html =
    `<p>${escapeHtml(message)}</p>` +
    `<p style="color:#666">If this wasn't you, sign in and remove it, then change your password.</p>`;
  return { to, subject, text, html };
}
