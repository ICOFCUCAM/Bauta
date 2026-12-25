-- Semantic search (M6.16): embedding jobs that keep a vector per row of a table's text column, fed
-- by a queue that a trigger fills in the same transaction as the row change. The trigger only
-- writes queue rows: it never calls the embedding service, so ordinary inserts, updates and
-- deletes never depend on it. The user's table is not altered; vectors live here.

CREATE TABLE bauta.embedding_jobs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name text NOT NULL UNIQUE CHECK (name ~ '^[a-z][a-z0-9_]{0,47}$'),
  schema_name text NOT NULL,
  table_name text NOT NULL,
  column_name text NOT NULL,
  -- The primary key's columns and their types (a key of several columns is stored as a JSON array).
  key_columns text[] NOT NULL CHECK (cardinality(key_columns) BETWEEN 1 AND 8),
  key_types text[] NOT NULL,
  -- Full-text configuration for the keyword half of hybrid search ('simple', 'norwegian', 'english'...).
  text_search_config regconfig NOT NULL DEFAULT 'simple',
  model text NOT NULL,
  dimensions int NOT NULL CHECK (dimensions BETWEEN 8 AND 4096),
  -- Rows less similar than this to the query are not semantic matches (cosine similarity).
  min_similarity real NOT NULL DEFAULT 0.8 CHECK (min_similarity BETWEEN 0 AND 1),
  created_by text,
  created_at timestamptz NOT NULL DEFAULT now(),
  last_error text,
  last_error_at timestamptz,
  UNIQUE (schema_name, table_name, column_name)
);

CREATE TABLE bauta.embeddings (
  job_id uuid NOT NULL REFERENCES bauta.embedding_jobs ON DELETE CASCADE,
  row_key text NOT NULL,
  embedding real[] NOT NULL,
  embedded_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (job_id, row_key)
);

-- One entry per row waiting to be embedded. A change while an entry is being worked on moves
-- enqueued_at, so the worker's result is kept but the entry stays for another pass.
CREATE TABLE bauta.embedding_queue (
  job_id uuid NOT NULL REFERENCES bauta.embedding_jobs ON DELETE CASCADE,
  row_key text NOT NULL,
  enqueued_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  next_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  attempts int NOT NULL DEFAULT 0,
  -- A worker's lease: an entry whose lease ran out (a crashed worker) is taken again.
  claimed_until timestamptz,
  last_error text,
  PRIMARY KEY (job_id, row_key)
);
CREATE INDEX embedding_queue_due ON bauta.embedding_queue (next_at);

REVOKE ALL ON bauta.embedding_jobs, bauta.embeddings, bauta.embedding_queue FROM PUBLIC, anon, authenticated, service_role;

-- A row's key as Bauta stores it: the value as text for a one-column key, otherwise a JSON array
-- of the values. The same form is built in SQL by src/search/embeddings.ts (keyOf).
CREATE OR REPLACE FUNCTION bauta.embedding_key(r jsonb, cols text[]) RETURNS text
LANGUAGE sql IMMUTABLE PARALLEL SAFE SET search_path = '' AS $$
  SELECT CASE
    WHEN EXISTS (SELECT 1 FROM unnest(cols) c WHERE r -> c IS NULL OR r -> c = 'null'::jsonb) THEN NULL
    WHEN cardinality(cols) = 1 THEN r ->> cols[1]
    ELSE (SELECT jsonb_agg(r -> c ORDER BY o) FROM unnest(cols) WITH ORDINALITY AS k(c, o))::text
  END
$$;
REVOKE ALL ON FUNCTION bauta.embedding_key(jsonb, text[]) FROM PUBLIC;

-- The row trigger. Arguments: job id, key columns (comma-free list as a text array literal), text column.
CREATE OR REPLACE FUNCTION bauta.embedding_enqueue() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE
  job uuid := TG_ARGV[0]::uuid;
  cols text[] := TG_ARGV[1]::text[];
  old_key text;
  new_key text;
BEGIN
  IF TG_OP IN ('UPDATE', 'DELETE') THEN
    old_key := bauta.embedding_key(to_jsonb(OLD), cols);
  END IF;
  IF TG_OP IN ('INSERT', 'UPDATE') THEN
    new_key := bauta.embedding_key(to_jsonb(NEW), cols);
  END IF;
  IF TG_OP = 'DELETE' OR (TG_OP = 'UPDATE' AND old_key IS DISTINCT FROM new_key) THEN
    DELETE FROM bauta.embeddings WHERE job_id = job AND row_key = old_key;
    DELETE FROM bauta.embedding_queue WHERE job_id = job AND row_key = old_key;
  END IF;
  IF TG_OP = 'DELETE' OR new_key IS NULL THEN
    RETURN NULL;
  END IF;
  IF TG_OP = 'UPDATE' AND old_key = new_key
     AND (to_jsonb(OLD) -> TG_ARGV[2]) IS NOT DISTINCT FROM (to_jsonb(NEW) -> TG_ARGV[2]) THEN
    RETURN NULL;
  END IF;
  INSERT INTO bauta.embedding_queue (job_id, row_key) VALUES (job, new_key)
  ON CONFLICT (job_id, row_key) DO UPDATE
    SET enqueued_at = clock_timestamp(), next_at = clock_timestamp(), attempts = 0, last_error = NULL;
  RETURN NULL;
END
$$;
REVOKE ALL ON FUNCTION bauta.embedding_enqueue() FROM PUBLIC;
