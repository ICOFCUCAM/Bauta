import type { FastifyInstance, FastifyRequest } from 'fastify';
import { audit, requireService, type Ctx } from '../context.js';
import { ApiError } from '../rest/query.js';
import { EvidenceService } from './evidence.js';

/**
 * Compliance evidence packs (docs/compliance.md). Owners and admins only: the service key, a
 * member with the owner or admin role, or an access token that belongs to one. Generating and
 * downloading are audited; the audit entry names the pack's manifest hash, so the audit chain
 * vouches for which pack was made when.
 */

const ID = /^ev_\d{8}T\d{6}Z_[0-9a-f]{6}$/;

async function requireOwnerOrAdmin(ctx: Ctx, req: FastifyRequest) {
  const a = req.adminActor;
  if (!a || a.kind === 'service_key') return;
  let role: string | undefined = a.member?.role;
  if (!role && a.kind === 'token' && a.ownerMemberId) {
    const r = await ctx.db.query<{ role: string }>(
      `SELECT role FROM bauta.admin_members WHERE id = $1 AND status = 'active'`,
      [a.ownerMemberId],
    );
    role = r.rows[0]?.role;
  }
  if (role !== 'owner' && role !== 'admin')
    throw new ApiError(
      403,
      'Only an owner or an admin can generate and download evidence packs',
      'owner_or_admin_required',
    );
}

const by = (req: FastifyRequest) => req.adminActor?.label ?? 'service_role';

export function complianceRoutes(app: FastifyInstance, ctx: Ctx) {
  const evidence = new EvidenceService(ctx);
  const id = (req: FastifyRequest) => {
    const v = (req.params as { id: string }).id;
    if (!ID.test(v)) throw new ApiError(404, 'No evidence pack with this id', 'not_found');
    return v;
  };

  app.get('/admin/v1/compliance/evidence', async (req) => {
    await requireService(ctx, req);
    await requireOwnerOrAdmin(ctx, req);
    const key = await evidence.signingKey();
    const { limit } = req.query as { limit?: string };
    return {
      signing_key: { key_id: key.keyId, fingerprint: key.fingerprint, created_at: key.createdAt },
      packs: await evidence.list(limit ? Number(limit) || 100 : 100),
    };
  });

  app.post('/admin/v1/compliance/evidence', async (req, reply) => {
    const claims = await requireService(ctx, req);
    await requireOwnerOrAdmin(ctx, req);
    const b = (req.body ?? {}) as { from?: unknown; to?: unknown };
    const pack = await evidence.generate({ from: b.from, to: b.to }, by(req));
    await audit(ctx, req, claims, 'compliance.evidence.export', pack.id, {
      period_from: pack.period_from,
      period_to: pack.period_to,
      manifest_sha256: pack.manifest_sha256,
      archive_sha256: pack.archive_sha256,
      key_fingerprint: pack.key_fingerprint,
    });
    return reply.code(201).send(pack);
  });

  app.get('/admin/v1/compliance/evidence/:id', async (req) => {
    await requireService(ctx, req);
    await requireOwnerOrAdmin(ctx, req);
    return evidence.get(id(req));
  });

  app.get('/admin/v1/compliance/evidence/:id/download', async (req, reply) => {
    const claims = await requireService(ctx, req);
    await requireOwnerOrAdmin(ctx, req);
    const packId = id(req);
    const archive = await evidence.archive(packId);
    await audit(ctx, req, claims, 'compliance.evidence.download', packId);
    return reply
      .header('content-disposition', `attachment; filename="bauta-evidence-${packId}.tar.gz"`)
      .type('application/gzip')
      .send(archive);
  });

  app.post('/admin/v1/compliance/evidence/rotate-key', async (req) => {
    const claims = await requireService(ctx, req);
    await requireOwnerOrAdmin(ctx, req);
    const key = await evidence.rotateKey();
    await audit(ctx, req, claims, 'compliance.evidence.key_rotation', key.keyId, { fingerprint: key.fingerprint });
    return { key_id: key.keyId, fingerprint: key.fingerprint, created_at: key.createdAt };
  });
}
