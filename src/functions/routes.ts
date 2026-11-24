import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { SecretBox } from '../auth/mfa.js';
import { audit, claimsFor, requireService, type Ctx } from '../context.js';
import { ApiError } from '../rest/query.js';
import { nextRun, parseCron } from './cron.js';
import { FunctionRuntime, type FunctionRow, type InvokeOutcome } from './runtime.js';
import { FunctionScheduler, type ScheduleRow } from './scheduler.js';

const NAME_RE = /^[a-z0-9][a-z0-9_-]{0,62}$/;
const SECRET_RE = /^[A-Z_][A-Z0-9_]{0,62}$/;
const HOST_RE = /^(\*\.)?[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)*$/;
const RESPONSE_HEADER_BLOCKLIST = new Set(['content-length', 'transfer-encoding', 'connection', 'keep-alive']);
const LOG_RETENTION_DAYS = 7;

/**
 * Edge Functions: deploy, manage and invoke sandboxed Deno functions.
 *   Invoke:  ANY /functions/v1/:name[/*]   (Supabase-compatible URL)
 *   Manage:  /admin/v1/functions, /admin/v1/function-secrets, schedules (service key)
 * Returns the scheduler (not started) so the server can start and stop it.
 */
export function functionRoutes(app: FastifyInstance, ctx: Ctx, runtime: FunctionRuntime): FunctionScheduler {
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
    const warm = runtime.warmStats();
    return {
      available: runtime.available,
      functions: rows.map((r) => ({ ...publicFn(r), warm_now: warm[r.name] ?? 0 })),
    };
  });

  app.get('/admin/v1/functions/:name', async (req) => {
    await requireService(ctx, req);
    const fn = await getFn((req.params as { name: string }).name);
    if (!fn) throw new ApiError(404, 'Function not found', 'function_not_found');
    return publicFn(fn as FunctionRow & Record<string, unknown>, true);
  });

  // ------------------------------------------------------------------ version history (design 11)

  /** Every deploy on record (newest 50), without sources. */
  app.get('/admin/v1/functions/:name/versions', async (req) => {
    await requireService(ctx, req);
    const name = (req.params as { name: string }).name;
    const fn = await getFn(name);
    if (!fn) throw new ApiError(404, 'Function not found', 'function_not_found');
    const { rows } = await db.query(
      `SELECT version, hash, settings, deployed_at, octet_length(source) AS bytes
         FROM stopalava.function_versions WHERE function = $1 ORDER BY version DESC`,
      [name],
    );
    return rows.map((r) => ({ ...r, current: r.version === fn.version }));
  });

  app.get('/admin/v1/functions/:name/versions/:version', async (req) => {
    await requireService(ctx, req);
    const { name, version } = req.params as { name: string; version: string };
    const { rows } = await db.query(
      `SELECT version, hash, settings, deployed_at, source FROM stopalava.function_versions WHERE function = $1 AND version = $2`,
      [name, Number(version) || 0],
    );
    if (!rows[0]) throw new ApiError(404, 'No such version', 'version_not_found');
    return rows[0];
  });

  /**
   * Roll back: redeploy an earlier version's source and settings. It goes through the normal deploy
   * (checked and prepared like any other) and becomes a new version, so history is never rewritten.
   */
  app.post('/admin/v1/functions/:name/versions/:version/rollback', async (req) => {
    const admin = await requireService(ctx, req);
    const { name, version } = req.params as { name: string; version: string };
    const { rows } = await db.query(
      `SELECT source, settings FROM stopalava.function_versions WHERE function = $1 AND version = $2`,
      [name, Number(version) || 0],
    );
    if (!rows[0]) throw new ApiError(404, 'No such version', 'version_not_found');
    const res = await app.inject({
      method: 'PUT',
      url: `/admin/v1/functions/${encodeURIComponent(name)}`,
      headers: {
        ...(req.headers.authorization && { authorization: req.headers.authorization }),
        ...(req.headers.apikey && { apikey: req.headers.apikey as string }),
        'content-type': 'application/json',
      },
      remoteAddress: req.ip,
      payload: { source: rows[0].source, ...rows[0].settings },
    });
    if (res.statusCode !== 200) {
      const err = res.json() as { message?: string; code?: string };
      throw new ApiError(res.statusCode, err.message ?? 'Rollback failed', err.code);
    }
    const deployed = res.json() as { version: number };
    await audit(ctx, req, admin, 'function.rollback', name, {
      to_version: Number(version),
      new_version: deployed.version,
    });
    return { ...deployed, rolled_back_to: Number(version) };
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
      timeout_ms: int(b.timeout_ms, existing?.timeout_ms ?? 10_000, 100, 150_000, 'timeout_ms'),
      memory_mb: int(b.memory_mb, existing?.memory_mb ?? 128, 32, 1024, 'memory_mb'),
      allowed_hosts: b.allowed_hosts === undefined ? (existing?.allowed_hosts ?? null) : allowed,
      service_key: b.service_key === undefined ? (existing?.service_key ?? false) : b.service_key === true,
      warm_instances: int(b.warm_instances, existing?.warm_instances ?? 0, 0, 10, 'warm_instances'),
    };
    await runtime.prepare(fn); // fails the deploy on syntax errors or unavailable imports
    const { rows } = await db.query(
      `INSERT INTO stopalava.functions (name, source, hash, verify_jwt, timeout_ms, memory_mb, allowed_hosts, service_key, warm_instances)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
       ON CONFLICT (name) DO UPDATE SET source = EXCLUDED.source, hash = EXCLUDED.hash, verify_jwt = EXCLUDED.verify_jwt,
         timeout_ms = EXCLUDED.timeout_ms, memory_mb = EXCLUDED.memory_mb, allowed_hosts = EXCLUDED.allowed_hosts,
         service_key = EXCLUDED.service_key, warm_instances = EXCLUDED.warm_instances,
         version = stopalava.functions.version + 1, updated_at = now()
       RETURNING *`,
      [
        fn.name,
        fn.source,
        fn.hash,
        fn.verify_jwt,
        fn.timeout_ms,
        fn.memory_mb,
        fn.allowed_hosts,
        fn.service_key,
        fn.warm_instances,
      ],
    );
    runtime.evict(name);
    await audit(ctx, req, admin, existing ? 'function.update' : 'function.create', name, {
      version: rows[0].version,
      hash: fn.hash,
      service_key: fn.service_key,
      allowed_hosts: fn.allowed_hosts,
      warm_instances: fn.warm_instances,
    });
    return publicFn(rows[0]);
  });

  app.delete('/admin/v1/functions/:name', async (req, reply) => {
    const admin = await requireService(ctx, req);
    const name = (req.params as { name: string }).name;
    const r = await db.query(`DELETE FROM stopalava.functions WHERE name = $1`, [name]);
    if (!r.rowCount) throw new ApiError(404, 'Function not found', 'function_not_found');
    runtime.evict(name);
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
    runtime.evict(); // warm processes hold the old values
    await audit(ctx, req, admin, 'function.secret.set', name);
    return { name };
  });

  app.delete('/admin/v1/function-secrets/:name', async (req, reply) => {
    const admin = await requireService(ctx, req);
    const name = (req.params as { name: string }).name;
    const r = await db.query(`DELETE FROM stopalava.function_secrets WHERE name = $1`, [name]);
    if (!r.rowCount) throw new ApiError(404, 'Secret not found');
    runtime.evict();
    await audit(ctx, req, admin, 'function.secret.delete', name);
    return reply.code(204).send();
  });

  // ------------------------------------------------------------------ schedules

  const scheduleBody = (b: Record<string, unknown>, existing?: Record<string, unknown>) => {
    const out: Record<string, unknown> = {};
    if (!existing || b.name !== undefined) {
      if (typeof b.name !== 'string' || !NAME_RE.test(b.name))
        throw new ApiError(400, 'name: lowercase letters, digits, - and _ (max 63)');
      out.name = b.name;
    }
    if (!existing || b.cron !== undefined) {
      if (typeof b.cron !== 'string' || b.cron.length > 200) throw new ApiError(400, 'cron is required');
      try {
        out.next_run_at = nextRun(parseCron(b.cron), new Date());
      } catch (e) {
        throw new ApiError(400, `Invalid cron expression: ${(e as Error).message}`, 'invalid_cron');
      }
      out.cron = b.cron.trim();
    }
    if (b.method !== undefined) {
      const m = String(b.method).toUpperCase();
      if (!['GET', 'POST', 'PUT', 'PATCH', 'DELETE'].includes(m)) throw new ApiError(400, 'Unsupported method');
      out.method = m;
    }
    if (b.body !== undefined) {
      if (JSON.stringify(b.body).length > 65_536) throw new ApiError(400, 'body exceeds 64 KB');
      out.body = JSON.stringify(b.body);
    }
    if (b.enabled !== undefined) out.enabled = b.enabled !== false;
    return out;
  };

  app.get('/admin/v1/functions/:name/schedules', async (req) => {
    await requireService(ctx, req);
    return (
      await db.query(`SELECT * FROM stopalava.function_schedules WHERE function = $1 ORDER BY name`, [
        (req.params as { name: string }).name,
      ])
    ).rows;
  });

  app.post('/admin/v1/functions/:name/schedules', async (req, reply) => {
    const admin = await requireService(ctx, req);
    const fnName = (req.params as { name: string }).name;
    if (!(await getFn(fnName))) throw new ApiError(404, 'Function not found', 'function_not_found');
    const v = scheduleBody((req.body ?? {}) as Record<string, unknown>);
    try {
      const { rows } = await db.query(
        `INSERT INTO stopalava.function_schedules (function, name, cron, method, body, enabled, next_run_at)
         VALUES ($1, $2, $3, coalesce($4, 'POST'), $5::jsonb, coalesce($6, true), $7) RETURNING *`,
        [fnName, v.name, v.cron, v.method ?? null, v.body ?? null, v.enabled ?? null, v.next_run_at],
      );
      await audit(ctx, req, admin, 'function.schedule.create', `${fnName}/${String(v.name)}`, { cron: v.cron });
      return reply.code(201).send(rows[0]);
    } catch (e) {
      if ((e as { code?: string }).code === '23505')
        throw new ApiError(409, 'A schedule with this name already exists', 'conflict');
      throw e;
    }
  });

  const getSchedule = async (id: string) => {
    if (!/^[0-9a-f-]{36}$/i.test(id)) throw new ApiError(404, 'Schedule not found');
    const row = (await db.query(`SELECT * FROM stopalava.function_schedules WHERE id = $1`, [id])).rows[0];
    if (!row) throw new ApiError(404, 'Schedule not found');
    return row;
  };

  app.patch('/admin/v1/function-schedules/:id', async (req) => {
    const admin = await requireService(ctx, req);
    const existing = await getSchedule((req.params as { id: string }).id);
    const v = scheduleBody((req.body ?? {}) as Record<string, unknown>, existing);
    const cols = Object.keys(v);
    if (!cols.length) return existing;
    const { rows } = await db.query(
      `UPDATE stopalava.function_schedules
          SET ${cols.map((c, i) => `${c} = $${i + 2}${c === 'body' ? '::jsonb' : ''}`).join(', ')}, updated_at = now()
        WHERE id = $1 RETURNING *`,
      [existing.id, ...cols.map((c) => v[c])],
    );
    await audit(ctx, req, admin, 'function.schedule.update', `${existing.function}/${existing.name}`, {
      changed: cols.filter((c) => c !== 'next_run_at'),
    });
    return rows[0];
  });

  app.delete('/admin/v1/function-schedules/:id', async (req, reply) => {
    const admin = await requireService(ctx, req);
    const existing = await getSchedule((req.params as { id: string }).id);
    await db.query(`DELETE FROM stopalava.function_schedules WHERE id = $1`, [existing.id]);
    await audit(ctx, req, admin, 'function.schedule.delete', `${existing.function}/${existing.name}`);
    return reply.code(204).send();
  });

  /** Run a schedule now (does not move its next run). */
  app.post('/admin/v1/function-schedules/:id/run', async (req) => {
    const admin = await requireService(ctx, req);
    const s = await getSchedule((req.params as { id: string }).id);
    await audit(ctx, req, admin, 'function.schedule.run', `${s.function}/${s.name}`);
    const r = await runSchedule(s, req.id);
    await db.query(
      `UPDATE stopalava.function_schedules SET last_run_at = now(), last_status = $2, last_error = $3 WHERE id = $1`,
      [s.id, r.status, r.error ?? null],
    );
    return r;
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

  function writeLog(
    fn: FunctionRow,
    entry: {
      method: string;
      path: string;
      status: number;
      trigger: string;
      requestId: string;
      trace?: { traceId: string; spanId: string; parentId: string | null; start: number };
    },
    o: InvokeOutcome,
  ) {
    const failed = !!o.error || entry.status >= 500;
    ctx.telemetry?.log({
      service: 'functions',
      level: failed ? 'error' : 'info',
      event: 'function.invoke',
      request_id: entry.requestId,
      trace_id: entry.trace?.traceId ?? null,
      method: entry.method,
      path: entry.path.slice(0, 500),
      status: entry.status,
      duration_ms: o.durationMs,
      message: o.error ? `${fn.name}: ${o.error}` : fn.name,
      data: {
        function: fn.name,
        version: fn.version,
        trigger: entry.trigger,
        cold_start: !o.warm,
        logs: o.logs.length,
        egress: o.egress.length,
      },
    });
    if (entry.trace)
      ctx.telemetry?.addDetachedSpan(entry.trace.traceId, {
        span_id: entry.trace.spanId,
        parent_id: entry.trace.parentId,
        name: `function ${fn.name}`,
        service: 'functions',
        start: entry.trace.start,
        duration_ms: o.durationMs,
        status: failed ? 'error' : 'ok',
        attrs: {
          version: fn.version,
          status: entry.status,
          cold_start: !o.warm,
          ...(o.error ? { error: o.error } : {}),
          egress: o.egress.slice(0, 20),
        },
      });
    void db
      .query(
        `INSERT INTO stopalava.function_logs
           (function, version, method, path, status, duration_ms, logs, egress, error, request_id, trigger, cold_start, trace_id)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13)`,
        [
          fn.name,
          fn.version,
          entry.method,
          entry.path.slice(0, 500),
          entry.status,
          o.durationMs,
          JSON.stringify(o.logs),
          JSON.stringify(o.egress),
          o.error ?? null,
          entry.requestId,
          entry.trigger,
          !o.warm,
          entry.trace?.traceId ?? null,
        ],
      )
      .catch((e) => ctx.log.warn({ err: e }, 'failed to write function log'));
  }

  async function runSchedule(s: ScheduleRow, requestId: string): Promise<{ status: number; error?: string }> {
    const fn = await getFn(s.function);
    if (!fn) return { status: 404, error: 'Function not found' };
    const url = new URL(`/functions/v1/${encodeURIComponent(fn.name)}`, ctx.cfg.auth.externalUrl);
    const hasBody = s.body !== null && s.body !== undefined && s.method !== 'GET';
    const r = await runtime.invokeBuffered(
      fn,
      {
        method: s.method,
        url: url.toString(),
        headers: [
          ['user-agent', 'Stopalava-Scheduler'],
          ['x-stopalava-schedule', s.name],
          ...(hasBody ? ([['content-type', 'application/json']] as [string, string][]) : []),
        ],
        body: hasBody ? Buffer.from(JSON.stringify(s.body)) : undefined,
      },
      await envFor(fn),
    );
    writeLog(fn, { method: s.method, path: url.pathname, status: r.status, trigger: 'schedule', requestId }, r.outcome);
    return { status: r.status, ...(r.outcome.error && { error: r.outcome.error }) };
  }

  async function invoke(req: FastifyRequest, reply: FastifyReply) {
    const name = (req.params as { name: string }).name;
    const fn = await getFn(name);
    if (!fn) throw new ApiError(404, `Function "${name}" not found`, 'function_not_found');
    // Like Supabase: by default a valid project key or user token is required.
    if (fn.verify_jwt) await claimsFor(ctx, req);

    const url = new URL(req.url, ctx.cfg.auth.externalUrl);
    const headers = Object.entries(req.headers).flatMap(([k, v]) =>
      // x-stopalava-* headers are set by the platform (e.g. x-stopalava-schedule); callers can't forge them.
      // An admin access token never reaches function code: the function sees an anonymous request.
      k.startsWith('x-stopalava-') || ((k === 'authorization' || k === 'apikey') && req.adminActor)
        ? []
        : (Array.isArray(v) ? v : [v ?? '']).map((x) => [k, String(x)] as [string, string]),
    );
    // The function continues this request's trace (W3C traceparent) from its own span.
    const trace = ctx.telemetry?.current();
    const spanId = ctx.telemetry?.newSpanId();
    const traceparent = spanId ? ctx.telemetry?.childTraceparent(spanId) : undefined;
    if (traceparent) {
      for (let i = headers.length - 1; i >= 0; i--) if (headers[i][0] === 'traceparent') headers.splice(i, 1);
      headers.push(['traceparent', traceparent]);
    }
    const started = performance.now();
    const body = Buffer.isBuffer(req.body) ? req.body : undefined;
    const result = await runtime.invoke(
      fn,
      { method: req.method, url: url.toString(), headers, body },
      await envFor(fn),
    );
    void result.done.then((o) =>
      writeLog(
        fn,
        {
          method: req.method,
          path: url.pathname,
          status: result.status,
          trigger: 'http',
          requestId: req.id,
          trace:
            trace && spanId ? { traceId: trace.traceId, spanId, parentId: trace.spanId, start: started } : undefined,
        },
        o,
      ),
    );

    if (result.error) {
      return reply.code(result.status).send({ error: 'function_error', message: result.error, request_id: req.id });
    }
    for (const [k, v] of result.headers) if (!RESPONSE_HEADER_BLOCKLIST.has(k.toLowerCase())) reply.header(k, v);
    reply.header('x-stopalava-function-version', String(fn.version));
    // Streamed: each chunk goes to the client as soon as the function writes it.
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

  return new FunctionScheduler(ctx, (s) => runSchedule(s, `schedule-${s.id}`));
}
