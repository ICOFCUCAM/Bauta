-- 0039: pipelines (gap batch 8): copy changes from a publication's tables to another database or an
-- HTTP endpoint, read from a logical replication slot so nothing is missed across restarts.

CREATE TABLE IF NOT EXISTS bauta.pipelines (
  id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name              text NOT NULL UNIQUE CHECK (name ~ '^[a-z0-9][a-z0-9_-]{0,62}$'),
  publication       text NOT NULL,
  -- {type: 'postgres', schema, host, dbname, ...} or {type: 'http', url, headers}; no secrets.
  destination       jsonb NOT NULL,
  -- The destination's secret (a connection password or a signing secret), sealed.
  secret            text,
  slot_name         text NOT NULL UNIQUE CHECK (slot_name ~ '^bauta_pipe_[0-9a-f]{16}$'),
  enabled           boolean NOT NULL DEFAULT true,
  status            text NOT NULL DEFAULT 'starting'
                      CHECK (status IN ('starting', 'copying', 'streaming', 'retrying', 'paused', 'failed')),
  last_error        text,
  batch_size        int NOT NULL DEFAULT 1000 CHECK (batch_size BETWEEN 1 AND 50000),
  changes_delivered bigint NOT NULL DEFAULT 0,
  last_delivery_at  timestamptz,
  last_lsn          pg_lsn,
  created_by        text,
  created_at        timestamptz NOT NULL DEFAULT now(),
  updated_at        timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS bauta.pipeline_tables (
  pipeline_id uuid NOT NULL REFERENCES bauta.pipelines (id) ON DELETE CASCADE,
  schema_name text NOT NULL,
  table_name  text NOT NULL,
  state       text NOT NULL DEFAULT 'copying' CHECK (state IN ('copying', 'ready', 'error')),
  rows_copied bigint NOT NULL DEFAULT 0,
  error       text,
  updated_at  timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (pipeline_id, schema_name, table_name)
);

CREATE TABLE IF NOT EXISTS bauta.pipeline_log (
  id          bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  pipeline_id uuid NOT NULL REFERENCES bauta.pipelines (id) ON DELETE CASCADE,
  at          timestamptz NOT NULL DEFAULT now(),
  level       text NOT NULL CHECK (level IN ('info', 'warn', 'error')),
  message     text NOT NULL
);
CREATE INDEX IF NOT EXISTS pipeline_log_by_pipeline ON bauta.pipeline_log (pipeline_id, id DESC);

REVOKE ALL ON bauta.pipelines, bauta.pipeline_tables, bauta.pipeline_log FROM PUBLIC, anon, authenticated, service_role;
