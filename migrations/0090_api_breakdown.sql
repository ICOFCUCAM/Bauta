-- 0090: API breakdown by table, credential and client (M3.5, docs/observability.md#api-breakdown),
-- per minute, split by day (M3.7).
CREATE TABLE IF NOT EXISTS bauta.api_breakdown (
  at           timestamptz NOT NULL,
  dimension    text NOT NULL CHECK (dimension IN ('table', 'key', 'client')),
  value        text NOT NULL,
  requests     bigint NOT NULL DEFAULT 0,
  errors       bigint NOT NULL DEFAULT 0,
  bytes_out    bigint NOT NULL DEFAULT 0,
  duration_sum double precision NOT NULL DEFAULT 0,
  PRIMARY KEY (at, dimension, value)
) PARTITION BY RANGE (at);
CREATE TABLE IF NOT EXISTS bauta.api_breakdown_default PARTITION OF bauta.api_breakdown DEFAULT;
CREATE INDEX IF NOT EXISTS api_breakdown_dim_at_idx ON bauta.api_breakdown (dimension, at);
REVOKE ALL ON bauta.api_breakdown FROM PUBLIC;

-- Peak memory of the function's process tree while it served the request (M3.5).
ALTER TABLE bauta.function_logs ADD COLUMN IF NOT EXISTS memory_kb int;
