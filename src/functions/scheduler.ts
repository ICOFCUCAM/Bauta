import type { Ctx } from '../context.js';
import { nextRun, parseCron } from './cron.js';
import { claimKind, idempotencyKey, retryDelay } from './retry.js';

export interface ScheduleRow {
  id: string;
  function: string;
  name: string;
  cron: string;
  method: string;
  body: unknown;
  max_retries?: number;
  retry_backoff_sec?: number;
  /** Set by the scheduler: which attempt of which occurrence this run is (M2.7). */
  attempt?: number;
  occurrence?: Date;
  trigger?: 'schedule' | 'retry' | 'manual';
  /** Sent to the function as x-bauta-idempotency-key: the same for every attempt of one occurrence. */
  idempotency_key?: string;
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
      const { rows } = await client.query<
        ScheduleRow & { next_run_at: Date; retry_at: Date | null; retry_attempt: number; occurrence_at: Date | null }
      >(
        `SELECT id, function, name, cron, method, body, max_retries, retry_backoff_sec,
                next_run_at, retry_at, retry_attempt, occurrence_at
           FROM bauta.function_schedules
          WHERE enabled AND (next_run_at <= now() OR retry_at <= now())
          ORDER BY least(next_run_at, coalesce(retry_at, next_run_at)) LIMIT $1 FOR UPDATE SKIP LOCKED`,
        [BATCH],
      );
      // The database's clock, as for "due" above: computing the next run from this server's clock,
      // when it runs behind the database's, could give back the occurrence just claimed, which the
      // next tick would then run again.
      const now = (await client.query<{ t: Date }>(`SELECT now() AS t`)).rows[0].t;
      const claimed: ScheduleRow[] = [];
      for (const s of rows) {
        const k = claimKind({ ...s, now });
        const run: ScheduleRow = {
          id: s.id,
          function: s.function,
          name: s.name,
          cron: s.cron,
          method: s.method,
          body: s.body,
          max_retries: s.max_retries,
          retry_backoff_sec: s.retry_backoff_sec,
          attempt: k.attempt,
          occurrence: k.occurrence,
          trigger: k.kind,
          idempotency_key: idempotencyKey(s.id, k.occurrence),
        };
        if (k.kind === 'retry') {
          await client.query(`UPDATE bauta.function_schedules SET retry_at = NULL, last_run_at = now() WHERE id = $1`, [
            s.id,
          ]);
          claimed.push(run);
          continue;
        }
        let next: Date | null = null;
        try {
          next = nextRun(parseCron(s.cron), now);
        } catch {
          // Validated on write, so only reachable if edited by hand in SQL: switch it off.
        }
        // A new occurrence replaces a retry of the previous one that is still waiting.
        await client.query(
          `UPDATE bauta.function_schedules
              SET next_run_at = coalesce($2, next_run_at), enabled = $3, last_run_at = now(),
                  occurrence_at = $4, retry_at = NULL, retry_attempt = 0,
                  last_error = CASE WHEN $3 THEN last_error ELSE 'invalid cron expression' END
            WHERE id = $1`,
          [s.id, next, next !== null, k.occurrence],
        );
        if (next) claimed.push(run);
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
      .query<{ id: string }>(
        `INSERT INTO bauta.function_schedule_runs (schedule_id, attempt, occurrence_at, trigger)
         VALUES ($1, $2, $3, $4) RETURNING id`,
        [s.id, s.attempt ?? 1, s.occurrence ?? null, s.trigger ?? 'schedule'],
      )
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
    // A failed attempt is tried again (max_retries), unless a newer occurrence has started since.
    const failed = status >= 400 || status === 0 || error !== null;
    const delay = failed && s.occurrence ? retryDelay(policy(s), s.attempt ?? 1) : null;
    if (delay !== null)
      await this.ctx.db
        .query(
          `UPDATE bauta.function_schedules SET retry_at = now() + make_interval(secs => $2), retry_attempt = $3
            WHERE id = $1 AND occurrence_at = $4 AND enabled`,
          [s.id, delay, (s.attempt ?? 1) + 1, s.occurrence],
        )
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

const policy = (s: ScheduleRow) => ({ max_retries: s.max_retries ?? 0, retry_backoff_sec: s.retry_backoff_sec ?? 30 });
