import type { FastifyInstance } from 'fastify';
import { audit, requireService, type Ctx } from '../context.js';
import type { Coordinator } from '../coordination.js';
import type { LicenceService } from '../licensing/service.js';
import { ApiError } from '../rest/query.js';
import { VERSION } from '../version.js';

/** Exit code of a requested restart (EX_TEMPFAIL): supervisors restart on it, even "on-failure" ones. */
export const RESTART_EXIT_CODE = 75;

/**
 * Settings → General (gap batch 9): what the project is called, its installation id, and a
 * graceful restart of its servers. A restart drains requests like a SIGTERM and exits with
 * RESTART_EXIT_CODE; the supervisor (Docker restart policy, systemd, Kubernetes) starts it again,
 * so it is only offered when SERVER_RESTART_ENABLED says one is there.
 */
export function projectRoutes(app: FastifyInstance, ctx: Ctx, coordinator: Coordinator, licences: LicenceService) {
  /** Restart this server once the answer has gone out; servers asked together restart in turn. */
  const restartSoon = (delayMs: number) => {
    const t = setTimeout(() => ctx.restart?.(), delayMs);
    t.unref();
  };

  coordinator.on((m) => {
    if (m.type !== 'restart' || !ctx.cfg.restartEnabled || !ctx.restart) return;
    // Spread the servers out so some are always serving while the others come back.
    restartSoon(1000 + Math.floor(Math.random() * Math.max(1, coordinator.servers) * 5000));
  });

  app.get('/admin/v1/project', async (req) => {
    await requireService(ctx, req);
    return {
      name: ctx.cfg.projectName || null,
      installation_id: await licences.installationId(),
      version: VERSION,
      env: ctx.cfg.env,
      servers: coordinator.servers,
      node_id: coordinator.nodeId,
      started_at: new Date(Date.now() - process.uptime() * 1000).toISOString(),
      restart_available: ctx.cfg.restartEnabled && Boolean(ctx.restart),
      paused: ctx.cfg.maintenance,
    };
  });

  app.post('/admin/v1/restart', async (req, reply) => {
    const claims = await requireService(ctx, req);
    const body = (req.body ?? {}) as { scope?: unknown; confirm?: unknown };
    const scope = body.scope ?? 'all';
    if (scope !== 'all' && scope !== 'this') throw new ApiError(400, 'scope must be "all" or "this"');
    if (body.confirm !== 'restart')
      throw new ApiError(400, 'Requests in flight finish first, then the servers restart: send confirm "restart"');
    if (!ctx.cfg.restartEnabled || !ctx.restart)
      throw new ApiError(
        409,
        'Restarting from Studio is off: set SERVER_RESTART_ENABLED=true once a supervisor (Docker restart policy, systemd, Kubernetes) starts the server again after it exits',
        'restart_unavailable',
      );
    await audit(ctx, req, claims, 'project.restart', null, { scope, node: coordinator.nodeId });
    if (scope === 'all') await coordinator.publish({ type: 'restart' });
    restartSoon(500);
    return reply.code(202).send({ restarting: scope === 'all' ? coordinator.servers : 1, scope });
  });
}
