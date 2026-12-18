import type { FastifyInstance } from 'fastify';
import { audit, requireService, type Ctx } from '../context.js';
import { ApiError } from '../rest/query.js';
import { PgUpgradeError, redactUrl, type PgUpgrader } from './pg-upgrade.js';

/** Postgres major upgrades for Studio (Settings → Database → Postgres version), theme 8I. */
export function pgUpgradeRoutes(app: FastifyInstance, ctx: Ctx, up: PgUpgrader) {
  const wrap = async <T>(fn: () => Promise<T>): Promise<T> => {
    try {
      return await fn();
    } catch (e) {
      if (e instanceof PgUpgradeError) throw new ApiError(e.status, e.message, e.code);
      throw e;
    }
  };
  const target = (b: unknown) => {
    const url = (b as { target_url?: unknown } | null)?.target_url;
    if (typeof url !== 'string' || !url) throw new ApiError(400, 'target_url is required', 'invalid_target');
    return url;
  };

  app.get('/admin/v1/database/upgrade', async (req) => {
    await requireService(ctx, req);
    return up.status();
  });

  app.post('/admin/v1/database/upgrade/check', async (req) => {
    await requireService(ctx, req);
    return wrap(async () => {
      const r = await up.check(target(req.body));
      return { checks: r.checks, ready: !r.checks.some((c) => c.level === 'block') };
    });
  });

  app.post('/admin/v1/database/upgrade', async (req, reply) => {
    const c = await requireService(ctx, req);
    const b = (req.body ?? {}) as { read_only?: unknown };
    const url = target(req.body);
    const job = await wrap(() =>
      up.startCopy({
        targetUrl: url,
        readOnly: b.read_only !== false,
        by: String(c.actor ?? c.role ?? 'service_role'),
      }),
    );
    await audit(ctx, req, c, 'database.upgrade.start', job.id, {
      target: redactUrl(url),
      from: job.from_version,
      to: job.to_version,
      read_only: job.read_only,
    });
    return reply.code(202).send(job);
  });

  app.get('/admin/v1/database/upgrade/:id', async (req) => {
    await requireService(ctx, req);
    const { id } = req.params as { id: string };
    const from = Number((req.query as { from?: string }).from ?? 0) || 0;
    return wrap(async () => ({ job: await up.get(id), log: await up.logOf(id, from) }));
  });

  app.post('/admin/v1/database/upgrade/:id/cancel', async (req) => {
    const c = await requireService(ctx, req);
    const { id } = req.params as { id: string };
    const job = await wrap(() => up.cancel(id));
    await audit(ctx, req, c, 'database.upgrade.cancel', id);
    return job;
  });

  app.post('/admin/v1/database/upgrade/:id/release', async (req) => {
    const c = await requireService(ctx, req);
    const { id } = req.params as { id: string };
    const job = await wrap(() => up.release(id));
    await audit(ctx, req, c, 'database.upgrade.release', id);
    return job;
  });
}
