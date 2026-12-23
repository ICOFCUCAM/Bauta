import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { Claims } from '../db/index.js';
import { ApiError } from '../rest/query.js';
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

  /** Retention of one audit stream (BEFORE-STRIPE P5): keep_days and archive; null uses the environment. */
  app.put('/admin/v1/retention/policies/:stream', async (req) => {
    const c = await requireService(ctx, req);
    const stream = (req.params as { stream: string }).stream;
    const b = (req.body ?? {}) as { keep_days?: unknown; archive?: unknown };
    const policy = await retention.setPolicy(stream, b, actorName(req, c));
    await audit(ctx, req, c, 'retention.policy.update', stream, {
      keep_days: policy.keep_days,
      archive: policy.archive,
    });
    return policy;
  });

  app.get('/admin/v1/retention/legal-hold', async (req) => {
    await requireService(ctx, req);
    return retention.legalHold();
  });

  /** Place or release the legal hold: while it is on, nothing is deleted from the audit streams. */
  app.put('/admin/v1/retention/legal-hold', async (req) => {
    const c = await requireService(ctx, req);
    const b = (req.body ?? {}) as { active?: unknown; reason?: unknown };
    if (typeof b.active !== 'boolean') throw new ApiError(400, 'active must be true or false');
    if (b.reason !== undefined && b.reason !== null && typeof b.reason !== 'string')
      throw new ApiError(400, 'reason must be text');
    const hold = await retention.setLegalHold(b.active, (b.reason as string | null) ?? null, actorName(req, c));
    await audit(ctx, req, c, b.active ? 'retention.legal_hold.place' : 'retention.legal_hold.release', null, {
      reason: hold.reason,
    });
    return hold;
  });

  app.get('/admin/v1/retention/archives', async (req) => {
    await requireService(ctx, req);
    const limit = Number((req.query as Record<string, string>).limit) || 100;
    return retention.archives(limit);
  });

  /** Download an archive file (needs audit:export). Reading archived entries is audited like an export. */
  app.get('/admin/v1/retention/archives/:id/download', async (req, reply) => {
    const c = await requireService(ctx, req);
    const f = await retention.archiveFile((req.params as { id: string }).id);
    await audit(ctx, req, c, 'audit_log.archive_download', f.record.id, {
      stream: f.record.stream,
      file: f.name,
      first_id: f.record.first_id,
      last_id: f.record.last_id,
    });
    reply.header('content-disposition', `attachment; filename="${f.name}"`);
    reply.type('application/gzip');
    return f.body;
  });
}

function actorName(req: FastifyRequest, c: Claims): string {
  return req.adminActor?.label ?? (c.role === 'service_role' ? 'service_role' : String(c.sub ?? 'unknown'));
}
