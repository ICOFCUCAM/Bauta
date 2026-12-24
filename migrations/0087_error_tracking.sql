-- 0087: error tracking (M3.2, docs/observability.md#errors). Errors are grouped by a fingerprint of
-- their cause; occurrences are kept in a table split by day (M3.7).
CREATE TABLE IF NOT EXISTS bauta.error_groups (
  fingerprint   text PRIMARY KEY CHECK (fingerprint ~ '^[0-9a-f]{32}$'),
  source        text NOT NULL CHECK (source IN ('server', 'function')),
  title         text NOT NULL,
  culprit       text,
  service       text,
  status        text NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'resolved', 'ignored')),
  count         bigint NOT NULL DEFAULT 1,
  first_seen    timestamptz NOT NULL DEFAULT now(),
  last_seen     timestamptz NOT NULL DEFAULT now(),
  last_trace_id text,
  sample_stack  text,
  regressed_at  timestamptz,
  regressions   int NOT NULL DEFAULT 0,
  resolved_at   timestamptz,
  resolved_by   text
);
CREATE INDEX IF NOT EXISTS error_groups_last_seen_idx ON bauta.error_groups (last_seen DESC);
REVOKE ALL ON bauta.error_groups FROM PUBLIC;

CREATE TABLE IF NOT EXISTS bauta.error_events (
  at          timestamptz NOT NULL,
  fingerprint text NOT NULL,
  message     text NOT NULL,
  stack       text,
  service     text,
  route       text,
  trace_id    text,
  request_id  text,
  release     text,
  node        text
) PARTITION BY RANGE (at);
CREATE TABLE IF NOT EXISTS bauta.error_events_default PARTITION OF bauta.error_events DEFAULT;
CREATE INDEX IF NOT EXISTS error_events_fp_at_idx ON bauta.error_events (fingerprint, at DESC);
REVOKE ALL ON bauta.error_events FROM PUBLIC;
