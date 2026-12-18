import type { FastifyInstance } from 'fastify';
import { audit, requireService, type Ctx } from '../context.js';
import { ApiError } from '../rest/query.js';
import type { Branches } from './service.js';

/** Database branches (design 10). */
export function branchRoutes(app: FastifyInstance, ctx: Ctx, branches: Branches) {
  const who = (c: { actor?: unknown; sub?: unknown; role: string }) => String(c.actor ?? c.sub ?? c.role);

  app.get('/admin/v1/branches', async (req) => {
    await requireService(ctx, req);
    return branches.list();
  });

  app.post('/admin/v1/branches', async (req, reply) => {
    const admin = await requireService(ctx, req);
    const b = (req.body ?? {}) as { name?: unknown; with_data?: unknown; hours?: unknown };
    if (typeof b.name !== 'string') throw new ApiError(400, 'name is required');
    const r = await branches.create(b.name, {
      withData: b.with_data === true,
      hours: b.hours === undefined ? undefined : Number(b.hours),
      createdBy: who(admin),
    });
    await audit(ctx, req, admin, 'branch.create', b.name, { with_data: b.with_data === true });
    return reply.code(201).send(r);
  });

  app.get('/admin/v1/branches/:name/diff', async (req) => {
    await requireService(ctx, req);
    return branches.compare((req.params as { name: string }).name);
  });

  app.post('/admin/v1/branches/:name/merge', async (req) => {
    const admin = await requireService(ctx, req);
    const { name } = req.params as { name: string };
    const b = (req.body ?? {}) as { migration_name?: unknown; allow_danger?: unknown };
    if (typeof b.migration_name !== 'string')
      throw new ApiError(400, 'migration_name is required (NNNN_description.sql)');
    const r = await branches.merge(name, {
      migrationName: b.migration_name,
      allowDanger: b.allow_danger === true,
      appliedBy: who(admin),
    });
    await ctx.schema.load();
    await audit(ctx, req, admin, 'branch.merge', name, { migration: r.migration, changes: r.changes });
    return r;
  });

  app.get('/admin/v1/branches/:name/connect', async (req) => {
    await requireService(ctx, req);
    return branches.connection((req.params as { name: string }).name);
  });

  app.post('/admin/v1/branches/:name/reset', async (req) => {
    const admin = await requireService(ctx, req);
    const { name } = req.params as { name: string };
    const r = await branches.reset(name);
    await audit(ctx, req, admin, 'branch.reset', name);
    return r;
  });

  app.post('/admin/v1/branches/:name/sync', async (req) => {
    const admin = await requireService(ctx, req);
    const { name } = req.params as { name: string };
    const r = await branches.sync(name);
    await audit(ctx, req, admin, 'branch.sync', name, { applied: r.applied.length });
    return r;
  });

  /** Open (or edit) the branch's merge request. */
  app.put('/admin/v1/branches/:name/review', async (req) => {
    const admin = await requireService(ctx, req);
    const { name } = req.params as { name: string };
    const b = (req.body ?? {}) as { title?: unknown; notes?: unknown };
    if (typeof b.title !== 'string' || !b.title.trim() || b.title.length > 200)
      throw new ApiError(400, 'title: 1 to 200 characters');
    if (b.notes !== undefined && b.notes !== null && (typeof b.notes !== 'string' || b.notes.length > 20_000))
      throw new ApiError(400, 'notes: up to 20000 characters');
    const r = await branches.openReview(name, {
      title: b.title.trim(),
      notes: (b.notes as string | null | undefined) || null,
      by: who(admin),
    });
    await audit(ctx, req, admin, 'branch.review', name, { title: b.title.trim() });
    return r;
  });

  app.delete('/admin/v1/branches/:name/review', async (req, reply) => {
    const admin = await requireService(ctx, req);
    const { name } = req.params as { name: string };
    await branches.closeReview(name);
    await audit(ctx, req, admin, 'branch.review_close', name);
    return reply.code(204).send();
  });

  app.delete('/admin/v1/branches/:name', async (req, reply) => {
    const admin = await requireService(ctx, req);
    const { name } = req.params as { name: string };
    await branches.remove(name);
    await audit(ctx, req, admin, 'branch.delete', name);
    return reply.code(204).send();
  });
}
