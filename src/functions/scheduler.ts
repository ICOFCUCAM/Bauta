import type { Ctx } from '../context.js';
import { nextRun, parseCron } from './cron.js';

export interface ScheduleRow {
  id: string;
  function: string;
  name: string;
  cron: string;
  method: string;
  body: unknown;
}

const BATCH = 20;

/**
 * Runs scheduled functions. Any number of servers can run a scheduler: each
 * due job is claimed with `FOR UPDATE SKIP LOCKED` and moved to its next run
 * time in the same transaction, so exactly one server runs each occurrence.
 * Runs missed while every server was down happen once, not once per miss.
 */
export class FunctionScheduler {
  private timer?: NodeJS.Timeout;
  private running = false;
  private inflight = new Set<Promise<unknown>>();

  constructor(
    private ctx: Ctx,
    private run: (s: ScheduleRow) => Promise<{ status: number; error?: string }>,
  ) {}

  start(intervalMs = 15_000) {
    this.timer = setInterval(() => void this.tick(), intervalMs);
    this.timer.unref();
  }

  async stop() {
    if (this.timer) clearInterval(this.timer);
    await Promise.allSettled([...this.inflight]);
  }

  /** Claim and start every due job. Returns how many were started. */
  async tick(): Promise<number> {
    if (this.running) return 0;
    this.running = true;
    try {
      const due = await this.claim();
      for (const s of due) {
        const p = this.execute(s).finally(() => this.inflight.delete(p));
        this.inflight.add(p);
      }
      return due.length;
    } catch (e) {
      this.ctx.log.warn({ err: e }, 'function scheduler tick failed');
      return 0;
    } finally {
      this.running = false;
    }
  }

  private async claim(): Promise<ScheduleRow[]> {
    const client = await this.ctx.db.pool.connect();
    try {
      await client.query('BEGIN');
      const { rows } = await client.query<ScheduleRow>(
        `SELECT id, function, name, cron, method, body FROM bauta.function_schedules
          WHERE enabled AND next_run_at <= now()
          ORDER BY next_run_at LIMIT $1 FOR UPDATE SKIP LOCKED`,
        [BATCH],
      );
      // The database's clock, as for "due" above: computing the next run from this server's clock,
      // when it runs behind the database's, could give back the occurrence just claimed, which the
      // next tick would then run again.
      const now = (await client.query<{ t: Date }>(`SELECT now() AS t`)).rows[0].t;
      const claimed: ScheduleRow[] = [];
      for (const s of rows) {
        let next: Date | null = null;
        try {
          next = nextRun(parseCron(s.cron), now);
        } catch {
          // Validated on write, so only reachable if edited by hand in SQL: switch it off.
        }
        await client.query(
          `UPDATE bauta.function_schedules
              SET next_run_at = coalesce($2, next_run_at), enabled = $3, last_run_at = now(),
                  last_error = CASE WHEN $3 THEN last_error ELSE 'invalid cron expression' END
            WHERE id = $1`,
          [s.id, next, next !== null],
        );
        if (next) claimed.push(s);
      }
      await client.query('COMMIT');
      return claimed;
    } catch (e) {
      await client.query('ROLLBACK').catch(() => {});
      throw e;
    } finally {
      client.release();
    }
  }

  private async execute(s: ScheduleRow) {
    let status = 0;
    let error: string | null = null;
    const started = performance.now();
    const runId = await this.ctx.db
      .query<{ id: string }>(`INSERT INTO bauta.function_schedule_runs (schedule_id) VALUES ($1) RETURNING id`, [s.id])
      .then((r) => r.rows[0]?.id ?? null)
      .catch(() => null);
    try {
      const r = await this.run(s);
      status = r.status;
      error = r.error ?? null;
    } catch (e) {
      status = (e as { statusCode?: number }).statusCode ?? 500;
      error = (e as Error).message;
    }
    await this.ctx.db
      .query(`UPDATE bauta.function_schedules SET last_status = $2, last_error = $3 WHERE id = $1`, [
        s.id,
        status,
        error?.slice(0, 2000) ?? null,
      ])
      .catch(() => {});
    if (runId)
      await this.ctx.db
        .query(
          `UPDATE bauta.function_schedule_runs SET finished_at = now(), status = $2, error = $3, duration_ms = $4 WHERE id = $1`,
          [runId, status, error?.slice(0, 2000) ?? null, Math.round(performance.now() - started)],
        )
        .then(() =>
          this.ctx.db.query(
            `DELETE FROM bauta.function_schedule_runs WHERE schedule_id = $1 AND id < (
               SELECT min(id) FROM (SELECT id FROM bauta.function_schedule_runs WHERE schedule_id = $1 ORDER BY id DESC LIMIT 200) k)`,
            [s.id],
          ),
        )
        .catch(() => {});
  }
}
