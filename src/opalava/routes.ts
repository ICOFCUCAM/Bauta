import type { FastifyInstance, FastifyRequest } from 'fastify';
import { requireService, type Ctx } from '../context.js';
import { ApiError } from '../rest/query.js';
import type { OpalavaConnector } from './connector.js';

/**
 * The OPALAVA connector's admin API (opalava:read to look, opalava:write to act). Connecting,
 * confirming fingerprints, disconnecting, rotating BautaBase's key and choosing what applies
 * automatically are for owners (the service key, or a member with the owner role).
 */

const by = (req: FastifyRequest) => req.adminActor?.label ?? 'service_role';

function requireOwner(req: FastifyRequest) {
  const a = req.adminActor;
  if (a && !(a.kind === 'service_key' || (a.kind === 'member' && a.member?.role === 'owner')))
    throw new ApiError(403, 'Only an owner can change the OPALAVA connection', 'owner_required');
}

export function opalavaRoutes(app: FastifyInstance, ctx: Ctx, opalava: OpalavaConnector) {
  const body = (req: FastifyRequest) => (req.body ?? {}) as Record<string, unknown>;

  app.get('/admin/v1/opalava', async (req) => {
    await requireService(ctx, req);
    return opalava.status();
  });

  app.post('/admin/v1/opalava/connect', async (req) => {
    await requireService(ctx, req);
    requireOwner(req);
    const b = body(req);
    return opalava.connect(
      { url: b.url, enrollmentToken: b.enrollment_token ?? b.enrollmentToken, name: b.name },
      by(req),
      req,
    );
  });

  app.post('/admin/v1/opalava/confirm', async (req) => {
    await requireService(ctx, req);
    requireOwner(req);
    return opalava.confirm(body(req).keys, by(req), req);
  });

  app.post('/admin/v1/opalava/disconnect', async (req) => {
    await requireService(ctx, req);
    requireOwner(req);
    return opalava.disconnect(by(req), req);
  });

  app.post('/admin/v1/opalava/rotate-key', async (req) => {
    await requireService(ctx, req);
    requireOwner(req);
    return opalava.rotateKey(by(req), req);
  });

  app.put('/admin/v1/opalava/auto-apply', async (req) => {
    await requireService(ctx, req);
    requireOwner(req);
    return opalava.setAutoApply(body(req).classes, by(req), req);
  });

  app.post('/admin/v1/opalava/sync', async (req) => {
    await requireService(ctx, req);
    await opalava.syncNow();
    return opalava.status();
  });

  app.get('/admin/v1/opalava/spool', async (req) => {
    await requireService(ctx, req);
    return opalava.spoolStats();
  });

  app.get('/admin/v1/opalava/decisions', async (req) => {
    await requireService(ctx, req);
    const q = req.query as { status?: string; limit?: string };
    return opalava.list({ status: q.status || undefined, limit: q.limit ? Number(q.limit) : undefined });
  });

  app.get('/admin/v1/opalava/decisions/:id', async (req) => {
    await requireService(ctx, req);
    return opalava.get((req.params as { id: string }).id);
  });

  app.post('/admin/v1/opalava/decisions/:id/apply', async (req) => {
    await requireService(ctx, req);
    return opalava.applyFromInbox((req.params as { id: string }).id, by(req));
  });

  app.post('/admin/v1/opalava/decisions/:id/dismiss', async (req) => {
    await requireService(ctx, req);
    return opalava.dismiss((req.params as { id: string }).id, by(req), body(req).note);
  });
}
