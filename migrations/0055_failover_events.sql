-- Database failover (docs/database.md#failover): every switchover, promotion and failed attempt.
CREATE TABLE IF NOT EXISTS bauta.failover_events (
  id bigserial PRIMARY KEY,
  at timestamptz NOT NULL DEFAULT now(),
  kind text NOT NULL,
  from_host text,
  to_host text,
  actor text,
  detail jsonb NOT NULL DEFAULT '{}'
);
CREATE INDEX IF NOT EXISTS failover_events_at ON bauta.failover_events (at DESC);
