-- Database advisor (design 09): findings kept across runs, so new, ongoing, resolved and
-- dismissed problems can be told apart.
CREATE TABLE IF NOT EXISTS stopalava.advisor_findings (
  key          text PRIMARY KEY,           -- kind + object, stable between runs
  kind         text NOT NULL,
  category     text NOT NULL,              -- performance | schema | configuration | security
  level        text NOT NULL,              -- info | warn
  title        text NOT NULL,
  detail       text,
  sql          text,
  object       text,
  first_seen   timestamptz NOT NULL DEFAULT now(),
  last_seen    timestamptz NOT NULL DEFAULT now(),
  resolved_at  timestamptz,
  dismissed_at timestamptz,
  dismissed_by text
);
CREATE INDEX IF NOT EXISTS advisor_findings_open ON stopalava.advisor_findings (resolved_at, level);
CREATE TABLE IF NOT EXISTS stopalava.advisor_runs (
  id          bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  at          timestamptz NOT NULL DEFAULT now(),
  findings    int NOT NULL,
  new         int NOT NULL,
  resolved    int NOT NULL,
  duration_ms int NOT NULL,
  analyzed    text[] NOT NULL DEFAULT '{}'
);

-- Indexes for the platform's own foreign keys (the advisor found them): deleting a user, a
-- factor, a member or a bucket otherwise scans these tables.
CREATE INDEX IF NOT EXISTS flow_state_user_id_idx ON auth.flow_state (user_id);
CREATE INDEX IF NOT EXISTS identities_user_id_idx ON auth.identities (user_id);
CREATE INDEX IF NOT EXISTS mfa_challenges_factor_id_idx ON auth.mfa_challenges (factor_id);
CREATE INDEX IF NOT EXISTS refresh_tokens_user_id_idx ON auth.refresh_tokens (user_id);
CREATE INDEX IF NOT EXISTS webauthn_challenges_user_id_idx ON auth.webauthn_challenges (user_id);
CREATE INDEX IF NOT EXISTS access_tokens_member_id_idx ON stopalava.access_tokens (member_id);
CREATE INDEX IF NOT EXISTS lifecycle_rules_bucket_id_idx ON storage.lifecycle_rules (bucket_id);
CREATE INDEX IF NOT EXISTS lifecycle_rules_target_bucket_idx ON storage.lifecycle_rules (target_bucket);
CREATE INDEX IF NOT EXISTS uploads_bucket_id_idx ON storage.uploads (bucket_id);
