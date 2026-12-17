-- Logs and reports (gap batch 5).

-- Where the PostgreSQL server log collector has read up to, per log file.
CREATE TABLE IF NOT EXISTS bauta.log_sources (
  name        text PRIMARY KEY,
  "offset"    bigint NOT NULL DEFAULT 0,
  updated_at  timestamptz NOT NULL DEFAULT now()
);

-- Saved log queries (SQL over the log views).
CREATE TABLE IF NOT EXISTS bauta.log_queries (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name        text NOT NULL UNIQUE CHECK (length(name) BETWEEN 1 AND 100),
  description text,
  sql         text NOT NULL CHECK (length(sql) BETWEEN 1 AND 20000),
  created_by  text,
  created_at  timestamptz NOT NULL DEFAULT now(),
  updated_at  timestamptz NOT NULL DEFAULT now()
);

-- Custom reports: named pages of charts (metrics, request statistics or log queries).
CREATE TABLE IF NOT EXISTS bauta.reports (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name        text NOT NULL UNIQUE CHECK (length(name) BETWEEN 1 AND 100),
  description text,
  blocks      jsonb NOT NULL DEFAULT '[]' CHECK (jsonb_typeof(blocks) = 'array'),
  created_by  text,
  created_at  timestamptz NOT NULL DEFAULT now(),
  updated_at  timestamptz NOT NULL DEFAULT now()
);

-- Each run of a scheduled function (newest 200 per schedule are kept).
CREATE TABLE IF NOT EXISTS bauta.function_schedule_runs (
  id           bigserial PRIMARY KEY,
  schedule_id  uuid NOT NULL REFERENCES bauta.function_schedules(id) ON DELETE CASCADE,
  started_at   timestamptz NOT NULL DEFAULT now(),
  finished_at  timestamptz,
  status       int,
  error        text,
  duration_ms  int
);
CREATE INDEX IF NOT EXISTS function_schedule_runs_schedule ON bauta.function_schedule_runs (schedule_id, id DESC);

REVOKE ALL ON bauta.log_sources, bauta.log_queries, bauta.reports, bauta.function_schedule_runs
  FROM PUBLIC, anon, authenticated, service_role;

-- Log views for SQL over logs. Queries run as bauta_log_reader, which can read these and
-- nothing else of Bauta's: the views run with their owner's rights, the role has none of its own.
CREATE SCHEMA IF NOT EXISTS bauta_logs;
REVOKE ALL ON SCHEMA bauta_logs FROM PUBLIC;

CREATE OR REPLACE VIEW bauta_logs.logs AS
  SELECT id, at, service, level, event, request_id, trace_id, method, route, path, status, duration_ms,
         bytes_in, bytes_out, user_id, role, ip, user_agent, message, data
    FROM bauta.logs;
CREATE OR REPLACE VIEW bauta_logs.api_logs AS SELECT * FROM bauta_logs.logs WHERE service = 'api';
CREATE OR REPLACE VIEW bauta_logs.auth_logs AS SELECT * FROM bauta_logs.logs WHERE service = 'auth';
CREATE OR REPLACE VIEW bauta_logs.storage_logs AS SELECT * FROM bauta_logs.logs WHERE service = 'storage';
CREATE OR REPLACE VIEW bauta_logs.realtime_logs AS SELECT * FROM bauta_logs.logs WHERE service = 'realtime';
CREATE OR REPLACE VIEW bauta_logs.postgres_logs AS SELECT * FROM bauta_logs.logs WHERE service = 'postgres';
CREATE OR REPLACE VIEW bauta_logs.security_logs AS SELECT * FROM bauta_logs.logs WHERE service = 'security';
CREATE OR REPLACE VIEW bauta_logs.webhook_logs AS SELECT * FROM bauta_logs.logs WHERE service = 'webhooks';
CREATE OR REPLACE VIEW bauta_logs.admin_logs AS SELECT * FROM bauta_logs.logs WHERE service = 'admin';
CREATE OR REPLACE VIEW bauta_logs.function_logs AS
  SELECT id, at, function, version, method, path, status, duration_ms, error, request_id, logs
    FROM bauta.function_logs;
CREATE OR REPLACE VIEW bauta_logs.requests AS
  SELECT minute, service, route, method, status_class, count, bytes_in, bytes_out, duration_sum
    FROM bauta.request_stats;
CREATE OR REPLACE VIEW bauta_logs.metrics AS SELECT at, node, name, labels, value FROM bauta.metric_points;
CREATE OR REPLACE VIEW bauta_logs.spans AS
  SELECT trace_id, span_id, parent_id, name, service, start_at, duration_ms, status, attrs FROM bauta.spans;
CREATE OR REPLACE VIEW bauta_logs.cron_runs AS
  SELECT 'sql'::text AS kind, j.name AS job, r.started_at, r.finished_at, r.status,
         r.duration_ms, r.message, r.trigger
    FROM bauta.cron_runs r JOIN bauta.cron_jobs j ON j.id = r.job_id
  UNION ALL
  SELECT 'function', s.function || '/' || s.name, r.started_at, r.finished_at,
         CASE WHEN r.status BETWEEN 200 AND 399 THEN 'succeeded' WHEN r.finished_at IS NULL THEN 'running' ELSE 'failed' END,
         r.duration_ms, coalesce(r.error, 'HTTP ' || r.status), 'schedule'
    FROM bauta.function_schedule_runs r JOIN bauta.function_schedules s ON s.id = r.schedule_id;

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'bauta_log_reader') THEN
    CREATE ROLE bauta_log_reader NOLOGIN;
  END IF;
  EXECUTE format('GRANT bauta_log_reader TO %I', current_user);
  GRANT USAGE ON SCHEMA bauta_logs TO bauta_log_reader;
  GRANT SELECT ON ALL TABLES IN SCHEMA bauta_logs TO bauta_log_reader;
EXCEPTION WHEN insufficient_privilege THEN
  -- Without CREATEROLE, SQL over logs needs sql:read (it then runs read-only as the owner).
  RAISE NOTICE 'bauta_log_reader was not set up: %', SQLERRM;
END $$;
