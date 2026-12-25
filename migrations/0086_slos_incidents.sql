-- 0086: service level objectives, error budgets and incident handling (M3.1, docs/observability.md#slos).
-- SLOs are measured from bauta.request_stats; one sample per SLO per hour is kept in a table split
-- by day (M3.7), so retention drops whole days.
CREATE TABLE IF NOT EXISTS bauta.slos (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name         text NOT NULL UNIQUE CHECK (length(name) BETWEEN 1 AND 100),
  description  text NOT NULL DEFAULT '',
  -- Which requests count: a service (rest, auth, storage, functions, realtime, graphql...) or all,
  -- and optionally routes starting with a prefix.
  service      text,
  route_prefix text,
  kind         text NOT NULL CHECK (kind IN ('availability', 'latency')),
  -- Percent of requests that must be good, e.g. 99.9.
  objective    numeric(6, 3) NOT NULL CHECK (objective >= 50 AND objective < 100),
  -- For latency SLOs: a request is good when it took at most this long (a histogram bucket bound).
  latency_ms   int CHECK (latency_ms IS NULL OR latency_ms > 0),
  window_days  int NOT NULL DEFAULT 28 CHECK (window_days BETWEEN 1 AND 90),
  runbook_url  text,
  enabled      boolean NOT NULL DEFAULT true,
  created_at   timestamptz NOT NULL DEFAULT now(),
  updated_at   timestamptz NOT NULL DEFAULT now(),
  CHECK ((kind = 'latency') = (latency_ms IS NOT NULL))
);
REVOKE ALL ON bauta.slos FROM PUBLIC;

CREATE TABLE IF NOT EXISTS bauta.slo_samples (
  at               timestamptz NOT NULL,
  slo_id           uuid NOT NULL,
  good             bigint NOT NULL,
  total            bigint NOT NULL,
  -- Over the SLO's window, as of `at`.
  sli              double precision,
  budget_remaining double precision,
  burn_1h          double precision,
  burn_6h          double precision
) PARTITION BY RANGE (at);
CREATE TABLE IF NOT EXISTS bauta.slo_samples_default PARTITION OF bauta.slo_samples DEFAULT;
CREATE INDEX IF NOT EXISTS slo_samples_slo_at_idx ON bauta.slo_samples (slo_id, at DESC);
REVOKE ALL ON bauta.slo_samples FROM PUBLIC;

-- Incident handling: acknowledge, assignee, notes, runbook link.
ALTER TABLE bauta.alert_rules ADD COLUMN IF NOT EXISTS runbook_url text;
ALTER TABLE bauta.alert_incidents
  ADD COLUMN IF NOT EXISTS acknowledged_at timestamptz,
  ADD COLUMN IF NOT EXISTS acknowledged_by text,
  ADD COLUMN IF NOT EXISTS assignee        text,
  ADD COLUMN IF NOT EXISTS runbook_url     text,
  ADD COLUMN IF NOT EXISTS notes           jsonb NOT NULL DEFAULT '[]',
  ADD COLUMN IF NOT EXISTS resolved_by     text;
