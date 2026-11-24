import type { FastifyInstance } from 'fastify';
import { audit, requireService, type Ctx } from '../context.js';
import type { Retention } from '../ops/retention.js';
import type { DriftDetector } from './drift.js';

/** Security configuration, drift from the approved baseline, and retention (design 11). */
export function securityConfigRoutes(app: FastifyInstance, ctx: Ctx, drift: DriftDetector, retention: Retention) {
  app.get('/admin/v1/security/configuration', async (req) => {
    await requireService(ctx, req);
    const baseline = await drift.baseline();
    return {
      profile: ctx.cfg.securityProfile,
      settings: drift.current(),
      baseline: baseline && { approved_by: baseline.approved_by, approved_at: baseline.approved_at },
      drift: await drift.drift(),
    };
  });

  /** Approve the running security settings as the baseline that drift is measured against. */
  app.post('/admin/v1/security/configuration/approve', async (req) => {
    const c = await requireService(ctx, req);
    const who = req.adminActor?.label ?? (c.role === 'service_role' ? 'service_role' : String(c.sub ?? 'unknown'));
    await drift.approve(who);
    await audit(ctx, req, c, 'security.baseline.approve', null, { settings: drift.current() });
    return { ok: true };
  });

  app.get('/admin/v1/retention', async (req) => {
    await requireService(ctx, req);
    return retention.status();
  });

  app.post('/admin/v1/retention/run', async (req) => {
    const c = await requireService(ctx, req);
    const result = await retention.run();
    await audit(ctx, req, c, 'retention.run', null, result);
    return result;
  });
}
