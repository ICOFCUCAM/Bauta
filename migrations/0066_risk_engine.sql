-- 0066: user and session risk (SEC-08, SEC-09, SEC-11, SEC-12).
-- risk_factors holds each thing that made a user riskier, with its weight and time: the score is
-- their sum with each weight halved every AUTH_RISK_HALF_LIFE seconds, at most 100, so it is always
-- explainable and decays by itself. A factor tied to a session (session_id) counts towards that
-- session's risk; one tied to none counts towards every session of the user. session_risk is the
-- state a session is judged against when it is refreshed (its network, user agent family and device).
-- user_risk holds containment state: a lock (until released or expired) and a forced password reset.
-- risk_actions records every step-up, refusal and containment, automatic or by an administrator.

CREATE TABLE IF NOT EXISTS auth.risk_factors (
  id         bigserial PRIMARY KEY,
  user_id    uuid NOT NULL REFERENCES auth.users (id) ON DELETE CASCADE,
  session_id uuid,
  factor     text NOT NULL,
  weight     int NOT NULL CHECK (weight BETWEEN 0 AND 100),
  detail     jsonb NOT NULL DEFAULT '{}',
  at         timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS risk_factors_user_idx ON auth.risk_factors (user_id, at DESC);
CREATE INDEX IF NOT EXISTS risk_factors_at_idx ON auth.risk_factors (at);
REVOKE ALL ON auth.risk_factors FROM PUBLIC, anon, authenticated, service_role;

CREATE TABLE IF NOT EXISTS auth.session_risk (
  session_id   uuid PRIMARY KEY,
  user_id      uuid NOT NULL REFERENCES auth.users (id) ON DELETE CASCADE,
  score        int NOT NULL DEFAULT 0,
  network      text,
  ua_family    text,
  device_id    uuid,
  created_at   timestamptz NOT NULL DEFAULT now(),
  last_seen_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS session_risk_user_idx ON auth.session_risk (user_id);
REVOKE ALL ON auth.session_risk FROM PUBLIC, anon, authenticated, service_role;

CREATE TABLE IF NOT EXISTS auth.user_risk (
  user_id                 uuid PRIMARY KEY REFERENCES auth.users (id) ON DELETE CASCADE,
  locked_at               timestamptz,
  locked_until            timestamptz,
  lock_reason             text,
  password_reset_required boolean NOT NULL DEFAULT false,
  updated_at              timestamptz NOT NULL DEFAULT now()
);
REVOKE ALL ON auth.user_risk FROM PUBLIC, anon, authenticated, service_role;

CREATE TABLE IF NOT EXISTS auth.risk_actions (
  id         bigserial PRIMARY KEY,
  user_id    uuid REFERENCES auth.users (id) ON DELETE CASCADE,
  action     text NOT NULL,
  outcome    text NOT NULL,
  automatic  boolean NOT NULL,
  actor      text,
  score      int,
  detail     jsonb NOT NULL DEFAULT '{}',
  at         timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS risk_actions_user_idx ON auth.risk_actions (user_id, at DESC);
CREATE INDEX IF NOT EXISTS risk_actions_at_idx ON auth.risk_actions (at DESC);
REVOKE ALL ON auth.risk_actions FROM PUBLIC, anon, authenticated, service_role;
