-- Impersonation (design 12): an administrator acting as a user, for support and for checking what a
-- user can see. Short-lived, read-only unless chosen otherwise, with a reason, and ended early on
-- request: its id is the token's session id, so ending it revokes the token on every server.
CREATE TABLE IF NOT EXISTS auth.impersonations (
  id          uuid PRIMARY KEY,
  user_id     uuid NOT NULL,
  actor       text NOT NULL,
  reason      text NOT NULL,
  read_only   boolean NOT NULL,
  created_at  timestamptz NOT NULL DEFAULT now(),
  expires_at  timestamptz NOT NULL,
  ended_at    timestamptz
);
CREATE INDEX IF NOT EXISTS impersonations_user_idx ON auth.impersonations (user_id, created_at DESC);
REVOKE ALL ON auth.impersonations FROM PUBLIC, anon, authenticated, service_role;
