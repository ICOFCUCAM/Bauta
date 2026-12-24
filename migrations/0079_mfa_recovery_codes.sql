-- One-time recovery codes for end users with MFA (M1.12): each stands in for the second factor once,
-- for a user who lost their authenticator or phone. Only a SHA-256 of each code is kept.
CREATE TABLE IF NOT EXISTS auth.mfa_recovery_codes (
  id          bigserial PRIMARY KEY,
  user_id     uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  code_hash   text NOT NULL,
  created_at  timestamptz NOT NULL DEFAULT now(),
  used_at     timestamptz,
  UNIQUE (user_id, code_hash)
);
REVOKE ALL ON auth.mfa_recovery_codes FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON SEQUENCE auth.mfa_recovery_codes_id_seq FROM PUBLIC, anon, authenticated, service_role;

-- An identity link started by a signed-in user (manual linking): the callback adds the identity to
-- this account instead of signing in with it.
ALTER TABLE auth.flow_state ADD COLUMN IF NOT EXISTS link_user_id uuid REFERENCES auth.users(id) ON DELETE CASCADE;
CREATE INDEX IF NOT EXISTS flow_state_link_user_id_idx ON auth.flow_state (link_user_id) WHERE link_user_id IS NOT NULL;
