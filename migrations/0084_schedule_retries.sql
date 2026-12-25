-- M2.7: retries for scheduled functions and SQL cron jobs.
-- A failed occurrence is tried again up to max_retries times, after retry_backoff_sec, doubling
-- each time (at most a day). The next regular occurrence replaces a retry still waiting.
-- occurrence_at is the scheduled time of the occurrence being run: with the schedule's id it is
-- the idempotency key every attempt of one occurrence shares.

ALTER TABLE bauta.function_schedules
  ADD COLUMN IF NOT EXISTS max_retries       int NOT NULL DEFAULT 0 CHECK (max_retries BETWEEN 0 AND 10),
  ADD COLUMN IF NOT EXISTS retry_backoff_sec int NOT NULL DEFAULT 30 CHECK (retry_backoff_sec BETWEEN 1 AND 86400),
  ADD COLUMN IF NOT EXISTS occurrence_at     timestamptz,
  ADD COLUMN IF NOT EXISTS retry_at          timestamptz,
  ADD COLUMN IF NOT EXISTS retry_attempt     int NOT NULL DEFAULT 0;
ALTER TABLE bauta.function_schedule_runs
  ADD COLUMN IF NOT EXISTS attempt       int NOT NULL DEFAULT 1,
  ADD COLUMN IF NOT EXISTS occurrence_at timestamptz,
  ADD COLUMN IF NOT EXISTS trigger       text NOT NULL DEFAULT 'schedule'
    CHECK (trigger IN ('schedule', 'manual', 'retry'));

ALTER TABLE bauta.cron_jobs
  ADD COLUMN IF NOT EXISTS max_retries       int NOT NULL DEFAULT 0 CHECK (max_retries BETWEEN 0 AND 10),
  ADD COLUMN IF NOT EXISTS retry_backoff_sec int NOT NULL DEFAULT 30 CHECK (retry_backoff_sec BETWEEN 1 AND 86400),
  ADD COLUMN IF NOT EXISTS occurrence_at     timestamptz,
  ADD COLUMN IF NOT EXISTS retry_at          timestamptz,
  ADD COLUMN IF NOT EXISTS retry_attempt     int NOT NULL DEFAULT 0;
ALTER TABLE bauta.cron_runs
  ADD COLUMN IF NOT EXISTS attempt       int NOT NULL DEFAULT 1,
  ADD COLUMN IF NOT EXISTS occurrence_at timestamptz;
ALTER TABLE bauta.cron_runs DROP CONSTRAINT IF EXISTS cron_runs_trigger_check;
ALTER TABLE bauta.cron_runs ADD CONSTRAINT cron_runs_trigger_check CHECK (trigger IN ('schedule', 'manual', 'retry'));

CREATE INDEX IF NOT EXISTS function_schedules_retry ON bauta.function_schedules (retry_at) WHERE retry_at IS NOT NULL;
CREATE INDEX IF NOT EXISTS cron_jobs_retry ON bauta.cron_jobs (retry_at) WHERE retry_at IS NOT NULL;
