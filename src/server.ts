import Fastify, { type FastifyInstance } from 'fastify';
import websocket from '@fastify/websocket';
import type { Config } from './config.js';
import { Database } from './db/index.js';
import { Jwt } from './auth/jwt.js';
import { SchemaCache } from './rest/schema.js';
import { Sentinel } from './sentinel/index.js';
import { Auditor } from './sentinel/auditor.js';
import { ApiError } from './rest/query.js';
import { authRoutes } from './auth/routes.js';
import { restRoutes } from './rest/routes.js';
import { storageRoutes } from './storage/routes.js';
import { sentinelRoutes } from './sentinel/routes.js';
import { Realtime } from './realtime/index.js';
import type { Ctx } from './context.js';

export interface Server {
  app: FastifyInstance;
  ctx: Ctx;
  realtime: Realtime;
  close(): Promise<void>;
}

/** Map Postgres errors to HTTP without leaking internals. */
function pgStatus(code: string): [number, string] | undefined {
  if (code === '42501') return [403, 'Permission denied (row level security or missing grant)'];
  if (code === '23505') return [409, 'Duplicate key'];
  if (code === '23503') return [409, 'Foreign key violation'];
  if (code === '23502') return [400, 'A required column is missing'];
  if (code === '23514') return [400, 'Check constraint violated'];
  if (code === '22P02' || code === '22007' || code === '22008' || code === '22003') return [400, 'Invalid value for column type'];
  if (code === '57014') return [504, 'Query timed out'];
  if (code === '42883') return [400, 'Operator or function not supported for this column type'];
  if (code?.startsWith('P0')) return [400, 'Raised by database function'];
  return undefined;
}

export async function createServer(cfg: Config, opts: { logger?: boolean } = {}): Promise<Server> {
  const app = Fastify({
    logger: opts.logger ?? true,
    trustProxy: cfg.sentinel.trustProxy,
    bodyLimit: 2 * 1024 * 1024,
    // Reject __proto__ / constructor.prototype keys outright.
    onProtoPoisoning: 'error',
    onConstructorPoisoning: 'error',
  });

  const db = new Database(cfg.databaseUrl);
  await db.migrate();
  const jwt = new Jwt(cfg.jwtSecret, cfg.accessTokenTtlSec);
  const schema = new SchemaCache(db);
  await schema.load();
  const log = (m: string) => app.log.warn(m);
  const sentinel = new Sentinel(db, cfg.sentinel, log);
  await sentinel.start();
  const auditor = new Auditor(db, cfg, sentinel, log);
  const ctx: Ctx = { cfg, db, jwt, schema, sentinel, auditor };

  app.addHook('onSend', async (_req, reply, payload) => {
    reply.header('X-Content-Type-Options', 'nosniff');
    reply.header('Referrer-Policy', 'no-referrer');
    reply.header('X-Frame-Options', 'DENY');
    return payload;
  });

  // CORS (browser clients). Credentials are bearer tokens, never cookies, so * is safe.
  app.addHook('onRequest', async (req, reply) => {
    reply.header('Access-Control-Allow-Origin', '*');
    reply.header('Access-Control-Expose-Headers', 'Content-Range');
    if (req.method === 'OPTIONS') {
      reply
        .header('Access-Control-Allow-Methods', 'GET,HEAD,POST,PUT,PATCH,DELETE,OPTIONS')
        .header('Access-Control-Allow-Headers', 'authorization,apikey,content-type,prefer,accept,range,x-upsert')
        .header('Access-Control-Max-Age', '86400');
      return reply.code(204).send();
    }
  });

  sentinel.register(app);

  app.setErrorHandler((err: Error & { code?: string; statusCode?: number }, req, reply) => {
    if (err instanceof ApiError) return reply.code(err.status).send({ error: err.code, message: err.message });
    const mapped = err.code ? pgStatus(err.code) : undefined;
    if (mapped) {
      // Repeated permission errors look like someone probing RLS boundaries.
      if (mapped[0] === 403) sentinel.addReputation(req.ip, 1, 'permission denied');
      return reply.code(mapped[0]).send({ error: `pg_${err.code}`, message: mapped[1] });
    }
    if (err.statusCode && err.statusCode < 500) {
      return reply.code(err.statusCode).send({ error: err.code ?? 'bad_request', message: err.message });
    }
    req.log.error(err);
    return reply.code(500).send({ error: 'internal_error', message: 'Internal server error' });
  });

  app.setNotFoundHandler((_req, reply) => reply.code(404).send({ error: 'not_found', message: 'Not found' }));

  await app.register(websocket, { options: { maxPayload: 64 * 1024 } });
  const realtime = new Realtime(ctx);
  await realtime.start();

  app.get('/health', async () => ({ status: 'ok' }));
  authRoutes(app, ctx);
  restRoutes(app, ctx);
  storageRoutes(app, ctx);
  sentinelRoutes(app, ctx);
  await app.register(async (scope) => realtime.register(scope));

  auditor.start();

  return {
    app,
    ctx,
    realtime,
    async close() {
      auditor.stop();
      await realtime.stop();
      await app.close();
      await sentinel.stop();
      await db.close();
    },
  };
}
