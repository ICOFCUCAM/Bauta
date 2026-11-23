import type { FastifyInstance } from 'fastify';
import { audit, requireService, type Ctx } from '../context.js';
import { ApiError } from '../rest/query.js';
import { BackupService } from './service.js';

/**
 * Backups API (service key). Long operations run in the background and
 * return 202; poll GET /admin/v1/backups for progress.
 */
export function backupRoutes(app: FastifyInstance, ctx: Ctx, backups: BackupService) {
  const cfg = ctx.cfg.backups;
  const background = (what: string, p: Promise<unknown>) =>
    void p.catch((e) => {
      if ((e as ApiError).code !== 'backup_busy') ctx.log.error({ err: e }, `${what} failed`);
    });

  app.get('/admin/v1/backups', async (req) => {
    await requireService(ctx, req);
    const next = await backups.nextRunAt();
    return {
      settings: {
        enabled: cfg.enabled,
        schedule: cfg.schedule,
        next_run_at: next?.toISOString() ?? null,
        retention: { count: cfg.retentionCount, days: cfg.retentionDays },
        verify: cfg.verify,
        encrypted: Boolean(cfg.encryptionKey),
        dir: cfg.dir,
      },
      current: backups.current,
      maintenance: backups.maintenance,
      backups: await backups.list(),
    };
  });

  app.get('/admin/v1/backups/:id', async (req) => {
    await requireService(ctx, req);
    return backups.get((req.params as { id: string }).id);
  });

  app.post('/admin/v1/backups', async (req, reply) => {
    const admin = await requireService(ctx, req);
    if (backups.current) throw new ApiError(409, 'Another backup, verification or restore is running', 'backup_busy');
    await backups.checkTools();
    const id = BackupService.newId();
    await audit(ctx, req, admin, 'backup.create', id);
    background('backup', backups.create('manual', { id }));
    return reply.code(202).send({ status: 'started', id });
  });

  app.post('/admin/v1/backups/:id/verify', async (req, reply) => {
    const admin = await requireService(ctx, req);
    const { id } = req.params as { id: string };
    await backups.get(id);
    if (backups.current) throw new ApiError(409, 'Another backup, verification or restore is running', 'backup_busy');
    await audit(ctx, req, admin, 'backup.verify', id);
    background('verification', backups.verify(id));
    return reply.code(202).send({ status: 'started' });
  });

  app.post('/admin/v1/backups/:id/restore', async (req, reply) => {
    const admin = await requireService(ctx, req);
    const { id } = req.params as { id: string };
    const b = (req.body ?? {}) as { mode?: string; database?: string; storage_dir?: string; confirm?: string };
    const mode = b.mode ?? 'new_database';
    if (mode !== 'new_database' && mode !== 'in_place')
      throw new ApiError(400, 'mode must be new_database or in_place');
    const info = await backups.get(id);
    if (info.state !== 'completed') throw new ApiError(409, 'This backup did not complete', 'backup_incomplete');
    if (mode === 'in_place' && b.confirm !== id) {
      throw new ApiError(
        400,
        'An in-place restore replaces all current data: confirm by sending the backup id',
        'confirmation_required',
      );
    }
    if (backups.current) throw new ApiError(409, 'Another backup, verification or restore is running', 'backup_busy');
    // Audited before it starts: an in-place restore replaces the audit log too.
    await audit(ctx, req, admin, 'backup.restore', id, { mode, database: b.database ?? null });
    background(
      'restore',
      backups
        .restore(id, { mode, database: b.database, storageDir: b.storage_dir, confirm: b.confirm })
        .then(async (r) => {
          if (mode === 'in_place') {
            await ctx.schema.load();
            await audit(ctx, req, admin, 'backup.restore.completed', id, { ...r });
          }
        }),
    );
    return reply.code(202).send({ status: 'started', mode });
  });

  app.delete('/admin/v1/backups/:id', async (req, reply) => {
    const admin = await requireService(ctx, req);
    const { id } = req.params as { id: string };
    await backups.remove(id);
    await audit(ctx, req, admin, 'backup.delete', id);
    return reply.code(204).send();
  });
}
