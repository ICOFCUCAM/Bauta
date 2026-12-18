import type { FastifyRequest } from 'fastify';
import type { Ctx } from '../context.js';
import { ApiError } from '../rest/query.js';

/**
 * Per-endpoint rate limits for Auth (Authentication → Rate limits), counted per client IP in fixed
 * windows on Sentinel's counters, so every server shares them. A limit of 0 turns that one off.
 * Email and SMS sends have their own limits (AUTH_EMAIL_RATE_LIMIT, AUTH_SMS_RATE_LIMIT).
 */
export type AuthLimit = 'tokenRefresh' | 'verify' | 'signIn' | 'anonymous' | 'web3';

/** Window of each limit, in seconds. */
export const AUTH_LIMIT_WINDOW_SEC: Record<AuthLimit, number> = {
  tokenRefresh: 300,
  verify: 300,
  signIn: 300,
  anonymous: 3600,
  web3: 300,
};

const WHAT: Record<AuthLimit, string> = {
  tokenRefresh: 'token refreshes',
  verify: 'verification attempts',
  signIn: 'sign-ups and sign-ins',
  anonymous: 'anonymous sign-ins',
  web3: 'Web3 sign-ins',
};

/** Which limit a token grant counts against. */
export function grantLimit(grant: string | undefined): AuthLimit {
  if (grant === 'refresh_token') return 'tokenRefresh';
  if (grant === 'web3') return 'web3';
  return 'signIn';
}

/** Count this request; throw 429 over_request_rate_limit when the IP is over the limit. */
export function checkAuthLimit(ctx: Ctx, req: FastifyRequest, kind: AuthLimit) {
  const max = ctx.cfg.auth.rateLimits[kind];
  if (!max) return;
  const windowSec = AUTH_LIMIT_WINDOW_SEC[kind];
  const { count, resetMs } = ctx.sentinel.counters.hit(`auth-limit:${kind}:${req.ip}`, windowSec * 1000);
  if (count <= max) return;
  if (count === max + 1) {
    ctx.sentinel.record({
      ip: req.ip,
      kind: 'auth_rate_limited',
      severity: 2,
      method: req.method,
      path: req.url,
      detail: { limit: kind, max, window_sec: windowSec },
    });
  }
  const retry = Math.max(1, Math.ceil(resetMs / 1000));
  throw new ApiError(
    429,
    `Too many ${WHAT[kind]} from this address: at most ${max} every ${windowSec / 60} minutes. Try again in ${retry} s.`,
    'over_request_rate_limit',
  );
}
