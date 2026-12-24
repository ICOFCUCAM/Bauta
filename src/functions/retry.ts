import { ApiError } from '../rest/query.js';

/**
 * Retries for scheduled work (M2.7): the scheduled functions and SQL cron jobs share these rules.
 *
 * Attempt 1 is the scheduled run. When it fails and max_retries allows, attempt n+1 waits
 * retry_backoff_sec * 2^(n-1) seconds, at most a day. The next regular occurrence replaces a retry
 * that is still waiting, so a job never falls behind its own schedule.
 */
export interface RetryPolicy {
  max_retries: number;
  retry_backoff_sec: number;
}

export const MAX_RETRY_DELAY_SEC = 86_400;

/** Seconds to wait before the attempt after `failedAttempt`, or null when there are no retries left. */
export function retryDelay(p: RetryPolicy, failedAttempt: number): number | null {
  if (failedAttempt > p.max_retries) return null;
  return Math.min(MAX_RETRY_DELAY_SEC, p.retry_backoff_sec * 2 ** (failedAttempt - 1));
}

/** The key every attempt of one occurrence shares: the schedule's id and the occurrence's time. */
export function idempotencyKey(scheduleId: string, occurrence: Date | string | null): string {
  const at = occurrence ? new Date(occurrence).toISOString() : 'manual';
  return `${scheduleId}:${at}`;
}

/** Validates max_retries and retry_backoff_sec from a request body into `out`. */
export function retryFields(b: Record<string, unknown>, out: Record<string, unknown>) {
  if (b.max_retries !== undefined) {
    const n = Number(b.max_retries);
    if (!Number.isInteger(n) || n < 0 || n > 10) throw new ApiError(400, 'max_retries must be 0 to 10');
    out.max_retries = n;
  }
  if (b.retry_backoff_sec !== undefined) {
    const n = Number(b.retry_backoff_sec);
    if (!Number.isInteger(n) || n < 1 || n > MAX_RETRY_DELAY_SEC)
      throw new ApiError(400, 'retry_backoff_sec must be 1 to 86400');
    out.retry_backoff_sec = n;
  }
}

/**
 * The claim step both schedulers share, run inside their claiming transaction for one due row:
 * a regular occurrence (next_run_at due) moves the schedule on and drops a waiting retry; a retry
 * keeps next_run_at. Returns the attempt to run and the occurrence it belongs to.
 */
export function claimKind(row: {
  next_run_at: Date;
  retry_at: Date | null;
  retry_attempt: number;
  occurrence_at: Date | null;
  now: Date;
}): { kind: 'schedule' | 'retry'; attempt: number; occurrence: Date } {
  if (row.next_run_at <= row.now) return { kind: 'schedule', attempt: 1, occurrence: row.next_run_at };
  return { kind: 'retry', attempt: row.retry_attempt, occurrence: row.occurrence_at ?? row.next_run_at };
}
