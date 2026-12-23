import type { FastifyInstance } from 'fastify';
import { audit, requireService, type Ctx } from '../context.js';
import { ApiError } from '../rest/query.js';
import { VERSION } from '../version.js';
import { LicenceError } from './format.js';
import type { LicenceService } from './service.js';
import { UpdateChecker } from './updates.js';

/**
 * Licence API (BEFORE-STRIPE L1, L2, L7):
 *
 *   GET    /admin/v1/licence         installation id, status and the active licence (project:read)
 *   PUT    /admin/v1/licence         activate or renew: { licence: "<text>" }           (licence:manage)
 *   DELETE /admin/v1/licence         remove the active licence                          (licence:manage)
 *   GET    /admin/v1/licence/events  activation history                                 (project:read)
 *   GET    /admin/v1/licence/updates latest signed release, and whether it is authorised  (project:read)
 */
export function licenceRoutes(
  app: FastifyInstance,
  ctx: Ctx,
  licences: LicenceService,
  updates = new UpdateChecker(ctx.cfg.updateCheckUrl, process.env.BAUTA_RELEASE || VERSION),
) {
  const actorOf = (c: Record<string, unknown>) => String(c.actor ?? c.sub ?? c.role);
  const fail = (e: unknown): never => {
    if (e instanceof LicenceError) {
      throw new ApiError(e.code === 'no_licence' ? 404 : 400, e.message, e.code);
    }
    throw e;
  };

  app.get('/admin/v1/licence', async (req) => {
    await requireService(ctx, req);
    return licences.report();
  });

  app.put('/admin/v1/licence', async (req) => {
    const claims = await requireService(ctx, req);
    const text = (req.body as { licence?: unknown } | undefined)?.licence;
    if (typeof text !== 'string' || !text.trim() || text.length > 64_000) {
      throw new ApiError(
        400,
        'Send the licence text as { "licence": "-----BEGIN BAUTA LICENCE-----…" }',
        'invalid_request',
      );
    }
    const report = await licences.activate(text, actorOf(claims)).catch(fail);
    await audit(ctx, req, claims, 'licence.activate', report.licence?.id ?? null, {
      plan: report.licence?.plan,
      expires_at: report.licence?.expires_at,
    });
    return report;
  });

  app.delete('/admin/v1/licence', async (req) => {
    const claims = await requireService(ctx, req);
    const before = await licences.report();
    const report = await licences.deactivate(actorOf(claims)).catch(fail);
    await audit(ctx, req, claims, 'licence.deactivate', before.licence?.id ?? null, {});
    return report;
  });

  app.get('/admin/v1/licence/events', async (req) => {
    await requireService(ctx, req);
    const limit = Number((req.query as { limit?: string }).limit ?? 100);
    return licences.events(Number.isFinite(limit) ? limit : 100);
  });

  // Only when asked (Studio's "Check for updates"): never in the background.
  app.get('/admin/v1/licence/updates', async (req) => {
    await requireService(ctx, req);
    const refresh = ['1', 'true'].includes(String((req.query as { refresh?: string }).refresh ?? ''));
    return updates.check(await licences.report(), refresh);
  });
}
