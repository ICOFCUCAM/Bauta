import { createHmac, randomUUID } from 'node:crypto';
import { isIP } from 'node:net';
import { ROUTE, USER_REF, UUID, isTimestamp } from './protocol.js';

/**
 * Events BautaBase sends to OPALAVA (protocol §5): metadata only. Every event is rebuilt field by field
 * from an allowlist by `cleanEvent`, so nothing the protocol forbids (bodies, query strings,
 * headers, tokens, emails, names, file names) can reach the spool, whatever a source row holds.
 */

export const EVENT_TYPES = [
  'sentinel.blocked',
  'sentinel.rule_match',
  'sentinel.rate_limited',
  'auth.sign_in_failed',
  'auth.risky_sign_in',
  'auth.refresh_token_reuse',
  'auth.mfa_changed',
  'admin.action',
  'storage.mass_download',
  'storage.upload_quarantined',
  'functions.cpu_limit',
  'posture.gates',
  'decision.applied',
  'decision.dismissed',
  'decision.rejected',
  'decision.expired',
  'decision.lifted',
] as const;
export type EventType = (typeof EVENT_TYPES)[number];
export const SEVERITIES = ['info', 'low', 'medium', 'high', 'critical'] as const;
export type Severity = (typeof SEVERITIES)[number];

export interface ProtocolEvent {
  id: string;
  at: string;
  type: EventType;
  severity: Severity;
  ip?: string;
  userRef?: string;
  route?: string;
  status?: number;
  count?: number;
  detail?: Record<string, string | number | boolean>;
}

/** The only detail keys any event may carry. Values are further limited by `safeString`. */
const DETAIL_KEYS = new Set([
  'rule',
  'category',
  'mode',
  'source',
  'signals',
  'outcome',
  'method',
  'action',
  'kind',
  'seconds',
  'downloads',
  'windowSec',
  'limit',
  'cpuMs',
  'cpuLimitMs',
  'result',
  'pass',
  'fail',
  'warn',
  'unknown',
  'decisionId',
  'code',
]);

/**
 * §5 "What detail may contain": the words a detail key must not contain (lowercased, `_` and `-`
 * removed) and the value shapes OPALAVA refuses. The allowlist above already avoids them; these
 * are checked as well, so a key added to it later cannot get a whole batch refused.
 */
export const FORBIDDEN_DETAIL_KEY_WORDS = ['email', 'password', 'token', 'cookie', 'header', 'body', 'query', 'name'];
export const EMAIL_LIKE = /[^\s@]+@[^\s@]+\.[^\s@]+/;
export const JWT_LIKE = /eyJ[A-Za-z0-9_-]{4,}\.[A-Za-z0-9_-]{4,}\./;

export const forbiddenDetailKey = (k: string) => {
  const w = k.toLowerCase().replace(/[_-]/g, '');
  return FORBIDDEN_DETAIL_KEY_WORDS.some((f) => w.includes(f));
};

/**
 * Strings in detail: identifiers, codes and short lists only. No "@" (so no email address), no
 * "?", "=" or "&" (no query string), no quotes, no long unbroken run of token characters, and
 * nothing shaped like a JWT.
 */
function safeString(v: string): boolean {
  return (
    v.length <= 200 &&
    /^[A-Za-z0-9_.:,/ -]*$/.test(v) &&
    !/[A-Za-z0-9_]{40,}/.test(v) &&
    !EMAIL_LIKE.test(v) &&
    !JWT_LIKE.test(v)
  );
}

/** The event as the protocol allows it, or null when a required field is missing or malformed. */
export function cleanEvent(e: Partial<ProtocolEvent> | Record<string, unknown>): ProtocolEvent | null {
  const r = e as Record<string, unknown>;
  if (typeof r.id !== 'string' || !UUID.test(r.id)) return null;
  if (!isTimestamp(r.at)) return null;
  if (!(EVENT_TYPES as readonly unknown[]).includes(r.type)) return null;
  if (!(SEVERITIES as readonly unknown[]).includes(r.severity)) return null;
  const out: ProtocolEvent = { id: r.id, at: r.at, type: r.type as EventType, severity: r.severity as Severity };
  if (typeof r.ip === 'string' && isIP(r.ip) && !r.ip.includes('%')) out.ip = r.ip;
  if (typeof r.userRef === 'string' && USER_REF.test(r.userRef)) out.userRef = r.userRef;
  if (typeof r.route === 'string' && r.route.length <= 300 && ROUTE.test(r.route)) out.route = r.route;
  if (Number.isSafeInteger(r.status) && (r.status as number) >= 100 && (r.status as number) <= 599)
    out.status = r.status as number;
  // count is at least 1 (§5): an event that summarises nothing carries no count.
  if (Number.isSafeInteger(r.count) && (r.count as number) >= 1) out.count = r.count as number;
  if (r.detail && typeof r.detail === 'object' && !Array.isArray(r.detail)) {
    const d: Record<string, string | number | boolean> = {};
    for (const [k, v] of Object.entries(r.detail as Record<string, unknown>)) {
      if (Object.keys(d).length >= 16 || !DETAIL_KEYS.has(k) || forbiddenDetailKey(k)) continue;
      if (typeof v === 'boolean' || (typeof v === 'number' && Number.isSafeInteger(v))) d[k] = v;
      else if (typeof v === 'string' && safeString(v)) d[k] = v;
    }
    if (Object.keys(d).length) out.detail = d;
  }
  return out;
}

/** `u_` + the first 32 hex characters of HMAC-SHA256(pseudonymKey, userId) (§5). */
export const userRefOf = (pseudonymKey: Buffer, userId: string) =>
  `u_${createHmac('sha256', pseudonymKey).update(userId).digest('hex').slice(0, 32)}`;

const METHODS = new Set(['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD', 'OPTIONS']);

/**
 * A method and path template for a raw request path: the query string goes, and so does every
 * segment that could be data (ids, numbers, file and object names, anything unusual). Storage
 * paths keep only the operation, since everything after it names a bucket and a file.
 */
/**
 * A path segment kept as it is: letters, `_` and `-`, with at most one digit at the end (`v1`,
 * `oauth2`). Anything else, and anything that reads as hex (ids, hashes, UUIDs), could be data.
 */
const word = (s: string) =>
  /^[A-Za-z][A-Za-z_-]{0,38}\d?$/.test(s) && !(s.replace(/-/g, '').length >= 8 && /^[0-9a-f-]+$/i.test(s));

export function routeTemplate(method: string | null | undefined, rawPath: string | null | undefined) {
  const m = String(method ?? '').toUpperCase();
  if (!METHODS.has(m) || !rawPath || !rawPath.startsWith('/')) return undefined;
  const segs = rawPath.split('?')[0].split('#')[0].split('/').slice(1);
  const out: string[] = [];
  for (let i = 0; i < segs.length && i < 12; i++) {
    const s = segs[i];
    if (i === 2 && segs[0] === 'storage' && segs[1] === 'v1') {
      out.push(/^[a-z][a-z0-9_-]{0,30}$/.test(s) ? s : ':param');
      if (i + 1 < segs.length) out.push('*');
      break;
    }
    out.push(word(s) ? s : ':param');
  }
  const route = `${m} /${out.join('/')}`;
  return ROUTE.test(route) ? route : undefined;
}

export const severityOf = (n: number): Severity =>
  n >= 5 ? 'critical' : n >= 4 ? 'high' : n >= 3 ? 'medium' : n >= 2 ? 'low' : 'info';

export const iso = (d: Date | string) => new Date(d).toISOString();

/** A row of sentinel.events. */
export interface SentinelRow {
  id: string;
  at: Date;
  ip: string;
  kind: string;
  rule_id: string | null;
  category: string | null;
  severity: number;
  method: string | null;
  path: string | null;
  detail: Record<string, unknown> | null;
}

const SENTINEL_TYPES: Record<string, EventType> = {
  ip_blocked: 'sentinel.blocked',
  waf_block: 'sentinel.blocked',
  blocked_requests: 'sentinel.blocked',
  waf_detect: 'sentinel.rule_match',
  waf_observe: 'sentinel.rule_match',
  scan_detected: 'sentinel.rule_match',
  token_guessing: 'sentinel.rule_match',
  admin_token_rejected: 'sentinel.rule_match',
  webhook_ssrf_blocked: 'sentinel.rule_match',
  upload_blocked: 'sentinel.rule_match',
  upload_flagged: 'sentinel.rule_match',
  malware_detected: 'sentinel.rule_match',
  body_too_large: 'sentinel.rule_match',
  rate_limited: 'sentinel.rate_limited',
  auth_rate_limited: 'sentinel.rate_limited',
  sms_ip_limit: 'sentinel.rate_limited',
  sms_global_limit: 'sentinel.rate_limited',
  login_failed: 'auth.sign_in_failed',
  account_locked: 'auth.sign_in_failed',
  risky_sign_in: 'auth.risky_sign_in',
  token_reuse: 'auth.refresh_token_reuse',
  mass_download: 'storage.mass_download',
  function_cpu_limit: 'functions.cpu_limit',
};

/** A Sentinel event as a protocol event, or null for kinds not in the protocol's list. */
export function fromSentinel(row: SentinelRow, ref: (userId: string) => string | undefined): ProtocolEvent | null {
  const type = SENTINEL_TYPES[row.kind];
  if (!type) return null;
  const d = row.detail ?? {};
  const userId = typeof d.user_id === 'string' ? d.user_id : undefined;
  const detail: Record<string, unknown> = { source: row.kind };
  if (row.rule_id) detail.rule = row.rule_id;
  if (row.category) detail.category = row.category;
  if (row.kind === 'waf_observe') detail.mode = 'observe';
  if (row.kind === 'ip_blocked' && Number.isSafeInteger(d.seconds)) detail.seconds = d.seconds;
  if (row.kind === 'risky_sign_in') {
    if (Array.isArray(d.signals)) detail.signals = d.signals.filter((s) => typeof s === 'string').join(',');
    if (typeof d.action === 'string') detail.outcome = d.action;
    if (typeof d.method === 'string') detail.method = d.method;
  }
  if (row.kind === 'mass_download') {
    if (Number.isSafeInteger(d.downloads)) detail.downloads = d.downloads;
    if (Number.isSafeInteger(d.window_sec)) detail.windowSec = d.window_sec;
  }
  if (row.kind === 'function_cpu_limit') {
    if (typeof d.limit === 'string') detail.limit = d.limit;
    if (Number.isSafeInteger(d.cpu_ms)) detail.cpuMs = d.cpu_ms;
    if (Number.isSafeInteger(d.cpu_limit_ms)) detail.cpuLimitMs = d.cpu_limit_ms;
  }
  return cleanEvent({
    id: randomUUID(),
    at: iso(row.at),
    type,
    severity: severityOf(row.severity),
    ip: row.ip,
    userRef: userId ? ref(userId) : undefined,
    route: routeTemplate(row.method, row.path),
    count: row.kind === 'blocked_requests' && Number.isSafeInteger(d.count) ? (d.count as number) : undefined,
    detail,
  });
}

/** A row of bauta.audit_log. */
export interface AuditRow {
  id: string;
  at: Date;
  actor: string | null;
  action: string;
  ip: string | null;
  detail: Record<string, unknown> | null;
}

/** An admin audit entry as admin.action (or storage.upload_quarantined); OPALAVA's own entries are skipped. */
export function fromAudit(row: AuditRow): ProtocolEvent | null {
  if (row.actor === 'opalava' || row.action.startsWith('opalava.')) return null;
  if (row.action === 'storage.quarantine' && row.actor === 'sentinel')
    return cleanEvent({
      id: randomUUID(),
      at: iso(row.at),
      type: 'storage.upload_quarantined',
      severity: 'high',
      ip: row.ip ?? undefined,
      detail: { kind: typeof row.detail?.kind === 'string' ? row.detail.kind : 'unknown' },
    });
  if (!/^[a-z0-9_.-]{1,100}$/.test(row.action)) return null;
  return cleanEvent({
    id: randomUUID(),
    at: iso(row.at),
    type: 'admin.action',
    severity: 'info',
    ip: row.ip ?? undefined,
    detail: { action: row.action },
  });
}

/** An entry of the auth audit trail: MFA factor changes become auth.mfa_changed. */
export function fromAuthAudit(
  row: { at: Date; ip: string | null; payload: Record<string, unknown> | null },
  ref: (userId: string) => string | undefined,
): ProtocolEvent | null {
  const p = row.payload ?? {};
  const action = typeof p.action === 'string' ? p.action : '';
  if (!/^(factor_|mfa_factor_)[a-z_]{1,60}$/.test(action)) return null;
  const actor = typeof p.actor_id === 'string' && UUID.test(p.actor_id) ? p.actor_id : undefined;
  return cleanEvent({
    id: randomUUID(),
    at: iso(row.at),
    type: 'auth.mfa_changed',
    severity: 'low',
    ip: row.ip || undefined,
    userRef: actor ? ref(actor) : undefined,
    detail: { action },
  });
}

/** `bauta gates` as posture.gates: the result and the counts, nothing else. */
export function postureEvent(doc: { result: string; summary: Record<string, number> }): ProtocolEvent | null {
  return cleanEvent({
    id: randomUUID(),
    at: iso(new Date()),
    type: 'posture.gates',
    severity: doc.result === 'fail' ? 'medium' : 'info',
    detail: {
      result: doc.result,
      pass: doc.summary.pass ?? 0,
      fail: doc.summary.fail ?? 0,
      warn: doc.summary.warn ?? 0,
      unknown: doc.summary.unknown ?? 0,
    },
  });
}

/** What became of a decision (§6.3). */
export function feedbackEvent(
  type: 'decision.applied' | 'decision.dismissed' | 'decision.rejected' | 'decision.expired' | 'decision.lifted',
  decisionId: string,
  code?: string,
): ProtocolEvent | null {
  return cleanEvent({
    id: randomUUID(),
    at: iso(new Date()),
    type,
    severity: 'info',
    detail: { decisionId, ...(code ? { code } : {}) },
  });
}
