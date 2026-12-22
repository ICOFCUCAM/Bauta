import type { FastifyInstance } from 'fastify';
import { audit, requireService, type Ctx } from '../context.js';
import { ApiError } from '../rest/query.js';

/** The pooler's state for Studio (Database → Connection pooling) and a way to recycle a pool. */
export function poolerRoutes(app: FastifyInstance, ctx: Ctx) {
  app.get('/admin/v1/database/pooler', async (req) => {
    await requireService(ctx, req);
    return ctx.pooler!.stats();
  });

  // Banned IPs: addresses blocked after 20 failed logins in 5 minutes (15-minute ban), and an unban.
  app.get('/admin/v1/database/pooler/bans', async (req) => {
    await requireService(ctx, req);
    return { bans: ctx.pooler!.bans() };
  });

  app.delete('/admin/v1/database/pooler/bans/:ip', async (req) => {
    const c = await requireService(ctx, req);
    const { ip } = req.params as { ip: string };
    if (!ctx.pooler!.unban(ip)) throw new ApiError(404, 'That address is not banned', 'not_found');
    await audit(ctx, req, c, 'pooler.unban', ip);
    return { ok: true };
  });

  app.post('/admin/v1/database/pooler/pools/:id/reconnect', async (req) => {
    const c = await requireService(ctx, req);
    const { id } = req.params as { id: string };
    if (!ctx.pooler!.reconnect(id)) throw new ApiError(404, 'No such pool', 'not_found');
    await audit(ctx, req, c, 'pooler.reconnect', id);
    return { ok: true };
  });
}
