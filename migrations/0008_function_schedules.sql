-- 0008: warm Edge Function instances, longer limits for streaming, and scheduled runs.

ALTER TABLE stopalava.functions
  ADD COLUMN warm_instances int NOT NULL DEFAULT 0 CHECK (warm_instances BETWEEN 0 AND 10);

-- Streaming responses (e.g. AI output) can legitimately run longer than 60 s.
ALTER TABLE stopalava.functions DROP CONSTRAINT functions_timeout_ms_check;
ALTER TABLE stopalava.functions ADD CONSTRAINT functions_timeout_ms_check CHECK (timeout_ms BETWEEN 100 AND 150000);

-- What started an invocation: 'http' or 'schedule'.
ALTER TABLE stopalava.function_logs ADD COLUMN trigger text NOT NULL DEFAULT 'http';

CREATE TABLE stopalava.function_schedules (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  function     text NOT NULL REFERENCES stopalava.functions (name) ON DELETE CASCADE,
  name         text NOT NULL CHECK (name ~ '^[a-z0-9][a-z0-9_-]{0,62}$'),
  -- Standard 5-field cron (UTC), validated by the server.
  cron         text NOT NULL CHECK (length(cron) <= 200),
  method       text NOT NULL DEFAULT 'POST' CHECK (method IN ('GET', 'POST', 'PUT', 'PATCH', 'DELETE')),
  -- Sent as the JSON request body.
  body         jsonb,
  enabled      boolean NOT NULL DEFAULT true,
  next_run_at  timestamptz NOT NULL,
  last_run_at  timestamptz,
  last_status  int,
  last_error   text,
  created_at   timestamptz NOT NULL DEFAULT now(),
  updated_at   timestamptz NOT NULL DEFAULT now(),
  UNIQUE (function, name)
);
-- The scheduler's claim query: due, enabled jobs.
CREATE INDEX function_schedules_due_idx ON stopalava.function_schedules (next_run_at) WHERE enabled;
