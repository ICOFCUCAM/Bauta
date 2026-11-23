import type { FastifyBaseLogger, FastifyRequest } from 'fastify';
import type { Config } from './config.js';
import type { Claims, Database } from './db/index.js';
import type { Jwt } from './auth/jwt.js';
import type { SchemaCache } from './rest/schema.js';
import type { Sentinel } from './sentinel/index.js';
import type { Auditor } from './sentinel/auditor.js';
import { ApiError } from './rest/query.js';
import type { Metrics } from './metrics.js';

export interface Ctx {
  cfg: Config;
  db: Database;
  jwt: Jwt;
  schema: SchemaCache;
  sentinel: Sentinel;
  auditor: Auditor;
  metrics: Metrics;
  log: FastifyBaseLogger;
}

/**
 * Resolve the caller's identity. A user access token in Authorization wins;
 * otherwise the project API key (anon or service_role) in `apikey` is used.
 */
export async function claimsFor(ctx: Ctx, req: FastifyRequest, opts: { optional?: boolean } = {}): Promise<Claims> {
  const auth = req.headers.authorization;
  const bearer =
    typeof auth === 'string' && /^bearer\s+/i.test(auth) ? auth.replace(/^bearer\s+/i, '').trim() : undefined;
  const apikey = typeof req.headers.apikey === 'string' ? req.headers.apikey : undefined;
  const token = bearer || apikey;
  if (!token) {
    if (opts.optional) return { role: 'anon' };
    throw new ApiError(401, 'Missing apikey header or Authorization bearer token', 'no_credentials');
  }
  return ctx.jwt.verify(token);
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
  return c as Claims & { sub: string };
}
