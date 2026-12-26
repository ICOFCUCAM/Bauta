import type { FastifyInstance } from 'fastify';
import type { BackupService } from '../backup/service.js';
import type { PitrService } from '../backup/pitr.js';
import type { OffsiteVerifier } from '../backup/offsite-verify.js';
import type { AuditAnchors } from '../sentinel/audit-anchor.js';
import { requireService, type Ctx } from '../context.js';

/** One row of the shared scheduler view (M2.7). */
export interface ScheduleView {
  kind: 'sql_cron' | 'function' | 'workflow' | 'system';
  id: string;
  name: string;
  schedule: string;
  enabled: boolean;
  next_run_at: string | null;
  /** A retry of a failed occurrence waiting to run, before next_run_at. */
  retry_at: string | null;
  last_run_at: string | null;
  last_status: 'succeeded' | 'failed' | null;
  /** Retries after a failed attempt; null where retries don't apply. */
  max_retries: number | null;
  failures_24h: number | null;
  /** Where Studio shows it. */
  href: string | null;
}

const iso = (d: Date | string | null | undefined) => (d ? new Date(d).toISOString() : null);

/**
 * GET /admin/v1/schedules: every schedule on the project in one list, whichever scheduler runs it:
 * SQL cron jobs, scheduled functions, scheduled workflows, and BautaBase's own (backups, PITR base
 * backups and drills, off-site checks). Each scheduler still runs its own jobs once across servers.
 */
export function scheduleRoutes(
  app: FastifyInstance,
  ctx: Ctx,
  deps: { backups: BackupService; pitr: PitrService; offsite: OffsiteVerifier; anchors?: AuditAnchors },
) {
  app.get('/admin/v1/schedules', async (req) => {
    await requireService(ctx, req);
    const db = ctx.db;
    const out: ScheduleView[] = [];

    const cron = await db.query(
      `SELECT j.id, j.name, j.schedule, j.enabled, j.next_run_at, j.last_run_at, j.last_status, j.max_retries, j.retry_at,
              (SELECT count(*)::int FROM bauta.cron_runs r WHERE r.job_id = j.id AND r.status = 'failed'
                  AND r.started_at > now() - interval '1 day') AS failures
         FROM bauta.cron_jobs j ORDER BY j.name`,
    );
    for (const j of cron.rows)
      out.push({
        kind: 'sql_cron',
        id: j.id,
        name: j.name,
        schedule: j.schedule,
        enabled: j.enabled,
        next_run_at: iso(j.next_run_at),
        retry_at: iso(j.retry_at),
        last_run_at: iso(j.last_run_at),
        last_status: j.last_status === 'succeeded' || j.last_status === 'failed' ? j.last_status : null,
        max_retries: j.max_retries,
        failures_24h: j.failures,
        href: `#/database/~cron?job=${j.id}`,
      });

    const fns = await db.query(
      `SELECT s.id, s.function, s.name, s.cron, s.enabled, s.next_run_at, s.last_run_at, s.last_status, s.last_error,
              s.max_retries, s.retry_at,
              (SELECT count(*)::int FROM bauta.function_schedule_runs r WHERE r.schedule_id = s.id
                  AND (r.status >= 400 OR r.error IS NOT NULL) AND r.started_at > now() - interval '1 day') AS failures
         FROM bauta.function_schedules s ORDER BY s.function, s.name`,
    );
    for (const s of fns.rows)
      out.push({
        kind: 'function',
        id: s.id,
        name: `${s.function}/${s.name}`,
        schedule: s.cron,
        enabled: s.enabled,
        next_run_at: iso(s.next_run_at),
        retry_at: iso(s.retry_at),
        last_run_at: iso(s.last_run_at),
        last_status:
          s.last_status === null && !s.last_error
            ? null
            : Number(s.last_status) >= 400 || s.last_error
              ? 'failed'
              : 'succeeded',
        max_retries: s.max_retries,
        failures_24h: s.failures,
        href: `#/functions/${encodeURIComponent(s.function)}`,
      });

    const wfs = await db.query(
      `SELECT w.id, w.name, w.trigger->>'cron' AS cron, w.enabled, w.next_run_at, w.max_attempts,
              (SELECT row_to_json(r) FROM (SELECT status, created_at FROM bauta.workflow_runs r
                  WHERE r.workflow_id = w.id ORDER BY r.created_at DESC LIMIT 1) r) AS last,
              (SELECT count(*)::int FROM bauta.workflow_runs r WHERE r.workflow_id = w.id AND r.status = 'failed'
                  AND r.created_at > now() - interval '1 day') AS failures
         FROM bauta.workflows w WHERE w.trigger->>'type' = 'schedule' ORDER BY w.name`,
    );
    for (const w of wfs.rows)
      out.push({
        kind: 'workflow',
        id: w.id,
        name: w.name,
        schedule: w.cron,
        enabled: w.enabled,
        next_run_at: iso(w.next_run_at),
        retry_at: null,
        last_run_at: iso(w.last?.created_at),
        last_status: w.last?.status === 'succeeded' || w.last?.status === 'failed' ? w.last.status : null,
        // A workflow run is tried again from the failed step, up to its attempts.
        max_retries: Number(w.max_attempts) - 1,
        failures_24h: w.failures,
        href: '#/workflows',
      });

    // BautaBase's own schedules: shown so that everything that runs by itself is in one place.
    const { backups, pitr, offsite, anchors } = deps;
    const bk = ctx.cfg.backups;
    if (bk.enabled && bk.schedule)
      out.push({
        ...system('backups', 'Daily backups', bk.schedule, '#/backups'),
        next_run_at: iso(await backups.nextRunAt().catch(() => null)),
        last_run_at: backups.stats.lastSuccessAt ? new Date(backups.stats.lastSuccessAt).toISOString() : null,
        last_status: backups.stats.lastSuccessAt ? 'succeeded' : null,
      });
    if (bk.pitr.enabled) {
      out.push({
        ...system('pitr-base', 'Point-in-time recovery base backups', bk.pitr.baseSchedule, '#/backups'),
        next_run_at: iso(await pitr.nextBaseAt().catch(() => null)),
      });
      if (bk.pitr.drillSchedule) {
        const drills = (await pitr.recoveries().catch(() => [])).filter((r) => r.kind === 'drill' && r.scheduled);
        const last = drills.find((d) => d.state !== 'running');
        out.push({
          ...system('pitr-drill', 'Point-in-time recovery drills', bk.pitr.drillSchedule, '#/backups'),
          next_run_at: iso(await pitr.nextDrillAt().catch(() => null)),
          last_run_at: iso(last?.started_at),
          last_status: last ? (last.state === 'failed' ? 'failed' : 'succeeded') : null,
        });
      }
    }
    if (offsite.configured && bk.offsiteVerifySchedule) {
      const [last] = await offsite.history(1).catch(() => []);
      out.push({
        ...system('offsite-verify', 'Off-site backup checks', bk.offsiteVerifySchedule, '#/backups'),
        next_run_at: iso(await offsite.nextAt().catch(() => null)),
        last_run_at: iso(last?.started_at),
        last_status: last?.finished_at ? (last.ok ? 'succeeded' : 'failed') : null,
      });
    }
    if (anchors?.configured) {
      const a = anchors.cfg();
      const [w] = await anchors.history(1, 'write').catch(() => []);
      const [c] = await anchors.history(1, 'check').catch(() => []);
      if (a.schedule)
        out.push({
          ...system('audit-anchor', 'Audit anchors to the locked bucket', a.schedule, '#/sentinel'),
          next_run_at: iso(await anchors.nextWriteAt().catch(() => null)),
          last_run_at: iso(w?.created_at),
          last_status: w ? (w.ok ? 'succeeded' : 'failed') : null,
        });
      if (a.checkSchedule)
        out.push({
          ...system(
            'audit-anchor-check',
            'Audit chains checked against the newest anchor',
            a.checkSchedule,
            '#/sentinel',
          ),
          next_run_at: iso(await anchors.nextCheckAt().catch(() => null)),
          last_run_at: iso(c?.created_at),
          last_status: c && c.ok !== null ? (c.ok ? 'succeeded' : 'failed') : null,
        });
    }
    return { schedules: out };
  });
}

const system = (id: string, name: string, schedule: string, href: string): ScheduleView => ({
  kind: 'system',
  id,
  name,
  schedule,
  enabled: true,
  next_run_at: null,
  retry_at: null,
  last_run_at: null,
  last_status: null,
  max_retries: null,
  failures_24h: null,
  href,
});
