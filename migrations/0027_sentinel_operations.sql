-- Sentinel operations (design 12): staged rules, false-positive exceptions, incidents, audit
-- history and rule-feed health.

-- A rule's stage: observe (log only), enforce (counts toward blocking) or off. Absent means enforce.
CREATE TABLE IF NOT EXISTS sentinel.rule_modes (
  rule_id       text PRIMARY KEY,
  mode          text NOT NULL CHECK (mode IN ('observe', 'enforce', 'off')),
  previous_mode text CHECK (previous_mode IN ('observe', 'enforce', 'off')),
  changed_by    text,
  changed_at    timestamptz NOT NULL DEFAULT now()
);

-- Narrow exceptions for false positives: one rule, optionally only under a path or for one IP.
CREATE TABLE IF NOT EXISTS sentinel.rule_exceptions (
  id          bigserial PRIMARY KEY,
  rule_id     text NOT NULL,
  path_prefix text,
  ip          text,
  note        text NOT NULL,
  from_event  bigint,
  created_by  text,
  created_at  timestamptz NOT NULL DEFAULT now(),
  expires_at  timestamptz
);

ALTER TABLE sentinel.events
  ADD COLUMN IF NOT EXISTS false_positive boolean NOT NULL DEFAULT false;

CREATE TABLE IF NOT EXISTS sentinel.incidents (
  id          bigserial PRIMARY KEY,
  title       text NOT NULL,
  severity    int NOT NULL DEFAULT 3 CHECK (severity BETWEEN 1 AND 5),
  status      text NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'investigating', 'contained', 'resolved')),
  summary     text NOT NULL DEFAULT '',
  created_by  text,
  created_at  timestamptz NOT NULL DEFAULT now(),
  updated_at  timestamptz NOT NULL DEFAULT now(),
  resolved_at timestamptz
);

-- Events are copied into the incident, so they survive the event retention policy.
CREATE TABLE IF NOT EXISTS sentinel.incident_events (
  incident_id bigint NOT NULL REFERENCES sentinel.incidents(id) ON DELETE CASCADE,
  event_id    bigint NOT NULL,
  event       jsonb NOT NULL,
  PRIMARY KEY (incident_id, event_id)
);

CREATE TABLE IF NOT EXISTS sentinel.incident_notes (
  id          bigserial PRIMARY KEY,
  incident_id bigint NOT NULL REFERENCES sentinel.incidents(id) ON DELETE CASCADE,
  at          timestamptz NOT NULL DEFAULT now(),
  author      text,
  kind        text NOT NULL CHECK (kind IN ('note', 'action', 'status')),
  body        text NOT NULL
);

-- Every posture audit, so the score and findings can be followed over time.
CREATE TABLE IF NOT EXISTS sentinel.audit_runs (
  id       bigserial PRIMARY KEY,
  at       timestamptz NOT NULL DEFAULT now(),
  score    int NOT NULL,
  counts   jsonb NOT NULL,
  findings jsonb NOT NULL
);
CREATE INDEX IF NOT EXISTS audit_runs_at_idx ON sentinel.audit_runs (at);

ALTER TABLE sentinel.rule_feed_state
  ADD COLUMN IF NOT EXISTS last_success_at timestamptz,
  ADD COLUMN IF NOT EXISTS last_error      text,
  ADD COLUMN IF NOT EXISTS last_error_at   timestamptz,
  ADD COLUMN IF NOT EXISTS failures        int NOT NULL DEFAULT 0;
