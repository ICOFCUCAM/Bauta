import type { FastifyInstance } from 'fastify';
import { audit, requireService, type Ctx } from '../context.js';
import { ApiError } from '../rest/query.js';
import type { AuditAnchors } from './audit-anchor.js';

/** Audit anchors (M2.9): status and history, and writing or checking one now. */
export function anchorRoutes(app: FastifyInstance, ctx: Ctx, anchors: AuditAnchors) {
  const needConfigured = () => {
    if (!anchors.configured)
      throw new ApiError(400, 'Audit anchors are not configured (AUDIT_ANCHOR_S3_BUCKET)', 'anchors_off');
  };

  app.get('/sentinel/v1/audit-log/anchors', async (req) => {
    await requireService(ctx, req);
    const cfg = anchors.cfg();
    const limit = Number((req.query as { limit?: string }).limit) || 20;
    return {
      configured: anchors.configured,
      location: anchors.location,
      schedule: cfg.schedule,
      check_schedule: cfg.checkSchedule,
      lock_mode: cfg.lockMode,
      retain_days: cfg.retainDays,
      bucket_object_lock: anchors.bucketLocked,
      next_write_at: (await anchors.nextWriteAt().catch(() => null))?.toISOString() ?? null,
      next_check_at: (await anchors.nextCheckAt().catch(() => null))?.toISOString() ?? null,
      writes: anchors.configured ? await anchors.history(limit, 'write') : [],
      checks: anchors.configured ? await anchors.history(limit, 'check') : [],
    };
  });

  app.post('/sentinel/v1/audit-log/anchors', async (req) => {
    const admin = await requireService(ctx, req);
    needConfigured();
    await audit(ctx, req, admin, 'audit.anchor.write', null);
    try {
      return await anchors.write('manual');
    } catch (e) {
      throw new ApiError(409, (e as Error).message, 'anchor_busy');
    }
  });

  app.post('/sentinel/v1/audit-log/anchors/check', async (req) => {
    const admin = await requireService(ctx, req);
    needConfigured();
    await audit(ctx, req, admin, 'audit.anchor.check', null);
    try {
      return await anchors.check('manual');
    } catch (e) {
      throw new ApiError(409, (e as Error).message, 'anchor_busy');
    }
  });
}
