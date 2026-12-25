import { randomBytes } from 'node:crypto';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { WebSocket } from 'ws';
import { isAdminToken } from '../admin/access.js';
import { audit, claimsFor, requireService, type Ctx } from '../context.js';
import { ApiError } from '../rest/query.js';
import { parseRange } from '../observability/analytics.js';
import { nextRun, parseCron } from './cron.js';
import {
  CPU_LIMIT_STATUS,
  FunctionRuntime,
  WS_MAX_MESSAGE,
  egressPolicy,
  type FunctionRow,
  type FunctionSocket,
  type InvokeOutcome,
} from './runtime.js';
import { FunctionSecretBox } from './secret-key.js';
import { retryFields } from './retry.js';
import { FunctionScheduler, type ScheduleRow } from './scheduler.js';

const NAME_RE = /^[a-z0-9][a-z0-9_-]{0,62}$/;
const SECRET_RE = /^[A-Z_][A-Z0-9_]{0,62}$/;
const HOST_RE = /^(\*\.)?[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)*$/;
const RESPONSE_HEADER_BLOCKLIST = new Set(['content-length', 'transfer-encoding', 'connection', 'keep-alive']);
const LOG_RETENTION_DAYS = 7;

/** Validate a deploy (or preview) request; settings not given keep the current function's. */
export function parseFunctionDeploy(name: string, b: Record<string, unknown>, existing: FunctionRow | undefined) {
  if (typeof b.source !== 'string' || !b.source.trim()) throw new ApiError(400, 'source is required');
  if (Buffer.byteLength(b.source) > 1_048_576) throw new ApiError(413, 'source exceeds 1 MB');
  if (b.lockfile !== undefined && b.lockfile !== null) {
    if (typeof b.lockfile !== 'string' || b.lockfile.length > 1_048_576)
      throw new ApiError(400, 'lockfile must be the text of a deno.lock file (up to 1 MB)');
    try {
      JSON.parse(b.lockfile);
    } catch {
      throw new ApiError(400, 'lockfile is not valid JSON');
    }
  }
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
      throw new ApiError(400, 'allowed_hosts must be an array of host names (e.g. "api.stripe.com", "*.example.com")');
    }
    allowed = b.allowed_hosts as string[];
  }
  // The outbound policy, explicit: the project default, none (only this project's API), or an allow-list.
  let allowedHosts = b.allowed_hosts === undefined ? (existing?.allowed_hosts ?? null) : allowed;
  if (b.egress !== undefined) {
    if (b.egress === 'default' || b.egress === 'none') {
      if (allowed?.length)
        throw new ApiError(400, `allowed_hosts must be empty with egress "${b.egress}"`, 'invalid_egress');
      allowedHosts = b.egress === 'none' ? [] : null;
    } else if (b.egress === 'allow_list') {
      if (!allowed?.length)
        throw new ApiError(400, 'egress "allow_list" needs at least one host in allowed_hosts', 'invalid_egress');
      allowedHosts = allowed;
    } else throw new ApiError(400, 'egress must be default, none or allow_list', 'invalid_egress');
  }
  const optInt = (v: unknown, def: number | null, min: number, max: number, field: string) =>
    v === null ? null : int(v, def as number, min, max, field);
  return {
    name,
    source: b.source,
    hash: FunctionRuntime.hash(b.source),
    verify_jwt: b.verify_jwt === undefined ? (existing?.verify_jwt ?? true) : b.verify_jwt !== false,
    timeout_ms: int(b.timeout_ms, existing?.timeout_ms ?? 10_000, 100, 150_000, 'timeout_ms'),
    memory_mb: int(b.memory_mb, existing?.memory_mb ?? 128, 32, 1024, 'memory_mb'),
    allowed_hosts: allowedHosts,
    service_key: b.service_key === undefined ? (existing?.service_key ?? false) : b.service_key === true,
    warm_instances: int(b.warm_instances, existing?.warm_instances ?? 0, 0, 10, 'warm_instances'),
    cpu_ms: optInt(b.cpu_ms, existing?.cpu_ms ?? null, 10, 150_000, 'cpu_ms'),
    cpu_ms_per_minute: optInt(
      b.cpu_ms_per_minute,
      existing?.cpu_ms_per_minute ?? null,
      0,
      3_600_000,
      'cpu_ms_per_minute',
    ),
    lockfile: typeof b.lockfile === 'string' ? b.lockfile : null,
  };
}

/**
 * Edge Functions: deploy, manage and invoke sandboxed Deno functions.
 *   Invoke:  ANY /functions/v1/:name[/*]   (Supabase-compatible URL)
 *   Manage:  /admin/v1/functions, /admin/v1/function-secrets, schedules (service key)
 * Returns the scheduler (not started) so the server can start and stop it.
 */
/**
 * Code that runs with the service key can do anything the service key can, so deploying it (a new
 * deploy, new code for such a function, a rollback, a preview or its promotion) needs
 * functions:privileged, which only owners and admins have (M1.13, D-4). A raw service_role JWT has
 * no admin actor: it is the service key itself.
 */
function requirePrivileged(req: import('fastify').FastifyRequest, fn: { service_key: boolean }) {
  if (fn.service_key && req.adminActor && !req.adminActor.permissions.has('functions:privileged'))
    throw new ApiError(
      403,
      'Functions that run with the service key need the functions:privileged permission (owners and admins)',
      'insufficient_permission',
    );
}

export function functionRoutes(
  app: FastifyInstance,
  ctx: Ctx,
  runtime: FunctionRuntime,
  /** This server's node id (src/coordination.ts): recorded with each invocation. */
  nodeId?: string,
): FunctionScheduler {
  const { db } = ctx;
  const box = new FunctionSecretBox(ctx.cfg);

  const cleanup = setInterval(
    () =>
      void db
        .query(`DELETE FROM bauta.function_logs WHERE at < now() - make_interval(days => $1)`, [LOG_RETENTION_DAYS])
        .catch(() => {}),
    3_600_000,
  );
  cleanup.unref();
  app.addHook('onClose', async () => clearInterval(cleanup));

  const getFn = async (name: string): Promise<FunctionRow | undefined> =>
    (await db.query(`SELECT * FROM bauta.functions WHERE name = $1`, [name])).rows[0];

  const publicFn = (f: FunctionRow & Record<string, unknown>, withSource = false) => {
    const { source, lockfile, ...rest } = f;
    const dependencies = FunctionRuntime.dependencies(lockfile).length;
    const limits = {
      egress: egressPolicy(f.allowed_hosts),
      /** What the project default allows (FUNCTIONS_DEFAULT_OUTBOUND): any public host, or none. */
      default_outbound: ctx.cfg.functions.defaultOutbound,
      // What applies now: the function's own limit or the server default.
      effective_cpu_ms: f.cpu_ms ?? ctx.cfg.functions.cpuMs,
      effective_cpu_ms_per_minute: f.cpu_ms_per_minute ?? ctx.cfg.functions.cpuMsPerMinute,
      cpu_used_this_minute_ms: runtime.cpuStats()[f.name]?.used_ms ?? 0,
    };
    return withSource
      ? { ...f, dependencies, ...limits }
      : { ...rest, size: Buffer.byteLength(source), dependencies, ...limits };
  };

  // ------------------------------------------------------------------ admin

  app.get('/admin/v1/functions', async (req) => {
    await requireService(ctx, req);
    const { rows } = await db.query(`SELECT * FROM bauta.functions ORDER BY name`);
    const warm = runtime.warmStats();
    return {
      available: runtime.available,
      sandbox: runtime.sandbox.state,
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
         FROM bauta.function_versions WHERE function = $1 ORDER BY version DESC`,
      [name],
    );
    return rows.map((r) => ({ ...r, current: r.version === fn.version }));
  });

  app.get('/admin/v1/functions/:name/versions/:version', async (req) => {
    await requireService(ctx, req);
    const { name, version } = req.params as { name: string; version: string };
    const { rows } = await db.query(
      `SELECT version, hash, settings, deployed_at, source FROM bauta.function_versions WHERE function = $1 AND version = $2`,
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
      `SELECT source, settings, lockfile FROM bauta.function_versions WHERE function = $1 AND version = $2`,
      [name, Number(version) || 0],
    );
    if (!rows[0]) throw new ApiError(404, 'No such version', 'version_not_found');
    // The same dependencies as that version, frozen to its lockfile: a rollback is reproducible.
    const res = await app.inject({
      method: 'PUT',
      url: `/admin/v1/functions/${encodeURIComponent(name)}`,
      headers: {
        ...(req.headers.authorization && { authorization: req.headers.authorization }),
        ...(req.headers.apikey && { apikey: req.headers.apikey as string }),
        'content-type': 'application/json',
      },
      remoteAddress: req.ip,
      payload: { source: rows[0].source, ...rows[0].settings, lockfile: rows[0].lockfile },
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

  app.put('/admin/v1/functions/:name', async (req) => {
    const admin = await requireService(ctx, req);
    const name = (req.params as { name: string }).name;
    if (!NAME_RE.test(name)) throw new ApiError(400, 'Function names: lowercase letters, digits, - and _ (max 63)');
    const b = (req.body ?? {}) as Record<string, unknown>;
    const existing = await getFn(name);
    const fn = parseFunctionDeploy(name, b, existing);
    requirePrivileged(req, fn);
    // Fails the deploy on syntax errors, unavailable imports, or dependencies that don't match a lockfile.
    const lockfile = await runtime.prepare(fn);
    const { rows } = await db.query(
      `INSERT INTO bauta.functions (name, source, hash, verify_jwt, timeout_ms, memory_mb, allowed_hosts, service_key, warm_instances,
                                    lockfile, cpu_ms, cpu_ms_per_minute)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)
       ON CONFLICT (name) DO UPDATE SET source = EXCLUDED.source, hash = EXCLUDED.hash, verify_jwt = EXCLUDED.verify_jwt,
         timeout_ms = EXCLUDED.timeout_ms, memory_mb = EXCLUDED.memory_mb, allowed_hosts = EXCLUDED.allowed_hosts,
         service_key = EXCLUDED.service_key, warm_instances = EXCLUDED.warm_instances, lockfile = EXCLUDED.lockfile,
         cpu_ms = EXCLUDED.cpu_ms, cpu_ms_per_minute = EXCLUDED.cpu_ms_per_minute,
         version = bauta.functions.version + 1, updated_at = now()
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
        lockfile,
        fn.cpu_ms,
        fn.cpu_ms_per_minute,
      ],
    );
    runtime.evict(name);
    await audit(ctx, req, admin, existing ? 'function.update' : 'function.create', name, {
      version: rows[0].version,
      hash: fn.hash,
      service_key: fn.service_key,
      allowed_hosts: fn.allowed_hosts,
      egress: egressPolicy(fn.allowed_hosts),
      cpu_ms: fn.cpu_ms,
      cpu_ms_per_minute: fn.cpu_ms_per_minute,
      warm_instances: fn.warm_instances,
      dependencies: FunctionRuntime.dependencies(lockfile).length,
    });
    return publicFn(rows[0]);
  });

  app.delete('/admin/v1/functions/:name', async (req, reply) => {
    const admin = await requireService(ctx, req);
    const name = (req.params as { name: string }).name;
    const r = await db.query(`DELETE FROM bauta.functions WHERE name = $1`, [name]);
    if (!r.rowCount) throw new ApiError(404, 'Function not found', 'function_not_found');
    runtime.evict(name);
    await audit(ctx, req, admin, 'function.delete', name);
    return reply.code(204).send();
  });

  /** One function over time: invocations, errors, latency, cold starts and WebSocket sessions. */
  app.get('/admin/v1/functions/:name/stats', async (req) => {
    await requireService(ctx, req);
    const name = (req.params as { name: string }).name;
    if (!(await getFn(name))) throw new ApiError(404, 'Function not found', 'function_not_found');
    const r = parseRange(req.query as Record<string, unknown>);
    // ?node=: one server only (the self-hosted counterpart of a region filter).
    const node = (req.query as { node?: string }).node || null;
    const [totals, series, statuses, nodes] = await Promise.all([
      db.query(
        `SELECT count(*)::int AS invocations,
                count(*) FILTER (WHERE status >= 500 OR error IS NOT NULL)::int AS errors,
                count(*) FILTER (WHERE status BETWEEN 400 AND 499)::int AS client_errors,
                count(*) FILTER (WHERE cold_start)::int AS cold_starts,
                count(*) FILTER (WHERE status = 101)::int AS websockets,
                round(percentile_cont(0.5) WITHIN GROUP (ORDER BY duration_ms) FILTER (WHERE status <> 101)::numeric, 1) AS p50_ms,
                round(percentile_cont(0.95) WITHIN GROUP (ORDER BY duration_ms) FILTER (WHERE status <> 101)::numeric, 1) AS p95_ms,
                max(duration_ms) FILTER (WHERE status <> 101) AS max_ms,
                coalesce(sum(cpu_ms), 0)::bigint AS cpu_ms,
                round(percentile_cont(0.95) WITHIN GROUP (ORDER BY cpu_ms) FILTER (WHERE status <> 101)::numeric, 1) AS p95_cpu_ms,
                count(*) FILTER (WHERE status = ${CPU_LIMIT_STATUS} OR error LIKE 'CPU %')::int AS cpu_limited,
                -- Memory per invocation, and cold against warm (M3.5).
                round(avg(memory_kb))::int AS avg_memory_kb, max(memory_kb) AS max_memory_kb,
                round(percentile_cont(0.95) WITHIN GROUP (ORDER BY duration_ms) FILTER (WHERE cold_start AND status <> 101)::numeric, 1) AS p95_cold_ms,
                round(percentile_cont(0.95) WITHIN GROUP (ORDER BY duration_ms) FILTER (WHERE NOT cold_start AND status <> 101)::numeric, 1) AS p95_warm_ms,
                round(avg(duration_ms) FILTER (WHERE cold_start AND status <> 101)::numeric, 1) AS avg_cold_ms,
                round(avg(duration_ms) FILTER (WHERE NOT cold_start AND status <> 101)::numeric, 1) AS avg_warm_ms
           FROM bauta.function_logs WHERE function = $1 AND at >= $2 AND at < $3 AND ($4::text IS NULL OR node = $4)`,
        [name, r.from, r.to, node],
      ),
      db.query(
        `SELECT to_timestamp(floor(extract(epoch FROM at) / $4) * $4) AS t, count(*)::int AS invocations,
                count(*) FILTER (WHERE status >= 500 OR error IS NOT NULL)::int AS errors,
                count(*) FILTER (WHERE cold_start)::int AS cold_starts,
                round(percentile_cont(0.95) WITHIN GROUP (ORDER BY duration_ms) FILTER (WHERE status <> 101)::numeric, 1) AS p95_ms,
                coalesce(sum(cpu_ms), 0)::bigint AS cpu_ms, max(memory_kb) AS max_memory_kb
           FROM bauta.function_logs WHERE function = $1 AND at >= $2 AND at < $3 AND ($5::text IS NULL OR node = $5)
          GROUP BY 1 ORDER BY 1`,
        [name, r.from, r.to, r.step, node],
      ),
      db.query(
        `SELECT status, count(*)::int AS count FROM bauta.function_logs
          WHERE function = $1 AND at >= $2 AND at < $3 AND ($4::text IS NULL OR node = $4) GROUP BY 1 ORDER BY 2 DESC`,
        [name, r.from, r.to, node],
      ),
      // The servers that ran it in the range: Studio offers a server filter when there are several.
      db.query(
        `SELECT node, count(*)::int AS invocations,
                count(*) FILTER (WHERE status >= 500 OR error IS NOT NULL)::int AS errors
           FROM bauta.function_logs WHERE function = $1 AND at >= $2 AND at < $3 AND node IS NOT NULL
          GROUP BY 1 ORDER BY 2 DESC, 1`,
        [name, r.from, r.to],
      ),
    ]);
    // Every step of the range, so charts show quiet periods as zero instead of skipping them.
    const byT = new Map(series.rows.map((x) => [new Date(x.t).getTime(), x]));
    const points = [];
    const stepMs = r.step * 1000;
    for (let t = Math.floor(r.from.getTime() / stepMs) * stepMs; t < r.to.getTime(); t += stepMs) {
      const x = byT.get(t);
      points.push({
        t: new Date(t).toISOString(),
        invocations: x?.invocations ?? 0,
        errors: x?.errors ?? 0,
        cold_starts: x?.cold_starts ?? 0,
        p95_ms: x?.p95_ms === null || x?.p95_ms === undefined ? null : Number(x.p95_ms),
        cpu_ms: Number(x?.cpu_ms ?? 0),
        max_memory_kb: x?.max_memory_kb ?? null,
      });
    }
    const t = totals.rows[0];
    return {
      range: { from: r.from, to: r.to, step: r.step },
      totals: {
        ...t,
        p50_ms: t.p50_ms === null ? null : Number(t.p50_ms),
        p95_ms: t.p95_ms === null ? null : Number(t.p95_ms),
        cpu_ms: Number(t.cpu_ms),
        p95_cpu_ms: t.p95_cpu_ms === null ? null : Number(t.p95_cpu_ms),
        ...Object.fromEntries(
          ['p95_cold_ms', 'p95_warm_ms', 'avg_cold_ms', 'avg_warm_ms'].map((k) => [
            k,
            t[k] === null ? null : Number(t[k]),
          ]),
        ),
      },
      series: points,
      statuses: statuses.rows,
      node,
      nodes: nodes.rows,
    };
  });

  // Invocation history: filter by time, status class or code, trigger, version and text (path,
  // error, request id, console output), newest first; page with before_id (the last id you saw).
  app.get('/admin/v1/functions/:name/logs', async (req, reply) => {
    await requireService(ctx, req);
    const q = req.query as Record<string, string | undefined>;
    const limit = Math.min(Math.max(Number(q.limit) || 50, 1), 500);
    const where = ['function = $1'];
    const args: unknown[] = [(req.params as { name: string }).name];
    const add = (sql: string, v: unknown) => {
      args.push(v);
      where.push(sql.replaceAll('?', `$${args.length}`));
    };
    const time = (k: 'since' | 'until') => {
      const v = q[k];
      if (!v) return;
      const t = new Date(v);
      if (Number.isNaN(t.getTime())) throw new ApiError(400, `${k} is not a date`, 'invalid_time');
      add(k === 'since' ? 'at >= ?::timestamptz' : 'at < ?::timestamptz', t.toISOString());
    };
    time('since');
    time('until');
    if (q.status) {
      const s = q.status.toLowerCase();
      if (/^[1-5]xx$/.test(s)) add('status / 100 = ?::int', Number(s[0]));
      else if (s === 'error') where.push('(status >= 500 OR error IS NOT NULL)');
      else if (/^\d{3}$/.test(s)) add('status = ?::int', Number(s));
      else throw new ApiError(400, 'status is 2xx, 3xx, 4xx, 5xx, error or a status code', 'invalid_status');
    }
    if (q.trigger) add(`coalesce(trigger, 'http') = ?`, q.trigger);
    if (q.node) add('node = ?', q.node);
    if (q.version) {
      if (!/^\d+$/.test(q.version)) throw new ApiError(400, 'version is a number', 'invalid_version');
      add('version = ?::int', Number(q.version));
    }
    if (q.q) {
      const like = `%${q.q.replace(/[\\%_]/g, (c) => '\\' + c)}%`;
      add(
        `(path ILIKE ? OR coalesce(error, '') ILIKE ? OR coalesce(request_id, '') ILIKE ? OR logs::text ILIKE ?)`,
        like,
      );
    }
    if (q.before_id) {
      if (!/^\d+$/.test(q.before_id)) throw new ApiError(400, 'before_id is a number', 'invalid_cursor');
      add('id < ?::bigint', q.before_id);
    }
    args.push(limit + 1);
    const { rows } = await db.query(
      `SELECT * FROM bauta.function_logs WHERE ${where.join(' AND ')} ORDER BY id DESC LIMIT $${args.length}`,
      args,
    );
    if (rows.length > limit) {
      rows.length = limit;
      reply.header('x-next-before-id', String(rows[rows.length - 1].id));
    }
    return rows;
  });

  // Secrets: values are write-only (never returned) and encrypted at rest.
  // Secrets (design 12): versioned (earlier values kept, encrypted, so a rotation can be undone),
  // optionally limited to some functions, with when each was last given to an invocation.
  const SECRET_VERSIONS_KEPT = 10;

  app.get('/admin/v1/function-secrets', async (req) => {
    await requireService(ctx, req);
    return (
      await db.query(
        `SELECT s.name, s.description, s.version, s.functions, s.created_at, s.updated_at, s.last_used_at,
                coalesce((SELECT array_agg(v.version ORDER BY v.version DESC) FROM bauta.function_secret_versions v
                           WHERE v.name = s.name), '{}') AS previous_versions
           FROM bauta.function_secrets s ORDER BY s.name`,
      )
    ).rows;
  });

  const parseScope = (v: unknown): string[] | null => {
    if (v === undefined || v === null) return null;
    if (!Array.isArray(v) || v.some((n) => typeof n !== 'string' || !NAME_RE.test(n)))
      throw new ApiError(400, 'functions must be a list of function names, or null for all functions');
    return v.length ? [...new Set(v as string[])] : null;
  };

  app.put('/admin/v1/function-secrets/:name', async (req) => {
    const admin = await requireService(ctx, req);
    const name = (req.params as { name: string }).name;
    if (!SECRET_RE.test(name) || /^(BAUTA_|DENO_)/.test(name)) {
      throw new ApiError(400, 'Secret names: A-Z, 0-9 and _; BAUTA_ and DENO_ prefixes are reserved');
    }
    const b = (req.body ?? {}) as { value?: unknown; description?: unknown; functions?: unknown };
    const current = (await db.query(`SELECT * FROM bauta.function_secrets WHERE name = $1`, [name])).rows[0];
    if (!current && (await db.query(`SELECT 1 FROM bauta.function_variables WHERE name = $1`, [name])).rowCount)
      throw new ApiError(409, `${name} is a plain variable; delete it first, or pick another name`, 'name_taken');
    if (b.value === undefined && !current) throw new ApiError(400, 'value is required for a new secret');
    if (b.value !== undefined && (typeof b.value !== 'string' || b.value.length > 16_384))
      throw new ApiError(400, 'value must be a string up to 16 KB');
    const description =
      b.description === undefined ? (current?.description ?? '') : String(b.description).slice(0, 300);
    const scope = b.functions === undefined ? (current?.functions ?? null) : parseScope(b.functions);
    if (!current) {
      await db.query(
        `INSERT INTO bauta.function_secrets (name, value_enc, description, functions) VALUES ($1, $2, $3, $4)`,
        [name, box.seal(Buffer.from(b.value as string)), description, scope],
      );
    } else if (b.value !== undefined) {
      // A new value: keep the old one as a version that can be restored.
      await db.query(
        `INSERT INTO bauta.function_secret_versions (name, version, value_enc) VALUES ($1, $2, $3)
         ON CONFLICT DO NOTHING`,
        [name, current.version, current.value_enc],
      );
      await db.query(`DELETE FROM bauta.function_secret_versions WHERE name = $1 AND version <= $2`, [
        name,
        current.version - SECRET_VERSIONS_KEPT,
      ]);
      await db.query(
        `UPDATE bauta.function_secrets SET value_enc = $2, description = $3, functions = $4,
                version = version + 1, updated_at = now() WHERE name = $1`,
        [name, box.seal(Buffer.from(b.value as string)), description, scope],
      );
    } else {
      await db.query(
        `UPDATE bauta.function_secrets SET description = $2, functions = $3, updated_at = now() WHERE name = $1`,
        [name, description, scope],
      );
    }
    runtime.evict(); // warm processes hold the old values
    await audit(ctx, req, admin, b.value === undefined ? 'function.secret.update' : 'function.secret.set', name, {
      functions: scope,
      rotated: !!current && b.value !== undefined,
    });
    const row = (await db.query(`SELECT name, version, functions FROM bauta.function_secrets WHERE name = $1`, [name]))
      .rows[0];
    return row;
  });

  /** Restore an earlier value (it becomes a new version; the current one is kept too). */
  app.post('/admin/v1/function-secrets/:name/rollback', async (req) => {
    const admin = await requireService(ctx, req);
    const name = (req.params as { name: string }).name;
    const version = Number((req.body as { version?: unknown } | undefined)?.version);
    const current = (await db.query(`SELECT * FROM bauta.function_secrets WHERE name = $1`, [name])).rows[0];
    if (!current) throw new ApiError(404, 'Secret not found');
    const old = (
      await db.query(`SELECT value_enc FROM bauta.function_secret_versions WHERE name = $1 AND version = $2`, [
        name,
        version,
      ])
    ).rows[0];
    if (!old) throw new ApiError(404, 'No such earlier version of this secret');
    await db.query(
      `INSERT INTO bauta.function_secret_versions (name, version, value_enc) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING`,
      [name, current.version, current.value_enc],
    );
    await db.query(
      `UPDATE bauta.function_secrets SET value_enc = $2, version = version + 1, updated_at = now() WHERE name = $1`,
      [name, old.value_enc],
    );
    runtime.evict();
    await audit(ctx, req, admin, 'function.secret.rollback', name, { to_version: version });
    return { name, version: current.version + 1, restored: version };
  });

  // ------------------------------------------------------------------ plain variables (M6.12)
  // Configuration that is not secret: stored and returned in clear. Secrets stay write-only.

  app.get('/admin/v1/function-variables', async (req) => {
    await requireService(ctx, req);
    return (
      await db.query(
        `SELECT name, value, description, functions, created_at, updated_at FROM bauta.function_variables ORDER BY name`,
      )
    ).rows;
  });

  app.put('/admin/v1/function-variables/:name', async (req) => {
    const admin = await requireService(ctx, req);
    const name = (req.params as { name: string }).name;
    if (!SECRET_RE.test(name) || /^(BAUTA_|DENO_)/.test(name))
      throw new ApiError(400, 'Variable names: A-Z, 0-9 and _; BAUTA_ and DENO_ prefixes are reserved');
    const b = (req.body ?? {}) as { value?: unknown; description?: unknown; functions?: unknown };
    if (typeof b.value !== 'string' || b.value.length > 16_384)
      throw new ApiError(400, 'value must be a string up to 16 KB');
    if (b.description !== undefined && typeof b.description !== 'string')
      throw new ApiError(400, 'description must be a string');
    const scope = parseScope(b.functions);
    if ((await db.query(`SELECT 1 FROM bauta.function_secrets WHERE name = $1`, [name])).rowCount)
      throw new ApiError(409, `${name} is a secret; delete the secret first, or pick another name`, 'name_taken');
    const row = (
      await db.query(
        `INSERT INTO bauta.function_variables (name, value, description, functions) VALUES ($1, $2, $3, $4)
         ON CONFLICT (name) DO UPDATE SET value = EXCLUDED.value, description = EXCLUDED.description,
                                          functions = EXCLUDED.functions, updated_at = now()
         RETURNING name, value, description, functions, created_at, updated_at`,
        [name, b.value, String(b.description ?? '').slice(0, 300), scope],
      )
    ).rows[0];
    await audit(ctx, req, admin, 'function_variable.set', name, { functions: scope });
    return row;
  });

  app.delete('/admin/v1/function-variables/:name', async (req, reply) => {
    const admin = await requireService(ctx, req);
    const name = (req.params as { name: string }).name;
    const r = await db.query(`DELETE FROM bauta.function_variables WHERE name = $1`, [name]);
    if (!r.rowCount) throw new ApiError(404, 'No such variable');
    await audit(ctx, req, admin, 'function_variable.delete', name);
    return reply.code(204).send();
  });

  app.delete('/admin/v1/function-secrets/:name', async (req, reply) => {
    const admin = await requireService(ctx, req);
    const name = (req.params as { name: string }).name;
    const r = await db.query(`DELETE FROM bauta.function_secrets WHERE name = $1`, [name]);
    if (!r.rowCount) throw new ApiError(404, 'Secret not found');
    await db.query(`DELETE FROM bauta.function_secret_versions WHERE name = $1`, [name]);
    runtime.evict();
    await audit(ctx, req, admin, 'function.secret.delete', name);
    return reply.code(204).send();
  });

  // ------------------------------------------------------------------ dependencies, previews, tests (design 12)

  app.get('/admin/v1/functions/:name/dependencies', async (req) => {
    await requireService(ctx, req);
    const fn = await getFn((req.params as { name: string }).name);
    if (!fn) throw new ApiError(404, 'Function not found', 'function_not_found');
    return { version: fn.version, locked: !!fn.lockfile, dependencies: FunctionRuntime.dependencies(fn.lockfile) };
  });

  app.get('/admin/v1/functions/:name/lockfile', async (req, reply) => {
    await requireService(ctx, req);
    const fn = await getFn((req.params as { name: string }).name);
    if (!fn) throw new ApiError(404, 'Function not found', 'function_not_found');
    if (!fn.lockfile) throw new ApiError(404, 'This function has no dependencies to lock', 'no_lockfile');
    return reply.type('application/json').send(fn.lockfile);
  });

  const previewRow = (p: Record<string, any>): FunctionRow => ({
    // Its own name for the runtime, so it never shares processes or warm state with production.
    name: `${p.function}~preview`,
    source: p.source,
    hash: p.hash,
    version: 0,
    ...p.settings,
    warm_instances: 0,
    lockfile: p.lockfile,
  });

  async function previewById(name: string, id: string) {
    const { rows } = await db.query(
      `SELECT * FROM bauta.function_previews WHERE id = $1 AND function = $2 AND expires_at > now()`,
      [id, name],
    );
    return rows[0];
  }

  /**
   * Build new code beside production. It runs only for requests carrying its preview id in the
   * x-bauta-preview header, until promoted, deleted or expired.
   */
  app.post('/admin/v1/functions/:name/previews', async (req) => {
    const admin = await requireService(ctx, req);
    const name = (req.params as { name: string }).name;
    const existing = await getFn(name);
    if (!existing) throw new ApiError(404, 'Deploy the function once before previewing changes', 'function_not_found');
    const b = (req.body ?? {}) as Record<string, unknown>;
    const fn = parseFunctionDeploy(name, b, existing);
    // A preview runs new code with the function's settings, the service key included.
    requirePrivileged(req, fn);
    const hours = b.expires_in_hours === undefined ? 24 : Number(b.expires_in_hours);
    if (!Number.isInteger(hours) || hours < 1 || hours > 168)
      throw new ApiError(400, 'expires_in_hours must be 1 to 168');
    const lockfile = await runtime.prepare({ ...fn, name: `${name}~preview` });
    const id = randomBytes(18).toString('base64url');
    const { name: _n, source, hash, lockfile: _l, ...settings } = fn;
    const { rows } = await db.query(
      `INSERT INTO bauta.function_previews (id, function, source, hash, settings, lockfile, created_by, expires_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, now() + make_interval(hours => $8))
       RETURNING id, function, hash, settings, created_by, created_at, expires_at`,
      [id, name, source, hash, settings, lockfile, req.adminActor?.label ?? 'service_role', hours],
    );
    await db.query(`DELETE FROM bauta.function_previews WHERE expires_at < now()`);
    await audit(ctx, req, admin, 'function.preview.create', name, { hash, expires_in_hours: hours });
    return {
      ...rows[0],
      url: `${ctx.cfg.auth.externalUrl}/functions/v1/${name}`,
      header: { 'x-bauta-preview': id },
      dependencies: FunctionRuntime.dependencies(lockfile).length,
    };
  });

  app.get('/admin/v1/functions/:name/previews', async (req) => {
    await requireService(ctx, req);
    const { rows } = await db.query(
      `SELECT id, function, hash, settings, created_by, created_at, expires_at, octet_length(source) AS bytes
         FROM bauta.function_previews WHERE function = $1 AND expires_at > now() ORDER BY created_at DESC`,
      [(req.params as { name: string }).name],
    );
    return rows;
  });

  app.delete('/admin/v1/functions/:name/previews/:id', async (req, reply) => {
    const admin = await requireService(ctx, req);
    const { name, id } = req.params as { name: string; id: string };
    const r = await db.query(`DELETE FROM bauta.function_previews WHERE id = $1 AND function = $2`, [id, name]);
    if (!r.rowCount) throw new ApiError(404, 'No such preview');
    runtime.evict(`${name}~preview`);
    await audit(ctx, req, admin, 'function.preview.delete', name);
    return reply.code(204).send();
  });

  /** Deploy a preview to production: its saved tests run against it first, unless skipped. */
  app.post('/admin/v1/functions/:name/previews/:id/promote', async (req, reply) => {
    const admin = await requireService(ctx, req);
    const { name, id } = req.params as { name: string; id: string };
    const p = await previewById(name, id);
    if (!p) throw new ApiError(404, 'No such preview (it may have expired)');
    const skip = (req.body as { skip_tests?: unknown } | undefined)?.skip_tests === true;
    let tests = null;
    if (!skip) {
      const saved = (await db.query(`SELECT cases FROM bauta.function_tests WHERE function = $1`, [name])).rows[0];
      if (saved) {
        tests = await runCases(previewRow(p), name, saved.cases);
        if (tests.failed)
          return reply.code(409).send({
            code: 'tests_failed',
            message: `${tests.failed} of ${tests.cases.length} tests failed against the preview; it was not promoted`,
            tests,
          });
      }
    }
    const res = await app.inject({
      method: 'PUT',
      url: `/admin/v1/functions/${encodeURIComponent(name)}`,
      headers: {
        ...(req.headers.authorization && { authorization: req.headers.authorization }),
        ...(req.headers.apikey && { apikey: req.headers.apikey as string }),
        'content-type': 'application/json',
      },
      remoteAddress: req.ip,
      payload: { source: p.source, ...p.settings, lockfile: p.lockfile },
    });
    if (res.statusCode !== 200) {
      const err = res.json() as { message?: string; code?: string };
      throw new ApiError(res.statusCode, err.message ?? 'Promotion failed', err.code);
    }
    await db.query(`DELETE FROM bauta.function_previews WHERE id = $1`, [id]);
    runtime.evict(`${name}~preview`);
    await audit(ctx, req, admin, 'function.preview.promote', name, {
      tests: tests && { passed: tests.passed, failed: tests.failed },
    });
    return { ...(res.json() as Record<string, unknown>), promoted_from: id, tests };
  });

  // Test cases: requests with expectations, run in the real sandbox.
  interface TestCase {
    name: string;
    method?: string;
    path?: string;
    headers?: Record<string, string>;
    body?: unknown;
    expect?: {
      status?: number;
      body_includes?: string;
      json?: Record<string, unknown>;
      headers?: Record<string, string>;
    };
  }

  function parseCases(v: unknown): TestCase[] {
    if (!Array.isArray(v) || v.length === 0 || v.length > 50)
      throw new ApiError(400, 'cases must be a list of 1 to 50 tests');
    return v.map((c, i) => {
      const t = c as TestCase;
      if (!t || typeof t !== 'object' || typeof t.name !== 'string' || !t.name.trim())
        throw new ApiError(400, `case ${i + 1} needs a name`);
      if (t.method && !['GET', 'POST', 'PUT', 'PATCH', 'DELETE'].includes(t.method))
        throw new ApiError(400, `case "${t.name}": method must be GET, POST, PUT, PATCH or DELETE`);
      if (t.path && (typeof t.path !== 'string' || !/^[/?]/.test(t.path)))
        throw new ApiError(400, `case "${t.name}": path must start with / or ?`);
      if (!t.expect || typeof t.expect !== 'object') throw new ApiError(400, `case "${t.name}" needs expect`);
      return t;
    });
  }

  /** JSON containment: every key in want is in got with an equal (or contained) value. */
  const contains = (got: unknown, want: unknown): boolean => {
    if (want === null || typeof want !== 'object') return got === want;
    if (got === null || typeof got !== 'object') return false;
    if (Array.isArray(want))
      return Array.isArray(got) && want.length === got.length && want.every((w, i) => contains(got[i], w));
    return Object.entries(want).every(([k, w]) => contains((got as Record<string, unknown>)[k], w));
  };

  async function runCases(fn: FunctionRow, name: string, cases: TestCase[]) {
    const env = await envFor({ ...fn, name });
    const results = [];
    for (const c of cases) {
      const method = c.method ?? (c.body === undefined ? 'GET' : 'POST');
      const url = new URL(`/functions/v1/${encodeURIComponent(name)}${c.path ?? ''}`, ctx.cfg.auth.externalUrl);
      const isJson = c.body !== undefined && typeof c.body !== 'string';
      const started = performance.now();
      const problems: string[] = [];
      let status = 0;
      let text = '';
      try {
        const r = await runtime.invokeBuffered(
          fn,
          {
            method,
            url: url.toString(),
            headers: [
              ['user-agent', 'Bauta-Function-Tests'],
              ...Object.entries(c.headers ?? {}).map(([k, v]) => [k.toLowerCase(), String(v)] as [string, string]),
              ...(isJson ? ([['content-type', 'application/json']] as [string, string][]) : []),
            ],
            body: c.body === undefined ? undefined : Buffer.from(isJson ? JSON.stringify(c.body) : String(c.body)),
          },
          env,
        );
        status = r.status;
        text = r.body.toString();
        if (r.outcome.error) problems.push(r.outcome.error);
      } catch (e) {
        problems.push((e as Error).message);
      }
      const e = c.expect ?? {};
      if (e.status !== undefined && status !== e.status) problems.push(`status ${status}, expected ${e.status}`);
      if (e.body_includes !== undefined && !text.includes(e.body_includes))
        problems.push(`body does not include ${JSON.stringify(e.body_includes)}`);
      if (e.json !== undefined) {
        let parsed: unknown;
        try {
          parsed = JSON.parse(text);
        } catch {
          problems.push('body is not JSON');
        }
        if (parsed !== undefined && !contains(parsed, e.json))
          problems.push(`JSON does not contain ${JSON.stringify(e.json)}`);
      }
      results.push({
        name: c.name,
        passed: problems.length === 0,
        status,
        duration_ms: Math.round(performance.now() - started),
        problems,
        body: text.slice(0, 500),
      });
    }
    const passed = results.filter((r) => r.passed).length;
    return { passed, failed: results.length - passed, cases: results };
  }

  app.get('/admin/v1/functions/:name/tests', async (req) => {
    await requireService(ctx, req);
    const row = (
      await db.query(`SELECT cases, updated_at FROM bauta.function_tests WHERE function = $1`, [
        (req.params as { name: string }).name,
      ])
    ).rows[0];
    return row ?? { cases: [], updated_at: null };
  });

  app.put('/admin/v1/functions/:name/tests', async (req) => {
    const admin = await requireService(ctx, req);
    const name = (req.params as { name: string }).name;
    if (!(await getFn(name))) throw new ApiError(404, 'Function not found', 'function_not_found');
    const cases = parseCases((req.body as { cases?: unknown } | undefined)?.cases);
    await db.query(
      `INSERT INTO bauta.function_tests (function, cases) VALUES ($1, $2)
       ON CONFLICT (function) DO UPDATE SET cases = EXCLUDED.cases, updated_at = now()`,
      [name, JSON.stringify(cases)],
    );
    await audit(ctx, req, admin, 'function.tests.save', name, { cases: cases.length });
    return { cases };
  });

  /** Run tests (the saved ones, or those in the body) against production or a preview. */
  app.post('/admin/v1/functions/:name/tests/run', async (req) => {
    await requireService(ctx, req);
    const name = (req.params as { name: string }).name;
    const b = (req.body ?? {}) as { cases?: unknown; preview?: unknown };
    const live = await getFn(name);
    if (!live) throw new ApiError(404, 'Function not found', 'function_not_found');
    let target: FunctionRow = live;
    if (typeof b.preview === 'string') {
      const p = await previewById(name, b.preview);
      if (!p) throw new ApiError(404, 'No such preview (it may have expired)');
      target = previewRow(p);
    }
    const cases =
      b.cases !== undefined
        ? parseCases(b.cases)
        : ((await db.query(`SELECT cases FROM bauta.function_tests WHERE function = $1`, [name])).rows[0]?.cases ?? []);
    if (!cases.length) throw new ApiError(400, 'No tests saved for this function; send cases or save some first');
    return {
      target: typeof b.preview === 'string' ? `preview ${b.preview}` : `v${live.version}`,
      ...(await runCases(target, name, cases)),
    };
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
    retryFields(b, out);
    return out;
  };

  app.get('/admin/v1/functions/:name/schedules', async (req) => {
    await requireService(ctx, req);
    return (
      await db.query(`SELECT * FROM bauta.function_schedules WHERE function = $1 ORDER BY name`, [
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
        `INSERT INTO bauta.function_schedules (function, name, cron, method, body, enabled, next_run_at, max_retries, retry_backoff_sec)
         VALUES ($1, $2, $3, coalesce($4, 'POST'), $5::jsonb, coalesce($6, true), $7, coalesce($8, 0), coalesce($9, 30)) RETURNING *`,
        [
          fnName,
          v.name,
          v.cron,
          v.method ?? null,
          v.body ?? null,
          v.enabled ?? null,
          v.next_run_at,
          v.max_retries ?? null,
          v.retry_backoff_sec ?? null,
        ],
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
    const row = (await db.query(`SELECT * FROM bauta.function_schedules WHERE id = $1`, [id])).rows[0];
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
      `UPDATE bauta.function_schedules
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
    await db.query(`DELETE FROM bauta.function_schedules WHERE id = $1`, [existing.id]);
    await audit(ctx, req, admin, 'function.schedule.delete', `${existing.function}/${existing.name}`);
    return reply.code(204).send();
  });

  /** A schedule's runs, newest first (the newest 200 are kept). */
  app.get('/admin/v1/function-schedules/:id/runs', async (req) => {
    await requireService(ctx, req);
    const s = await getSchedule((req.params as { id: string }).id);
    const { rows } = await db.query(
      `SELECT id, started_at, finished_at, status, error, duration_ms, attempt, occurrence_at, trigger FROM bauta.function_schedule_runs
        WHERE schedule_id = $1 ORDER BY id DESC LIMIT 200`,
      [s.id],
    );
    return { schedule: s, runs: rows };
  });

  /** Run a schedule now (does not move its next run). */
  app.post('/admin/v1/function-schedules/:id/run', async (req) => {
    const admin = await requireService(ctx, req);
    const s = await getSchedule((req.params as { id: string }).id);
    await audit(ctx, req, admin, 'function.schedule.run', `${s.function}/${s.name}`);
    const started = performance.now();
    const r = await runSchedule(s, req.id);
    await db
      .query(
        `INSERT INTO bauta.function_schedule_runs (schedule_id, finished_at, status, error, duration_ms, trigger)
         VALUES ($1, now(), $2, $3, $4, 'manual')`,
        [s.id, r.status, r.error?.slice(0, 2000) ?? null, Math.round(performance.now() - started)],
      )
      .catch(() => {});
    await db.query(
      `UPDATE bauta.function_schedules SET last_run_at = now(), last_status = $2, last_error = $3 WHERE id = $1`,
      [s.id, r.status, r.error ?? null],
    );
    return r;
  });

  // ------------------------------------------------------------------ invoke

  const secretUse = new Map<string, number>();
  async function envFor(fn: FunctionRow): Promise<Record<string, string>> {
    // With legacy JWT keys turned off, the familiar variables carry the new keys instead.
    const keys = ctx.apiKeys?.internal;
    const legacy = ctx.cfg.apiKeys.legacyEnabled || !keys;
    const env: Record<string, string> = {
      BAUTA_URL: ctx.cfg.auth.externalUrl,
      BAUTA_ANON_KEY: legacy ? await ctx.jwt.anonKey : keys.publishable,
      ...(keys && { BAUTA_PUBLISHABLE_KEY: keys.publishable }),
    };
    if (fn.service_key) {
      env.BAUTA_SERVICE_ROLE_KEY = legacy ? await ctx.jwt.serviceKey : keys!.secret;
      if (keys) env.BAUTA_SECRET_KEY = keys.secret;
    }
    // Plain variables first; a secret never shares a name with one (the API refuses it both ways).
    const vars = (await db.query(`SELECT name, value, functions FROM bauta.function_variables`)).rows;
    for (const v of vars) if (!v.functions || v.functions.includes(fn.name)) env[v.name] = v.value;
    const given: string[] = [];
    const all = (await db.query(`SELECT name, value_enc, functions FROM bauta.function_secrets`)).rows;
    // Every name may be read, so one that is not given to this function reads as unset, not as an error.
    runtime.secretNames = new Set([...all.map((s) => s.name as string), ...vars.map((v) => v.name as string)]);
    for (const s of all) {
      // A secret limited to some functions is invisible to the others.
      if (s.functions && !s.functions.includes(fn.name)) continue;
      env[s.name] = box.open(s.value_enc).toString();
      given.push(s.name);
    }
    // When each secret was last handed to an invocation; written at most once a minute per secret.
    const now = Date.now();
    const due = given.filter((n) => (secretUse.get(n) ?? 0) < now - 60_000);
    if (due.length) {
      for (const n of due) secretUse.set(n, now);
      void db
        .query(`UPDATE bauta.function_secrets SET last_used_at = now() WHERE name = ANY($1)`, [due])
        .catch(() => {});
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
        cpu_ms: o.cpuMs,
        logs: o.logs.length,
        egress: o.egress.length,
      },
    });
    // A function that threw (or failed to load, or ran out of time) is tracked as an error; one that
    // answered 500 by itself is not.
    if (o.error)
      ctx.errors?.capture({
        source: 'function',
        message: o.error,
        stack: o.stack ?? null,
        service: fn.name,
        route: `${entry.method} ${entry.path.split('?')[0].slice(0, 200)}`,
        trace_id: entry.trace?.traceId ?? null,
        request_id: entry.requestId,
        release: `v${fn.version}`,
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
        `INSERT INTO bauta.function_logs
           (function, version, method, path, status, duration_ms, logs, egress, error, request_id, trigger, cold_start, trace_id, cpu_ms, node, memory_kb)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16)`,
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
          o.cpuMs,
          nodeId ?? null,
          o.memoryKb ?? null,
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
          ['user-agent', 'Bauta-Scheduler'],
          ['x-bauta-schedule', s.name],
          // Every attempt of one occurrence carries the same key (M2.7), so a function can skip work
          // an earlier attempt already did.
          ['idempotency-key', s.idempotency_key ?? `${s.id}:manual:${requestId}`],
          ['x-bauta-attempt', String(s.attempt ?? 1)],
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
    const websocket = req.ws === true;
    if (websocket) {
      // Browsers can't set headers on a WebSocket: take the key or user token from the query instead.
      const q = req.query as { apikey?: unknown; access_token?: unknown };
      const t = typeof q.access_token === 'string' ? q.access_token : typeof q.apikey === 'string' ? q.apikey : '';
      if (t && !req.headers.authorization && !req.headers.apikey) {
        if (isAdminToken(t)) throw new ApiError(401, 'Admin tokens must be sent in the Authorization header');
        req.headers.authorization = `Bearer ${t}`;
      }
    }
    const name = (req.params as { name: string }).name;
    const live = await getFn(name);
    if (!live) throw new ApiError(404, `Function "${name}" not found`, 'function_not_found');
    // A deployment preview, chosen by its id (design 12). The id is the credential for the code; the
    // function's own key requirement still applies.
    const previewId = req.headers['x-bauta-preview'];
    let fn: FunctionRow = live;
    if (typeof previewId === 'string' && previewId) {
      const p = await previewById(name, previewId);
      if (!p) throw new ApiError(404, 'No such preview (it may have expired or been promoted)', 'preview_not_found');
      fn = previewRow(p);
    }
    // Like Supabase: by default a valid project key or user token is required.
    if (fn.verify_jwt) await claimsFor(ctx, req);

    const url = new URL(req.url, ctx.cfg.auth.externalUrl);
    const headers = Object.entries(req.headers).flatMap(([k, v]) =>
      // x-bauta-* headers are set by the platform (e.g. x-bauta-schedule); callers can't forge them.
      // An admin access token never reaches function code: the function sees an anonymous request.
      k.startsWith('x-bauta-') || ((k === 'authorization' || k === 'apikey') && req.adminActor)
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
    const wait = runtime.cpuQuotaWait(fn);
    if (wait) reply.header('retry-after', String(wait)); // invoke() refuses it with 429
    const started = performance.now();
    const body = Buffer.isBuffer(req.body) ? req.body : undefined;
    const result = await runtime.invoke(
      fn,
      { method: req.method, url: url.toString(), headers, body, websocket },
      await envFor({ ...fn, name }),
    );
    void result.done.then((o) =>
      writeLog(
        fn,
        {
          method: req.method,
          path: url.pathname,
          status: result.status,
          trigger: fn === live ? 'http' : 'preview',
          requestId: req.id,
          trace:
            trace && spanId ? { traceId: trace.traceId, spanId, parentId: trace.spanId, start: started } : undefined,
        },
        o,
      ),
    );

    if (result.socket) {
      // Accepted: the route handler upgrades the connection and bridges it (bridgeSocket).
      sockets.set(req.raw, result.socket);
      return;
    }
    if (result.error) {
      return reply.code(result.status).send({
        error: 'function_error',
        ...(result.status === CPU_LIMIT_STATUS && { code: 'function_cpu_limit' }),
        message: result.error,
        request_id: req.id,
      });
    }
    for (const [k, v] of result.headers) if (!RESPONSE_HEADER_BLOCKLIST.has(k.toLowerCase())) reply.header(k, v);
    reply.header('x-bauta-function-version', fn === live ? String(fn.version) : 'preview');
    // Streamed: each chunk goes to the client as soon as the function writes it.
    return reply.code(result.status).send(result.body);
  }

  const sockets = new WeakMap<object, FunctionSocket>();

  function bridgeSocket(ws: WebSocket, req: FastifyRequest) {
    const s = sockets.get(req.raw);
    sockets.delete(req.raw);
    if (!s) return ws.close(1011, 'The function did not accept the WebSocket');
    s.onMessage = (data, binary) => {
      if (ws.readyState === ws.OPEN) ws.send(data, { binary });
    };
    s.onClose = (code, reason) => {
      if (ws.readyState === ws.OPEN || ws.readyState === ws.CONNECTING)
        ws.close(sendableCode(code), reason.slice(0, 120));
    };
    ws.on('message', (raw, binary) => {
      const buf = Array.isArray(raw) ? Buffer.concat(raw) : Buffer.from(raw as ArrayBuffer);
      if (buf.length > WS_MAX_MESSAGE) return ws.close(1009, 'Messages are limited to 1 MB');
      s.send(binary ? buf : buf.toString('utf8'), binary);
    });
    ws.on('close', (code, reason) => s.close(code, reason.toString()));
  }

  // Raw request bodies of any type are passed through to the function.
  void app.register(async (scope) => {
    scope.removeAllContentTypeParsers();
    scope.addContentTypeParser('*', { parseAs: 'buffer', bodyLimit: 2 * 1024 * 1024 }, (_req, body, done) =>
      done(null, body),
    );
    for (const url of ['/functions/v1/:name', '/functions/v1/:name/*']) {
      scope.route({ method: ['POST', 'PUT', 'PATCH', 'DELETE'], url, handler: invoke });
      // GET also takes WebSocket upgrades: the function runs first (preHandler) and either accepts
      // with Deno.upgradeWebSocket or answers with an ordinary response, which refuses the upgrade.
      scope.route({
        method: 'GET',
        url,
        preHandler: async (req, reply) => {
          if (req.ws) await invoke(req, reply);
        },
        handler: invoke,
        wsHandler: bridgeSocket,
      });
    }
  });

  return new FunctionScheduler(ctx, (s) => runSchedule(s, `schedule-${s.id}`));
}

/** A close code that may be sent on the wire (1005 and 1006 are reserved for "none" and "abnormal"). */
function sendableCode(code: number) {
  if (code === 1000 || (code >= 3000 && code <= 4999)) return code;
  return [1001, 1002, 1003, 1007, 1008, 1009, 1010, 1011, 1012, 1013, 1014].includes(code) ? code : 1000;
}
