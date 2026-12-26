import type { FastifyInstance } from 'fastify';
import { audit, requireService, type Ctx } from '../context.js';
import { ApiError } from '../rest/query.js';
import type { PitrService } from './pitr.js';
import type { OffsiteVerifier } from './offsite-verify.js';
import { BackupService } from './service.js';

/**
 * Backups API (service key). Long operations run in the background and
 * return 202; poll GET /admin/v1/backups for progress.
 */
export function backupRoutes(
  app: FastifyInstance,
  ctx: Ctx,
  backups: BackupService,
  pitr: PitrService,
  verifier?: OffsiteVerifier,
) {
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
    return {
      location: backups.offsite?.location ?? null,
      backups: await backups.listOffsite(),
      verify_schedule: cfg.offsiteVerifySchedule,
      next_verification_at: (await verifier?.nextAt())?.toISOString() ?? null,
      verifications: (await verifier?.history(5)) ?? [],
    };
  });

  /** Read every off-site copy back and check it now (M2.3); the result is in /offsite/verifications. */
  app.post('/admin/v1/backups/offsite/verify', async (req, reply) => {
    const admin = await requireService(ctx, req);
    if (!verifier?.configured)
      throw new ApiError(400, 'Off-site backups are not configured (BACKUP_S3_BUCKET)', 'offsite_off');
    await audit(ctx, req, admin, 'backup.offsite.verify', null);
    background('off-site check', verifier.run('manual'));
    return reply.code(202).send({ status: 'started' });
  });

  app.get('/admin/v1/backups/offsite/verifications', async (req) => {
    await requireService(ctx, req);
    return (await verifier?.history(Number((req.query as { limit?: string }).limit) || 20)) ?? [];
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
        drill_schedule: pitrCfg.drillSchedule,
        next_drill_at: (await pitr.nextDrillAt())?.toISOString() ?? null,
        retention_days: pitrCfg.retentionDays,
        encrypted: Boolean(cfg.encryptionKey),
        separate_replication_role: pitrCfg.replicationUrl !== ctx.cfg.databaseUrl,
      },
      stream: await pitr.streamState(),
      offsite: pitr.offsite?.state ?? null,
      objectives: pitrCfg.enabled ? await pitr.objectives() : null,
      slot: await pitr.slot(),
      window: await pitr.window(),
      current: pitr.current,
      bases: await pitr.bases(),
      recoveries: (await pitr.recoveries()).slice(0, 20),
      points: pitrCfg.enabled ? await pitr.points(50) : [],
      // While it is off: what turning it on needs (it can't be switched on at runtime, see docs/backups.md).
      readiness: pitrCfg.enabled ? null : await pitrReadiness(ctx),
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

  /** A target_time (with an explicit time zone) or a point_id. */
  const parseTarget = (b: { target_time?: unknown; point_id?: unknown }): { target?: string; pointId?: number } => {
    if (b.point_id !== undefined) {
      const pointId = Number(b.point_id);
      if (!Number.isInteger(pointId)) throw new ApiError(400, 'point_id must be an integer');
      return { pointId };
    }
    // Require an explicit time zone: a recovery an hour off is a silent disaster.
    if (typeof b.target_time !== 'string' || !/(Z|[+-]\d{2}:?\d{2})$/.test(b.target_time))
      throw new ApiError(400, 'target_time must be an ISO 8601 time with a time zone, e.g. 2026-11-23T14:05:00Z');
    if (Number.isNaN(Date.parse(b.target_time))) throw new ApiError(400, 'target_time is not a valid time');
    return { target: b.target_time };
  };

  app.post('/admin/v1/backups/pitr/recover', async (req, reply) => {
    const admin = await requireService(ctx, req);
    requirePitr();
    const b = (req.body ?? {}) as { target_time?: unknown; point_id?: unknown; directory?: unknown };
    const { target, pointId } = parseTarget(b);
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

  /**
   * One-click restore to a moment (gap batch 9): into a new database, or in place after a safety
   * backup. Validated before answering; the recovery and the restore run in the background.
   */
  app.post('/admin/v1/backups/pitr/restore', async (req, reply) => {
    const admin = await requireService(ctx, req);
    requirePitr();
    const b = (req.body ?? {}) as {
      target_time?: unknown;
      point_id?: unknown;
      mode?: unknown;
      database?: unknown;
      confirm?: unknown;
    };
    const target = parseTarget(b);
    if (b.mode !== 'new_database' && b.mode !== 'in_place')
      throw new ApiError(400, 'mode must be new_database or in_place');
    if (b.mode === 'in_place' && b.confirm !== 'restore')
      throw new ApiError(
        400,
        'An in-place restore replaces every table with its state at that moment: confirm by sending confirm "restore"',
        'confirmation_required',
      );
    if (
      b.database !== undefined &&
      (b.mode !== 'new_database' || typeof b.database !== 'string' || !/^[a-z_][a-z0-9_]{0,62}$/.test(b.database))
    )
      throw new ApiError(400, 'database (new_database only) must be lowercase letters, digits and _');
    notBusy();
    const { id, done } = await pitr.startRestore(
      { ...target, mode: b.mode, database: b.database as string | undefined },
      backups,
    );
    await audit(ctx, req, admin, 'pitr.restore', id, {
      target_time: target.target ?? null,
      point_id: target.pointId ?? null,
      mode: b.mode,
      database: b.database ?? null,
    });
    background(
      'point-in-time restore',
      done.then(async (rec) => {
        // In place, the audit log went back to the target too: record the restore again, and
        // reload the schema the API serves.
        if (rec.mode === 'in_place' && rec.state === 'completed') {
          await ctx.schema.load();
          await audit(ctx, req, admin, 'pitr.restore.completed', id, {
            target_time: rec.target_time,
            safety_backup: rec.safety_backup ?? null,
          });
        }
      }),
    );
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

/**
 * What turning point-in-time recovery on needs, checked against the database now. PITR is not a
 * runtime switch: it streams WAL over a replication connection from a slot it creates, which
 * needs wal_level = replica (a PostgreSQL restart) and a role with REPLICATION, and a slot left
 * behind by switching it off keeps WAL on the database server until dropped. So it stays an
 * environment setting (PITR_ENABLED), and Studio lists these checks and the exact steps.
 */
export async function pitrReadiness(ctx: Ctx) {
  const { rows } = await ctx.db.query(
    `SELECT current_setting('wal_level') AS wal_level,
            current_setting('max_wal_senders')::int AS senders,
            current_setting('max_replication_slots')::int AS slots,
            (SELECT count(*)::int FROM pg_replication_slots) AS used_slots,
            current_user AS me,
            (SELECT rolreplication OR rolsuper FROM pg_roles WHERE rolname = current_user) AS replication`,
  );
  const r = rows[0] as {
    wal_level: string;
    senders: number;
    slots: number;
    used_slots: number;
    me: string;
    replication: boolean;
  };
  const separate = ctx.cfg.backups.pitr.replicationUrl !== ctx.cfg.databaseUrl;
  const checks = [
    {
      id: 'wal_level',
      ok: r.wal_level !== 'minimal',
      label: `wal_level is ${r.wal_level}`,
      fix: 'Set wal_level = replica in postgresql.conf, then restart PostgreSQL.',
    },
    {
      id: 'wal_senders',
      ok: r.senders >= 2,
      label: `max_wal_senders is ${r.senders}`,
      fix: 'Set max_wal_senders = 10 in postgresql.conf, then restart PostgreSQL.',
    },
    {
      id: 'replication_slots',
      ok: r.slots > r.used_slots,
      label: `${r.used_slots} of ${r.slots} replication slots in use`,
      fix: 'Raise max_replication_slots in postgresql.conf, then restart PostgreSQL.',
    },
    {
      id: 'replication_role',
      // A separate PITR_REPLICATION_URL logs in as its own role, checked when streaming starts.
      ok: separate || r.replication,
      label: separate
        ? 'Streams with its own role (PITR_REPLICATION_URL)'
        : `${r.me} ${r.replication ? 'may' : 'may not'} stream WAL (REPLICATION)`,
      fix: `ALTER ROLE ${r.me} REPLICATION; (or set PITR_REPLICATION_URL to a role that has it), and allow it a replication line in pg_hba.conf.`,
    },
  ];
  return {
    checks,
    steps: [
      ...checks.filter((c) => !c.ok).map((c) => c.fix),
      'Set PITR_ENABLED=true in the environment of every BautaBase server (optionally PITR_BASE_SCHEDULE and PITR_RETENTION_DAYS, also in Project settings → Backups).',
      'Restart BautaBase. It creates the replication slot, starts streaming WAL and takes the first base backup at once.',
    ],
  };
}
