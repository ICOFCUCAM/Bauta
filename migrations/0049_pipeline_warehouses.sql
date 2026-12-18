-- 0049: warehouse destinations for pipelines (gap batch 9, theme 8F): analytics buckets (Iceberg)
-- and BigQuery, and per-table delivery metrics.

ALTER TABLE bauta.pipeline_tables
  ADD COLUMN IF NOT EXISTS inserts           bigint NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS updates           bigint NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS deletes           bigint NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS truncates         bigint NOT NULL DEFAULT 0,
  -- When the source committed the newest change delivered for the table, when it was delivered,
  -- and how long that took (commit to delivery).
  ADD COLUMN IF NOT EXISTS last_commit_at    timestamptz,
  ADD COLUMN IF NOT EXISTS last_delivered_at timestamptz,
  ADD COLUMN IF NOT EXISTS lag_ms            bigint;

-- Files in an analytics bucket that a pipeline stopped using (merged manifests), deleted once no
-- kept snapshot of the table refers to them (every snapshot from release_seq on lists their replacement).
CREATE TABLE IF NOT EXISTS bauta.pipeline_orphans (
  pipeline_id uuid REFERENCES bauta.pipelines (id) ON DELETE SET NULL,
  bucket      text NOT NULL,
  name        text NOT NULL,
  release_seq bigint NOT NULL,
  created_at  timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (bucket, name)
);

REVOKE ALL ON bauta.pipeline_orphans FROM PUBLIC, anon, authenticated, service_role;
