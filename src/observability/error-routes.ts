import type { FastifyInstance } from 'fastify';
import { audit, requireService, type Ctx } from '../context.js';
import type { Claims } from '../db/index.js';
import type { ErrorTracker } from './errors.js';

const actor = (c: Claims) => String((c.actor as string | undefined) ?? c.sub ?? c.role);

/** Error groups (M3.2): list, one with its occurrences and traces, and set its status. */
export function errorRoutes(app: FastifyInstance, ctx: Ctx, errors: ErrorTracker) {
  app.get('/admin/v1/errors', async (req) => {
    await requireService(ctx, req);
    const q = req.query as { status?: string; source?: string; q?: string; limit?: string };
    await errors.flush();
    return errors.groups({
      status: q.status || undefined,
      source: q.source || undefined,
      search: q.q || undefined,
      limit: Number(q.limit) || 100,
    });
  });

  app.get('/admin/v1/errors/:fingerprint', async (req) => {
    await requireService(ctx, req);
    await errors.flush();
    return errors.group((req.params as { fingerprint: string }).fingerprint);
  });

  app.patch('/admin/v1/errors/:fingerprint', async (req) => {
    const claims = await requireService(ctx, req);
    const fp = (req.params as { fingerprint: string }).fingerprint;
    const status = String((req.body as { status?: unknown } | undefined)?.status ?? '');
    const g = await errors.setStatus(fp, status, actor(claims));
    await audit(ctx, req, claims, `error_group.${status}`, fp, { title: g.title });
    return g;
  });
}
