-- 0038: storage platform (gap batch 8): keys that sign storage URLs, vector buckets and analytics
-- buckets (an Apache Iceberg REST catalog over the bucket's files).

-- ---------------------------------------------------------------- storage URL signing keys

-- The key `legacy` stands for BAUTA_JWT_SECRET, which signed every URL before these keys existed;
-- it has no stored secret. Other secrets are sealed with a key derived from BAUTA_JWT_SECRET.
CREATE TABLE IF NOT EXISTS bauta.storage_signing_keys (
  kid          text PRIMARY KEY CHECK (kid = 'legacy' OR kid ~ '^sk_[0-9a-f]{16}$'),
  secret       text,
  status       text NOT NULL DEFAULT 'standby' CHECK (status IN ('standby', 'current', 'previous', 'revoked')),
  description  text,
  created_by   text,
  created_at   timestamptz NOT NULL DEFAULT now(),
  activated_at timestamptz,
  retired_at   timestamptz,
  revoked_at   timestamptz,
  CHECK ((kid = 'legacy') = (secret IS NULL))
);
CREATE UNIQUE INDEX IF NOT EXISTS storage_signing_keys_one_current
  ON bauta.storage_signing_keys ((true)) WHERE status = 'current';
INSERT INTO bauta.storage_signing_keys (kid, status, description, activated_at)
VALUES ('legacy', 'current', 'BAUTA_JWT_SECRET: signed every URL made before signing keys', now())
ON CONFLICT (kid) DO NOTHING;
REVOKE ALL ON bauta.storage_signing_keys FROM PUBLIC, anon, authenticated, service_role;

-- ---------------------------------------------------------------- vector buckets

-- Embeddings stored as real[]; distances are computed by pgvector when it is installed (with an
-- HNSW index per vector index), and by the functions below otherwise.
CREATE TABLE IF NOT EXISTS bauta.vector_buckets (
  name       text PRIMARY KEY CHECK (name ~ '^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$'),
  created_by text,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS bauta.vector_indexes (
  id             bigint GENERATED ALWAYS AS IDENTITY UNIQUE,
  bucket         text NOT NULL REFERENCES bauta.vector_buckets (name) ON DELETE CASCADE,
  name           text NOT NULL CHECK (name ~ '^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$'),
  dimension      int NOT NULL CHECK (dimension BETWEEN 1 AND 4096),
  metric         text NOT NULL CHECK (metric IN ('cosine', 'euclidean', 'dotproduct')),
  non_filterable text[] NOT NULL DEFAULT '{}',
  created_at     timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (bucket, name)
);
CREATE TABLE IF NOT EXISTS bauta.vectors (
  index_id   bigint NOT NULL REFERENCES bauta.vector_indexes (id) ON DELETE CASCADE,
  key        text NOT NULL CHECK (length(key) BETWEEN 1 AND 1024),
  data       real[] NOT NULL,
  metadata   jsonb NOT NULL DEFAULT '{}',
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (index_id, key)
);
CREATE INDEX IF NOT EXISTS vectors_metadata_idx ON bauta.vectors USING gin (metadata jsonb_path_ops);
REVOKE ALL ON bauta.vector_buckets, bauta.vector_indexes, bauta.vectors FROM PUBLIC, anon, authenticated, service_role;

CREATE OR REPLACE FUNCTION bauta.vec_cosine_distance(a real[], b real[]) RETURNS double precision
LANGUAGE sql IMMUTABLE PARALLEL SAFE SET search_path = '' AS $$
  SELECT 1 - sum(x::float8 * y) / nullif(sqrt(sum(x::float8 * x)) * sqrt(sum(y::float8 * y)), 0)
    FROM unnest(a, b) AS t(x, y)
$$;
CREATE OR REPLACE FUNCTION bauta.vec_euclidean_distance(a real[], b real[]) RETURNS double precision
LANGUAGE sql IMMUTABLE PARALLEL SAFE SET search_path = '' AS $$
  SELECT sqrt(sum((x::float8 - y) ^ 2)) FROM unnest(a, b) AS t(x, y)
$$;
-- Negative inner product, so that smaller is closer for every metric (as in pgvector's <#>).
CREATE OR REPLACE FUNCTION bauta.vec_negative_dot(a real[], b real[]) RETURNS double precision
LANGUAGE sql IMMUTABLE PARALLEL SAFE SET search_path = '' AS $$
  SELECT -sum(x::float8 * y) FROM unnest(a, b) AS t(x, y)
$$;

-- ---------------------------------------------------------------- analytics buckets

-- An analytics bucket is a private bucket whose files are Apache Iceberg tables. Bauta keeps the
-- catalog (namespaces, and each table's current metadata file); engines write the data files.
ALTER TABLE storage.buckets
  ADD COLUMN IF NOT EXISTS type text NOT NULL DEFAULT 'STANDARD' CHECK (type IN ('STANDARD', 'ANALYTICS'));

CREATE TABLE IF NOT EXISTS bauta.iceberg_namespaces (
  bucket     text NOT NULL REFERENCES storage.buckets (id) ON DELETE CASCADE,
  namespace  text[] NOT NULL CHECK (cardinality(namespace) BETWEEN 1 AND 8),
  properties jsonb NOT NULL DEFAULT '{}',
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (bucket, namespace)
);
CREATE TABLE IF NOT EXISTS bauta.iceberg_tables (
  bucket            text NOT NULL,
  namespace         text[] NOT NULL,
  name              text NOT NULL CHECK (length(name) BETWEEN 1 AND 255),
  metadata_location text NOT NULL,
  metadata          jsonb NOT NULL,
  created_at        timestamptz NOT NULL DEFAULT now(),
  updated_at        timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (bucket, namespace, name),
  FOREIGN KEY (bucket, namespace) REFERENCES bauta.iceberg_namespaces (bucket, namespace) ON DELETE RESTRICT
);
REVOKE ALL ON bauta.iceberg_namespaces, bauta.iceberg_tables FROM PUBLIC, anon, authenticated, service_role;
