-- 0071: behavioural baselines (transformation plan, phase C2): requests per credential per minute,
-- and the deviations from each route's and credential's learned norm.

CREATE TABLE IF NOT EXISTS bauta.credential_stats (
  minute      timestamptz NOT NULL,
  -- token:<id>, member:<id>, api_key:<id>, service_role, role:anon, role:authenticated
  credential  text NOT NULL,
  requests    bigint NOT NULL DEFAULT 0,
  errors      bigint NOT NULL DEFAULT 0,
  PRIMARY KEY (minute, credential)
);
CREATE INDEX IF NOT EXISTS credential_stats_credential_idx ON bauta.credential_stats (credential, minute);

CREATE TABLE IF NOT EXISTS bauta.behaviour_anomalies (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  detected_at  timestamptz NOT NULL DEFAULT now(),
  subject      text NOT NULL CHECK (subject IN ('route', 'credential')),
  key          text NOT NULL,
  metric       text NOT NULL CHECK (metric IN ('requests', 'errors', 'new')),
  current      double precision NOT NULL,
  expected     double precision NOT NULL,
  spread       double precision NOT NULL,
  level        text NOT NULL CHECK (level IN ('warn', 'error'))
);
CREATE INDEX IF NOT EXISTS behaviour_anomalies_at_idx ON bauta.behaviour_anomalies (detected_at DESC);

REVOKE ALL ON bauta.credential_stats, bauta.behaviour_anomalies FROM PUBLIC, anon, authenticated, service_role;
