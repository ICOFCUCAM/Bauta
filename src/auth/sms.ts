import { createHmac } from 'node:crypto';
import type pg from 'pg';
import type { FastifyBaseLogger } from 'fastify';
import type { SmsConfig } from '../config.js';
import { ApiError } from '../rest/query.js';
import type { Sentinel } from '../sentinel/index.js';
import { sha256, type DbLike } from './users.js';

export interface Sms {
  to: string;
  body: string;
  /** The code, for the webhook provider (so a custom sender can format its own message). */
  code: string;
  kind: string;
  /** The account the code is for (given to the send-SMS hook). */
  userId?: string;
}

const PHONE_RE = /^\+[1-9][0-9]{6,14}$/;

/** Normalize to E.164 (+14155550123). Spaces, dashes, dots and parentheses are ignored. */
export function normPhone(p: unknown): string {
  if (typeof p !== 'string' || p.length > 32)
    throw new ApiError(400, 'A valid phone number is required', 'invalid_phone');
  let s = p.trim().replace(/[\s\-.()]/g, '');
  if (s.startsWith('00')) s = `+${s.slice(2)}`;
  if (!s.startsWith('+')) s = `+${s}`;
  if (!PHONE_RE.test(s)) {
    throw new ApiError(400, 'Phone numbers need the country code, e.g. +14155550123', 'invalid_phone');
  }
  return s;
}

// Two-digit country calling codes; 1 and 7 are the only one-digit codes; everything else is three digits.
const TWO_DIGIT = new Set(
  '20 27 30 31 32 33 34 36 39 40 41 43 44 45 46 47 48 49 51 52 53 54 55 56 57 58 60 61 62 63 64 65 66 81 82 84 86 90 91 92 93 94 95 98'.split(
    ' ',
  ),
);

/** The ITU country calling code of an E.164 number ("+447700900123" -> "44"). */
export function countryCode(phone: string): string {
  const d = phone.slice(1);
  if (d[0] === '1' || d[0] === '7') return d[0];
  return TWO_DIGIT.has(d.slice(0, 2)) ? d.slice(0, 2) : d.slice(0, 3);
}

/** Mask a number for logs and responses: +44******0123. */
export function maskPhone(phone: string) {
  return phone.slice(0, 3) + '*'.repeat(Math.max(phone.length - 7, 0)) + phone.slice(-4);
}

/** Numbers that differ only in their last 3 digits belong to the same block (a range one party controls). */
const blockOf = (phone: string) => sha256(`block:${phone.slice(0, -3)}`);
const hashPhone = (phone: string) => sha256(`phone:${phone}`);
/** Distinct numbers in one block within an hour before the block is refused. */
export const PUMPING_BLOCK_NUMBERS = 5;
/** Distinct numbers from one IP within an hour before it's flagged. */
export const PUMPING_IP_NUMBERS = 5;

/**
 * Sends SMS codes and defends against SMS pumping (toll fraud): attackers
 * trigger codes to premium or attacker-controlled number ranges and earn a
 * share of the fees. Defences, in order:
 *  - optional allow-list of country calling codes;
 *  - a per-number interval (enforced by the token store), per-IP and global hourly caps;
 *  - detection of one IP requesting codes for many numbers, and of many
 *    numbers from one number block (sequential ranges), which blocks that range.
 */
export class SmsSender {
  /** Messages captured by the "memory" provider. */
  readonly outbox: Sms[] = [];
  private globalAlerted = 0;
  /** The send-SMS auth hook, when one is set: it delivers codes instead of the provider. */
  hook?: { configured: () => boolean; send: (sms: Sms) => Promise<void> };

  constructor(
    private cfg: SmsConfig,
    private log: FastifyBaseLogger,
    private sentinel: Sentinel,
  ) {}

  get enabled() {
    return this.cfg.provider !== 'none' || !!this.hook?.configured();
  }

  requireEnabled() {
    if (!this.enabled) throw new ApiError(422, 'Phone sign-in is not enabled', 'phone_provider_disabled');
  }

  /** Throws if sending to this number from this IP now would be unsafe or over a limit. */
  async check(db: DbLike, phone: string, ip: string) {
    this.requireEnabled();
    const country = countryCode(phone);
    if (this.cfg.allowedCountries.length && !this.cfg.allowedCountries.includes(country)) {
      this.sentinel.record({
        ip,
        kind: 'sms_country_blocked',
        category: 'sms_pumping',
        severity: 2,
        detail: { country },
      });
      throw new ApiError(422, 'SMS is not available for this country', 'sms_country_not_allowed');
    }
    const { rows } = await db.query(
      `SELECT count(*) FILTER (WHERE ip = $1)::int AS by_ip,
              count(DISTINCT phone_hash) FILTER (WHERE ip = $1)::int AS numbers_by_ip,
              count(DISTINCT phone_hash) FILTER (WHERE block_hash = $2)::int AS numbers_in_block,
              count(*) FILTER (WHERE phone_hash = $3)::int AS this_number,
              count(*)::int AS total
         FROM auth.sms_log WHERE at > now() - interval '1 hour'`,
      [ip, blockOf(phone), hashPhone(phone)],
    );
    const r = rows[0];
    const isNew = r.this_number === 0;
    if (r.by_ip >= this.cfg.maxPerIpPerHour) {
      this.sentinel.record({ ip, kind: 'sms_ip_limit', category: 'sms_pumping', severity: 3 });
      throw new ApiError(429, 'Too many SMS requests from this network. Try again later.', 'over_sms_send_rate_limit');
    }
    // Many numbers in one consecutive range: the classic pumping pattern, spread over many IPs to dodge per-IP limits.
    if (isNew && r.numbers_in_block >= PUMPING_BLOCK_NUMBERS) {
      this.sentinel.record({
        ip,
        kind: 'sms_pumping_range',
        category: 'sms_pumping',
        severity: 4,
        detail: { country, range: maskPhone(phone).slice(0, -3) + '***' },
      });
      this.sentinel.addReputation(ip, 3, 'SMS pumping (number range)');
      throw new ApiError(
        429,
        'Too many codes requested for this number range. Try again later.',
        'over_sms_send_rate_limit',
      );
    }
    // One client asking for codes to many different numbers. Shared networks (mobile carriers) can
    // do this legitimately, so it raises the IP's reputation score rather than blocking outright.
    if (isNew && r.numbers_by_ip + 1 >= PUMPING_IP_NUMBERS) {
      this.sentinel.record({
        ip,
        kind: 'sms_many_numbers',
        category: 'sms_pumping',
        severity: 3,
        detail: { numbers: r.numbers_by_ip + 1, country },
      });
      this.sentinel.addReputation(ip, 2, 'SMS to many numbers');
    }
    if (r.total >= this.cfg.maxPerHour) {
      if (Date.now() - this.globalAlerted > 600_000) {
        this.globalAlerted = Date.now();
        this.sentinel.record({ ip, kind: 'sms_global_limit', category: 'sms_pumping', severity: 4 });
        this.log.error('SMS hourly limit reached (AUTH_SMS_MAX_PER_HOUR): possible SMS pumping attack');
      }
      throw new ApiError(429, 'SMS sending is temporarily paused. Try again later.', 'over_sms_send_rate_limit');
    }
  }

  /**
   * Check the limits and record the message as one step, under a lock, committed before anything
   * is sent: checking (a count) and recording separately let concurrent requests all pass the
   * caps (15 parallel requests sent 15 SMS with a per-IP cap of 3). The lock is held only for
   * these two queries, never while a provider is called.
   */
  async reserve(pool: pg.Pool, phone: string, ip: string, kind: string) {
    const c = await pool.connect();
    try {
      await c.query('BEGIN');
      await c.query(`SELECT pg_advisory_xact_lock(hashtext('bauta:sms'))`);
      await this.check(c, phone, ip);
      await this.record(c, phone, ip, kind);
      await c.query('COMMIT');
    } catch (e) {
      await c.query('ROLLBACK').catch(() => {});
      throw e;
    } finally {
      c.release();
    }
  }

  /** Record a sent message (the number is stored hashed). */
  async record(db: DbLike, phone: string, ip: string, kind: string) {
    await db.query(`INSERT INTO auth.sms_log (phone_hash, block_hash, country, ip, kind) VALUES ($1, $2, $3, $4, $5)`, [
      hashPhone(phone),
      blockOf(phone),
      countryCode(phone),
      ip,
      kind,
    ]);
  }

  async send(sms: Sms): Promise<void> {
    const p = this.cfg.provider;
    if (this.hook?.configured()) return this.hook.send(sms);
    if (p === 'memory') this.outbox.push(sms);
    else if (p === 'log') this.log.warn({ to: maskPhone(sms.to) }, `SMS (no provider configured): ${sms.body}`);
    else if (p === 'twilio') await this.twilio(sms);
    else if (p === 'vonage') await this.vonage(sms);
    else if (p === 'webhook') await this.webhook(sms);
    else this.requireEnabled();
  }

  message(code: string) {
    return this.cfg.template.replaceAll('{code}', code);
  }

  private async twilio(sms: Sms) {
    const t = this.cfg.twilio;
    const form = new URLSearchParams({ To: sms.to, Body: sms.body });
    if (t.messagingServiceSid) form.set('MessagingServiceSid', t.messagingServiceSid);
    else form.set('From', t.from!);
    const res = await fetch(`${t.apiUrl}/2010-04-01/Accounts/${encodeURIComponent(t.accountSid!)}/Messages.json`, {
      method: 'POST',
      headers: {
        authorization: `Basic ${Buffer.from(`${t.accountSid}:${t.authToken}`).toString('base64')}`,
        'content-type': 'application/x-www-form-urlencoded',
      },
      body: form,
      signal: AbortSignal.timeout(10_000),
    });
    if (!res.ok) await this.providerError('Twilio', res);
  }

  private async vonage(sms: Sms) {
    const v = this.cfg.vonage;
    const res = await fetch(`${v.apiUrl}/sms/json`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        api_key: v.apiKey!,
        api_secret: v.apiSecret!,
        from: v.from!,
        to: sms.to.slice(1),
        text: sms.body,
      }),
      signal: AbortSignal.timeout(10_000),
    });
    if (!res.ok) return this.providerError('Vonage', res);
    const out = (await res.json().catch(() => ({}))) as { messages?: { status?: string; 'error-text'?: string }[] };
    const m = out.messages?.[0];
    if (m?.status !== '0') {
      this.log.error({ status: m?.status, error: m?.['error-text'] }, 'Vonage rejected the SMS');
      throw new ApiError(502, 'Could not send the SMS', 'sms_send_failed');
    }
  }

  /** Your own sender: a signed POST, verified like database webhooks. */
  private async webhook(sms: Sms) {
    const w = this.cfg.webhook;
    const body = JSON.stringify({ type: 'sms', phone: sms.to, message: sms.body, otp: sms.code, kind: sms.kind });
    const ts = Math.floor(Date.now() / 1000);
    const sig = createHmac('sha256', w.secret!).update(`${ts}.${body}`).digest('hex');
    const res = await fetch(w.url!, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-bauta-signature': `t=${ts},v1=${sig}` },
      body,
      redirect: 'error',
      signal: AbortSignal.timeout(10_000),
    });
    if (!res.ok) await this.providerError('SMS webhook', res);
  }

  private async providerError(name: string, res: Response): Promise<never> {
    const text = (await res.text().catch(() => '')).slice(0, 500);
    this.log.error({ status: res.status, body: text }, `${name} failed to send an SMS`);
    throw new ApiError(502, 'Could not send the SMS', 'sms_send_failed');
  }
}
