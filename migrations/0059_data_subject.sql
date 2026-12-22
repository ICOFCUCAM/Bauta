-- 0059: data-subject requests for a project's end users (Authentication → user → Export data /
-- Erase user). The mapping says which of the project's own columns hold a user id and what erasure
-- does to those rows; columns with a foreign key to auth.users are found without one. Erasures are
-- recorded by id and counts only: no user id, email or other personal data is kept here.

CREATE TABLE IF NOT EXISTS bauta.data_subject_columns (
  table_schema      text NOT NULL,
  table_name        text NOT NULL,
  column_name       text NOT NULL,
  action            text NOT NULL CHECK (action IN ('delete', 'set_null', 'anonymise', 'keep')),
  -- anonymise: the text columns of the matching rows overwritten with '[erased]'.
  anonymise_columns text[] NOT NULL DEFAULT '{}',
  note              text CHECK (length(note) <= 500),
  updated_by        text,
  updated_at        timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (table_schema, table_name, column_name)
);

CREATE TABLE IF NOT EXISTS bauta.erasures (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  status      text NOT NULL CHECK (status IN ('done', 'failed')),
  -- Counts per table and of sessions, identities, files; never values.
  summary     jsonb NOT NULL DEFAULT '{}'::jsonb,
  -- Stored files whose deletion failed after the commit (bucket and object id, no names).
  file_errors int NOT NULL DEFAULT 0,
  created_by  text,
  started_at  timestamptz NOT NULL DEFAULT now(),
  finished_at timestamptz
);
CREATE INDEX IF NOT EXISTS erasures_started_idx ON bauta.erasures (started_at DESC);

-- Self-service exports (AUTH_SELF_EXPORT): when each user last asked, for the rate limit.
-- Removed with the user by erasure (and by the foreign key when a user is deleted).
CREATE TABLE IF NOT EXISTS bauta.self_exports (
  user_id uuid PRIMARY KEY REFERENCES auth.users(id) ON DELETE CASCADE,
  last_at timestamptz NOT NULL DEFAULT now()
);
