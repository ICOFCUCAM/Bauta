import { createHash } from 'node:crypto';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { SharedCounters } from './counters.js';

/**
 * Rate limits by who is calling, not only by address (M6.8): per API key, per signed-in user and
 * per route group. All are off (0) unless configured, and all are counted per minute in the shared
 * counters, so every server sees the same totals. They run before the handler, after Sentinel's
 * per-address limit.
 *
 * - Per key: every request carrying a publishable or anon key (the `apikey` header, or that key as
 *   the bearer) counts against that key, whoever sends it. Secret and service keys and admin access
 *   tokens are trusted server credentials and are not limited here.
 * - Per user: requests with a verified user access token count against its `sub`. A token that does
 *   not verify is not counted (its request fails with 401 later), so nobody can spend someone
 *   else's allowance by sending a forged token.
 * - Per route group: rest, graphql, storage, functions, realtime and auth, each with its own limit
 *   per caller (the user, else the key, else the address).
 */
export const ROUTE_GROUPS = ['rest', 'graphql', 'storage', 'functions', 'realtime', 'auth'] as const;
export type RouteGroup = (typeof ROUTE_GROUPS)[number];

export interface IdentityLimits {
  perKeyPerMin: number;
  perUserPerMin: number;
  groups: Partial<Record<RouteGroup, number>>;
}

/** `rest:600,storage:300` → { rest: 600, storage: 300 }; throws on anything else. */
export function parseGroupLimits(text: string): Partial<Record<RouteGroup, number>> {
  const out: Partial<Record<RouteGroup, number>> = {};
  for (const part of text
    .split(',')
    .map((p) => p.trim())
    .filter(Boolean)) {
    const m = /^([a-z]+)\s*[:=]\s*(\d+)$/.exec(part);
    if (!m || !(ROUTE_GROUPS as readonly string[]).includes(m[1]))
      throw new Error(`RATE_LIMIT_GROUPS: "${part}" must be group:number with a group of ${ROUTE_GROUPS.join(', ')}`);
    out[m[1] as RouteGroup] = Number(m[2]);
  }
  return out;
}

export function groupOf(route: string): RouteGroup | null {
  const m = /^\/(rest|graphql|storage|functions|realtime|auth)\/v1(\/|$)/.exec(route);
  return m ? (m[1] as RouteGroup) : null;
}

const MINUTE = 60_000;
const LABEL: Record<string, string> = { key: 'with this API key', user: 'from this user' };
const short = (s: string) => createHash('sha256').update(s).digest('hex').slice(0, 24);

export function registerIdentityLimits(
  app: FastifyInstance,
  opts: {
    limits: () => IdentityLimits;
    counters: SharedCounters;
    /** The verified claims of a bearer or apikey token, or null when it doesn't verify. */
    verify: (token: string) => Promise<{ role?: string; sub?: string; api_key_kind?: string } | null>;
    isAdminToken: (token: string) => boolean;
    /** Whether an admin access token is real (looked up, not only its prefix). */
    verifyAdminToken: (token: string, req: FastifyRequest) => Promise<boolean>;
    onLimited?: (req: FastifyRequest, scope: string) => void;
  },
) {
  app.addHook('preHandler', async (req: FastifyRequest, reply: FastifyReply) => {
    const limits = opts.limits();
    const group = groupOf(req.routeOptions.url ?? '');
    const groupLimit = group ? (limits.groups[group] ?? 0) : 0;
    if (!limits.perKeyPerMin && !limits.perUserPerMin && !groupLimit) return;

    const auth = req.headers.authorization;
    const bearer = typeof auth === 'string' && /^bearer\s+/i.test(auth) ? auth.replace(/^bearer\s+/i, '').trim() : '';
    const apikey = typeof req.headers.apikey === 'string' ? req.headers.apikey : '';
    // The bearer decides the role (as for every API); the apikey header names the key.
    const effective = bearer || apikey;
    // Admin access tokens are trusted server credentials, once looked up: a made-up token with the
    // right prefix is limited like any unknown caller.
    if (effective && opts.isAdminToken(effective) && (await opts.verifyAdminToken(effective, req))) return;
    const verified = async (t: string) => (t && !opts.isAdminToken(t) ? opts.verify(t).catch(() => null) : null);
    const caller = effective ? await verified(effective) : null;
    // Server credentials are trusted; they are limited per address by Sentinel only.
    if (caller && (caller.role === 'service_role' || caller.api_key_kind === 'secret')) return;
    const user = caller?.role === 'authenticated' && caller.sub ? caller.sub : null;
    const keyClaims = apikey ? (apikey === effective ? caller : await verified(apikey)) : null;
    const key =
      keyClaims && !keyClaims.sub && keyClaims.role !== 'service_role' && keyClaims.api_key_kind !== 'secret'
        ? short(apikey)
        : null;

    const checks: { scope: string; counter: string; limit: number }[] = [];
    if (limits.perKeyPerMin && key)
      checks.push({ scope: 'key', counter: `idl:key:${key}`, limit: limits.perKeyPerMin });
    if (limits.perUserPerMin && user)
      checks.push({ scope: 'user', counter: `idl:user:${user}`, limit: limits.perUserPerMin });
    if (groupLimit) {
      const who = user ? `u:${user}` : key ? `k:${key}` : `ip:${req.ip}`;
      checks.push({ scope: group!, counter: `idl:group:${group}:${who}`, limit: groupLimit });
    }
    let tightest: { scope: string; limit: number; count: number; resetSec: number } | null = null;
    for (const c of checks) {
      const { count, resetMs } = opts.counters.hit(c.counter, MINUTE);
      const resetSec = Math.max(1, Math.ceil(resetMs / 1000));
      if (!tightest || c.limit - count < tightest.limit - tightest.count) tightest = { ...c, count, resetSec };
    }
    if (!tightest) return;
    // The standard headers describe the limit closest to running out.
    reply
      .header('RateLimit-Limit', String(tightest.limit))
      .header('RateLimit-Remaining', String(Math.max(0, tightest.limit - tightest.count)))
      .header('RateLimit-Reset', String(tightest.resetSec));
    if (tightest.count > tightest.limit) {
      if (tightest.count === tightest.limit + 1) opts.onLimited?.(req, tightest.scope);
      reply.header('Retry-After', String(tightest.resetSec));
      return reply.code(429).send({
        error: 'rate_limited',
        code: 'rate_limited',
        message: `Too many requests ${LABEL[tightest.scope] ?? `to the ${tightest.scope} API`}: at most ${tightest.limit} a minute`,
        details: null,
        hint: null,
        request_id: req.id,
      });
    }
  });
}
