-- 0040: read replicas (gap batch 8): standbys of this database that can answer read-only API requests.
-- Bauta doesn't create the standby; it is told where one is, checks how far behind it is, and sends
-- reads there while it keeps up.

CREATE TABLE IF NOT EXISTS bauta.read_replicas (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name            text NOT NULL UNIQUE CHECK (name ~ '^[a-z0-9][a-z0-9_-]{0,62}$'),
  -- Where it is, without the password: {host, port, dbname, user, sslmode}.
  connection      jsonb NOT NULL,
  -- The password, sealed with the server's key.
  secret          text,
  region          text,
  -- Send API reads here while it is healthy.
  serve_reads     boolean NOT NULL DEFAULT true,
  -- Healthy only while no further behind than this.
  max_lag_seconds int NOT NULL DEFAULT 10 CHECK (max_lag_seconds BETWEEN 1 AND 3600),
  -- The last check, by whichever server made it.
  status          text NOT NULL DEFAULT 'unknown'
                    CHECK (status IN ('unknown', 'healthy', 'lagging', 'unreachable', 'not_a_replica')),
  lag_seconds     double precision,
  lag_bytes       bigint,
  last_error      text,
  checked_at      timestamptz,
  created_by      text,
  created_at      timestamptz NOT NULL DEFAULT now(),
  updated_at      timestamptz NOT NULL DEFAULT now()
);

REVOKE ALL ON bauta.read_replicas FROM PUBLIC, anon, authenticated, service_role;
