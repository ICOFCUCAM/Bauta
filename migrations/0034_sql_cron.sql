-- SQL cron jobs (gap batch 4): SQL run on a schedule by Bauta's servers, with a run history.
-- Each due run is claimed with FOR UPDATE SKIP LOCKED, so one server runs each occurrence.
CREATE TABLE IF NOT EXISTS bauta.cron_jobs (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name         text NOT NULL UNIQUE CHECK (length(name) BETWEEN 1 AND 100),
  schedule     text NOT NULL,
  command      text NOT NULL CHECK (length(command) BETWEEN 1 AND 100000),
  timeout_sec  int NOT NULL DEFAULT 60 CHECK (timeout_sec BETWEEN 1 AND 3600),
  enabled      boolean NOT NULL DEFAULT true,
  next_run_at  timestamptz,
  last_run_at  timestamptz,
  last_status  text CHECK (last_status IN ('succeeded', 'failed')),
  created_at   timestamptz NOT NULL DEFAULT now(),
  created_by   text,
  updated_at   timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS cron_jobs_due ON bauta.cron_jobs (next_run_at) WHERE enabled;

CREATE TABLE IF NOT EXISTS bauta.cron_runs (
  id           bigserial PRIMARY KEY,
  job_id       uuid NOT NULL REFERENCES bauta.cron_jobs(id) ON DELETE CASCADE,
  started_at   timestamptz NOT NULL DEFAULT now(),
  finished_at  timestamptz,
  status       text NOT NULL CHECK (status IN ('running', 'succeeded', 'failed')),
  trigger      text NOT NULL DEFAULT 'schedule' CHECK (trigger IN ('schedule', 'manual')),
  rows         bigint,
  message      text,
  duration_ms  int
);
CREATE INDEX IF NOT EXISTS cron_runs_job ON bauta.cron_runs (job_id, started_at DESC);

REVOKE ALL ON bauta.cron_jobs, bauta.cron_runs FROM PUBLIC, anon, authenticated, service_role;
