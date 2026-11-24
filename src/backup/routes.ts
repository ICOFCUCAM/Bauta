import type { FastifyInstance } from 'fastify';
import { audit, requireService, type Ctx } from '../context.js';
import { ApiError } from '../rest/query.js';
import type { PitrService } from './pitr.js';
import { BackupService } from './service.js';

/**
 * Backups API (service key). Long operations run in the background and
 * return 202; poll GET /admin/v1/backups for progress.
 */
export function backupRoutes(app: FastifyInstance, ctx: Ctx, backups: BackupService, pitr: PitrService) {
  const cfg = ctx.cfg.backups;
  const background = (what: string, p: Promise<unknown>) =>
    void p.catch((e) => {
      if ((e as ApiError).code !== 'backup_busy' && (e as ApiError).code !== 'pitr_busy')
        ctx.log.error({ err: e }, `${what} failed`);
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
        offsite: backups.offsite?.location ?? null,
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

  /** Backups in the off-site bucket (including any no longer on this server). */
  app.get('/admin/v1/backups/offsite', async (req) => {
    await requireService(ctx, req);
    return { location: backups.offsite?.location ?? null, backups: await backups.listOffsite() };
  });

  /** Copy a backup off-site now (e.g. one taken before off-site copies were set up). */
  app.post('/admin/v1/backups/:id/offsite', async (req) => {
    const admin = await requireService(ctx, req);
    const { id } = req.params as { id: string };
    await audit(ctx, req, admin, 'backup.offsite', id);
    return backups.copyOffsite(id);
  });

  /** Download an off-site backup to this server, so it can be verified or restored. */
  app.post('/admin/v1/backups/:id/fetch', async (req) => {
    const admin = await requireService(ctx, req);
    const { id } = req.params as { id: string };
    await audit(ctx, req, admin, 'backup.fetch', id);
    return backups.fetchOffsite(id);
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
    const b = (req.body ?? {}) as {
      mode?: string;
      database?: string;
      storage_dir?: string;
      confirm?: string;
      skip_files?: boolean;
    };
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
        .restore(id, {
          mode,
          database: b.database,
          storageDir: b.storage_dir,
          confirm: b.confirm,
          skipFiles: b.skip_files === true,
        })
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

  // ---------------------------------------------------------------- point-in-time recovery

  const pitrCfg = cfg.pitr;
  const newId = () => BackupService.newId();
  const requirePitr = () => {
    if (!pitrCfg.enabled)
      throw new ApiError(409, 'Point-in-time recovery is off: set PITR_ENABLED=true', 'pitr_disabled');
  };
  const notBusy = () => {
    if (pitr.current) throw new ApiError(409, 'Another point-in-time recovery operation is running', 'pitr_busy');
  };

  app.get('/admin/v1/backups/pitr', async (req) => {
    await requireService(ctx, req);
    await pitr.refreshStats();
    const next = await pitr.nextBaseAt();
    return {
      settings: {
        enabled: pitrCfg.enabled,
        slot: pitrCfg.slot,
        base_schedule: pitrCfg.baseSchedule,
        next_base_at: next?.toISOString() ?? null,
        retention_days: pitrCfg.retentionDays,
        encrypted: Boolean(cfg.encryptionKey),
        separate_replication_role: pitrCfg.replicationUrl !== ctx.cfg.databaseUrl,
      },
      stream: await pitr.streamState(),
      slot: await pitr.slot(),
      window: await pitr.window(),
      current: pitr.current,
      bases: await pitr.bases(),
      recoveries: (await pitr.recoveries()).slice(0, 20),
      points: pitrCfg.enabled ? await pitr.points(50) : [],
    };
  });

  app.post('/admin/v1/backups/pitr/base', async (req, reply) => {
    const admin = await requireService(ctx, req);
    requirePitr();
    notBusy();
    await pitr.requireStreaming();
    const id = newId();
    await audit(ctx, req, admin, 'pitr.base.create', id);
    background('base backup', pitr.createBase('manual', id));
    return reply.code(202).send({ status: 'started', id });
  });

  app.delete('/admin/v1/backups/pitr/base/:id', async (req, reply) => {
    const admin = await requireService(ctx, req);
    const { id } = req.params as { id: string };
    await pitr.removeBase(id);
    await audit(ctx, req, admin, 'pitr.base.delete', id);
    return reply.code(204).send();
  });

  app.post('/admin/v1/backups/pitr/points', async (req, reply) => {
    const admin = await requireService(ctx, req);
    requirePitr();
    const name = String((req.body as { name?: unknown } | undefined)?.name ?? '');
    const point = await pitr.createPoint(name, admin.sub ?? 'service_role');
    await audit(ctx, req, admin, 'pitr.point.create', String(point.id), { name: point.name });
    return reply.code(201).send(point);
  });

  app.post('/admin/v1/backups/pitr/recover', async (req, reply) => {
    const admin = await requireService(ctx, req);
    requirePitr();
    const b = (req.body ?? {}) as { target_time?: unknown; point_id?: unknown; directory?: unknown };
    let target: string | undefined;
    let pointId: number | undefined;
    if (b.point_id !== undefined) {
      pointId = Number(b.point_id);
      if (!Number.isInteger(pointId)) throw new ApiError(400, 'point_id must be an integer');
    } else {
      // Require an explicit time zone: a recovery an hour off is a silent disaster.
      if (typeof b.target_time !== 'string' || !/(Z|[+-]\d{2}:?\d{2})$/.test(b.target_time))
        throw new ApiError(400, 'target_time must be an ISO 8601 time with a time zone, e.g. 2026-11-23T14:05:00Z');
      if (Number.isNaN(Date.parse(b.target_time))) throw new ApiError(400, 'target_time is not a valid time');
      target = b.target_time;
    }
    if (b.directory !== undefined && (typeof b.directory !== 'string' || !b.directory.startsWith('/')))
      throw new ApiError(400, 'directory must be an absolute path');
    notBusy();
    // The target, window and folder are checked before answering; the work itself runs in the background.
    const { id, done } = await pitr.startPrepare({ target, pointId, directory: b.directory as string | undefined });
    await audit(ctx, req, admin, 'pitr.recover', id, {
      target_time: target ?? null,
      point_id: pointId ?? null,
      directory: b.directory ?? null,
    });
    background('recovery', done);
    return reply.code(202).send({ status: 'started', id });
  });

  app.post('/admin/v1/backups/pitr/drill', async (req, reply) => {
    const admin = await requireService(ctx, req);
    requirePitr();
    notBusy();
    const { id, done } = await pitr.startDrill();
    await audit(ctx, req, admin, 'pitr.drill', id);
    background('recovery drill', done);
    return reply.code(202).send({ status: 'started', id });
  });

  app.get('/admin/v1/backups/pitr/recoveries/:id', async (req) => {
    await requireService(ctx, req);
    return pitr.recovery((req.params as { id: string }).id);
  });

  app.delete('/admin/v1/backups/pitr/slot', async (req, reply) => {
    const admin = await requireService(ctx, req);
    await pitr.dropSlot();
    await audit(ctx, req, admin, 'pitr.slot.drop', pitrCfg.slot);
    return reply.code(204).send();
  });
}
