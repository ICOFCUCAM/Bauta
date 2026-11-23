import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { SecretBox } from '../auth/mfa.js';
import { audit, claimsFor, requireService, type Ctx } from '../context.js';
import { ApiError } from '../rest/query.js';
import { FunctionRuntime, type FunctionRow } from './runtime.js';

const NAME_RE = /^[a-z0-9][a-z0-9_-]{0,62}$/;
const SECRET_RE = /^[A-Z_][A-Z0-9_]{0,62}$/;
const HOST_RE = /^(\*\.)?[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)*$/;
const RESPONSE_HEADER_BLOCKLIST = new Set(['content-length', 'transfer-encoding', 'connection', 'keep-alive']);
const LOG_RETENTION_DAYS = 7;

/**
 * Edge Functions: deploy, manage and invoke sandboxed Deno functions.
 *   Invoke:  ANY /functions/v1/:name[/*]   (Supabase-compatible URL)
 *   Manage:  /admin/v1/functions, /admin/v1/function-secrets (service key)
 */
export function functionRoutes(app: FastifyInstance, ctx: Ctx, runtime: FunctionRuntime) {
  const { db } = ctx;
  const box = new SecretBox(ctx.cfg.jwtSecret, 'function-secret-encryption');

  const cleanup = setInterval(
    () =>
      void db
        .query(`DELETE FROM stopalava.function_logs WHERE at < now() - make_interval(days => $1)`, [LOG_RETENTION_DAYS])
        .catch(() => {}),
    3_600_000,
  );
  cleanup.unref();
  app.addHook('onClose', async () => clearInterval(cleanup));

  const getFn = async (name: string): Promise<FunctionRow | undefined> =>
    (await db.query(`SELECT * FROM stopalava.functions WHERE name = $1`, [name])).rows[0];

  const publicFn = (f: FunctionRow & Record<string, unknown>, withSource = false) => {
    const { source, ...rest } = f;
    return withSource ? f : { ...rest, size: Buffer.byteLength(source) };
  };

  // ------------------------------------------------------------------ admin

  app.get('/admin/v1/functions', async (req) => {
    await requireService(ctx, req);
    const { rows } = await db.query(`SELECT * FROM stopalava.functions ORDER BY name`);
    return { available: runtime.available, functions: rows.map((r) => publicFn(r)) };
  });

  app.get('/admin/v1/functions/:name', async (req) => {
    await requireService(ctx, req);
    const fn = await getFn((req.params as { name: string }).name);
    if (!fn) throw new ApiError(404, 'Function not found', 'function_not_found');
    return publicFn(fn as FunctionRow & Record<string, unknown>, true);
  });

  /** Deploy (create or update). Dependencies are downloaded now; invocations never touch the network directly. */
  app.put('/admin/v1/functions/:name', async (req) => {
    const admin = await requireService(ctx, req);
    const name = (req.params as { name: string }).name;
    if (!NAME_RE.test(name)) throw new ApiError(400, 'Function names: lowercase letters, digits, - and _ (max 63)');
    const b = (req.body ?? {}) as Record<string, unknown>;
    if (typeof b.source !== 'string' || !b.source.trim()) throw new ApiError(400, 'source is required');
    if (Buffer.byteLength(b.source) > 1_048_576) throw new ApiError(413, 'source exceeds 1 MB');
    const int = (v: unknown, def: number, min: number, max: number, field: string) => {
      if (v === undefined) return def;
      const n = Number(v);
      if (!Number.isInteger(n) || n < min || n > max)
        throw new ApiError(400, `${field} must be an integer ${min}–${max}`);
      return n;
    };
    let allowed: string[] | null = null;
    if (b.allowed_hosts !== undefined && b.allowed_hosts !== null) {
      if (!Array.isArray(b.allowed_hosts) || b.allowed_hosts.some((h) => typeof h !== 'string' || !HOST_RE.test(h))) {
        throw new ApiError(
          400,
          'allowed_hosts must be an array of host names (e.g. "api.stripe.com", "*.example.com")',
        );
      }
      allowed = b.allowed_hosts as string[];
    }
    const existing = await getFn(name);
    const fn = {
      name,
      source: b.source,
      hash: FunctionRuntime.hash(b.source),
      verify_jwt: b.verify_jwt === undefined ? (existing?.verify_jwt ?? true) : b.verify_jwt !== false,
      timeout_ms: int(b.timeout_ms, existing?.timeout_ms ?? 10_000, 100, 60_000, 'timeout_ms'),
      memory_mb: int(b.memory_mb, existing?.memory_mb ?? 128, 32, 1024, 'memory_mb'),
      allowed_hosts: b.allowed_hosts === undefined ? (existing?.allowed_hosts ?? null) : allowed,
      service_key: b.service_key === undefined ? (existing?.service_key ?? false) : b.service_key === true,
    };
    await runtime.prepare(fn); // fails the deploy on syntax errors or unavailable imports
    const { rows } = await db.query(
      `INSERT INTO stopalava.functions (name, source, hash, verify_jwt, timeout_ms, memory_mb, allowed_hosts, service_key)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
       ON CONFLICT (name) DO UPDATE SET source = EXCLUDED.source, hash = EXCLUDED.hash, verify_jwt = EXCLUDED.verify_jwt,
         timeout_ms = EXCLUDED.timeout_ms, memory_mb = EXCLUDED.memory_mb, allowed_hosts = EXCLUDED.allowed_hosts,
         service_key = EXCLUDED.service_key, version = stopalava.functions.version + 1, updated_at = now()
       RETURNING *`,
      [fn.name, fn.source, fn.hash, fn.verify_jwt, fn.timeout_ms, fn.memory_mb, fn.allowed_hosts, fn.service_key],
    );
    await audit(ctx, req, admin, existing ? 'function.update' : 'function.create', name, {
      version: rows[0].version,
      hash: fn.hash,
      service_key: fn.service_key,
      allowed_hosts: fn.allowed_hosts,
    });
    return publicFn(rows[0]);
  });

  app.delete('/admin/v1/functions/:name', async (req, reply) => {
    const admin = await requireService(ctx, req);
    const name = (req.params as { name: string }).name;
    const r = await db.query(`DELETE FROM stopalava.functions WHERE name = $1`, [name]);
    if (!r.rowCount) throw new ApiError(404, 'Function not found', 'function_not_found');
    await audit(ctx, req, admin, 'function.delete', name);
    return reply.code(204).send();
  });

  app.get('/admin/v1/functions/:name/logs', async (req) => {
    await requireService(ctx, req);
    const q = req.query as Record<string, string>;
    const limit = Math.min(Math.max(Number(q.limit) || 50, 1), 500);
    const { rows } = await db.query(
      `SELECT * FROM stopalava.function_logs WHERE function = $1 ORDER BY id DESC LIMIT $2`,
      [(req.params as { name: string }).name, limit],
    );
    return rows;
  });

  // Secrets: values are write-only (never returned) and encrypted at rest.
  app.get('/admin/v1/function-secrets', async (req) => {
    await requireService(ctx, req);
    return (await db.query(`SELECT name, created_at, updated_at FROM stopalava.function_secrets ORDER BY name`)).rows;
  });

  app.put('/admin/v1/function-secrets/:name', async (req) => {
    const admin = await requireService(ctx, req);
    const name = (req.params as { name: string }).name;
    if (!SECRET_RE.test(name) || /^(STOPALAVA_|DENO_)/.test(name)) {
      throw new ApiError(400, 'Secret names: A-Z, 0-9 and _; STOPALAVA_ and DENO_ prefixes are reserved');
    }
    const value = (req.body as { value?: unknown } | undefined)?.value;
    if (typeof value !== 'string' || value.length > 16_384)
      throw new ApiError(400, 'value must be a string up to 16 KB');
    await db.query(
      `INSERT INTO stopalava.function_secrets (name, value_enc) VALUES ($1, $2)
       ON CONFLICT (name) DO UPDATE SET value_enc = EXCLUDED.value_enc, updated_at = now()`,
      [name, box.seal(Buffer.from(value))],
    );
    await audit(ctx, req, admin, 'function.secret.set', name);
    return { name };
  });

  app.delete('/admin/v1/function-secrets/:name', async (req, reply) => {
    const admin = await requireService(ctx, req);
    const name = (req.params as { name: string }).name;
    const r = await db.query(`DELETE FROM stopalava.function_secrets WHERE name = $1`, [name]);
    if (!r.rowCount) throw new ApiError(404, 'Secret not found');
    await audit(ctx, req, admin, 'function.secret.delete', name);
    return reply.code(204).send();
  });

  // ------------------------------------------------------------------ invoke

  async function envFor(fn: FunctionRow): Promise<Record<string, string>> {
    const env: Record<string, string> = {
      STOPALAVA_URL: ctx.cfg.auth.externalUrl,
      STOPALAVA_ANON_KEY: await ctx.jwt.anonKey,
    };
    if (fn.service_key) env.STOPALAVA_SERVICE_ROLE_KEY = await ctx.jwt.serviceKey;
    for (const s of (await db.query(`SELECT name, value_enc FROM stopalava.function_secrets`)).rows) {
      env[s.name] = box.open(s.value_enc).toString();
    }
    return env;
  }

  async function invoke(req: FastifyRequest, reply: FastifyReply) {
    const name = (req.params as { name: string }).name;
    const fn = await getFn(name);
    if (!fn) throw new ApiError(404, `Function "${name}" not found`, 'function_not_found');
    // Like Supabase: by default a valid project key or user token is required.
    if (fn.verify_jwt) await claimsFor(ctx, req);

    const url = new URL(req.url, ctx.cfg.auth.externalUrl);
    const headers = Object.entries(req.headers).flatMap(([k, v]) =>
      (Array.isArray(v) ? v : [v ?? '']).map((x) => [k, String(x)] as [string, string]),
    );
    const body = Buffer.isBuffer(req.body) ? req.body : undefined;
    const result = await runtime.invoke(
      fn,
      { method: req.method, url: url.toString(), headers, body },
      await envFor(fn),
    );

    void db
      .query(
        `INSERT INTO stopalava.function_logs (function, version, method, path, status, duration_ms, logs, egress, error, request_id)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
        [
          fn.name,
          fn.version,
          req.method,
          url.pathname.slice(0, 500),
          result.status,
          result.durationMs,
          JSON.stringify(result.logs),
          JSON.stringify(result.egress),
          result.error ?? null,
          req.id,
        ],
      )
      .catch((e) => ctx.log.warn({ err: e }, 'failed to write function log'));

    if (result.error) {
      return reply.code(result.status).send({ error: 'function_error', message: result.error, request_id: req.id });
    }
    for (const [k, v] of result.headers) if (!RESPONSE_HEADER_BLOCKLIST.has(k.toLowerCase())) reply.header(k, v);
    reply.header('x-stopalava-function-version', String(fn.version));
    return reply.code(result.status).send(result.body);
  }

  // Raw request bodies of any type are passed through to the function.
  void app.register(async (scope) => {
    scope.removeAllContentTypeParsers();
    scope.addContentTypeParser('*', { parseAs: 'buffer', bodyLimit: 2 * 1024 * 1024 }, (_req, body, done) =>
      done(null, body),
    );
    for (const url of ['/functions/v1/:name', '/functions/v1/:name/*']) {
      scope.route({ method: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE'], url, handler: invoke });
    }
  });
}
