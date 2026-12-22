-- 0054: importing users from Supabase (Authentication → Import). One row per run: where from
-- (never the password in the connection string), what was asked, progress and the report.

CREATE TABLE IF NOT EXISTS bauta.auth_imports (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  source      jsonb NOT NULL,
  options     jsonb NOT NULL DEFAULT '{}'::jsonb,
  status      text NOT NULL DEFAULT 'running' CHECK (status IN ('running', 'done', 'failed')),
  report      jsonb NOT NULL DEFAULT '{}'::jsonb,
  error       text,
  created_by  text,
  started_at  timestamptz NOT NULL DEFAULT now(),
  finished_at timestamptz
);
CREATE INDEX IF NOT EXISTS auth_imports_started_idx ON bauta.auth_imports (started_at DESC);
