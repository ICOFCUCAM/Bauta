-- Auth security (design 11): asymmetric signing keys with rotation, instant session revocation,
-- auth.uid() for third-party tokens, and custom email templates.

-- ---------------------------------------------------------------- signing keys
-- User access tokens can be signed with an asymmetric key (ES256 or RS256) instead of the shared
-- secret. Keys move standby → current → previous → revoked. Tokens signed with a previous key stay
-- valid until that key is revoked, which is the rotation grace period. Private keys are stored
-- encrypted with a key derived from STOPALAVA_JWT_SECRET; only public keys are ever served.
CREATE TABLE IF NOT EXISTS auth.signing_keys (
  kid          text PRIMARY KEY,
  algorithm    text NOT NULL CHECK (algorithm IN ('ES256', 'RS256')),
  status       text NOT NULL DEFAULT 'standby' CHECK (status IN ('standby', 'current', 'previous', 'revoked')),
  public_jwk   jsonb NOT NULL,
  private_key  text NOT NULL,
  created_at   timestamptz NOT NULL DEFAULT now(),
  activated_at timestamptz,
  retired_at   timestamptz,
  revoked_at   timestamptz
);
CREATE UNIQUE INDEX IF NOT EXISTS signing_keys_one_current ON auth.signing_keys ((true)) WHERE status = 'current';
REVOKE ALL ON auth.signing_keys FROM PUBLIC, anon, authenticated, service_role;

-- ---------------------------------------------------------------- session revocation
-- Access tokens are stateless, so signing out used to leave the current access token usable until
-- it expired. Every revoked or deleted session is now recorded here and announced to all servers,
-- which reject access tokens from it at once. Entries older than the access-token lifetime are
-- pruned: tokens from those sessions have expired anyway.
CREATE TABLE IF NOT EXISTS auth.session_revocations (
  session_id uuid PRIMARY KEY,
  user_id    uuid,
  revoked_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS session_revocations_time_idx ON auth.session_revocations (revoked_at);
REVOKE ALL ON auth.session_revocations FROM PUBLIC, anon, authenticated, service_role;

CREATE OR REPLACE FUNCTION auth.record_session_revocation() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  row auth.refresh_tokens;
BEGIN
  -- A session upgraded in place (to aal2 after MFA) is not ended: it keeps its id.
  IF coalesce(current_setting('stopalava.session_upgrade', true), '') = 'on' THEN
    RETURN NULL;
  END IF;
  row := CASE WHEN TG_OP = 'DELETE' THEN OLD ELSE NEW END;
  INSERT INTO auth.session_revocations (session_id, user_id) VALUES (row.family, row.user_id)
  ON CONFLICT (session_id) DO UPDATE SET revoked_at = now();
  -- Identical notifications in one transaction are delivered once, so a session with many
  -- refresh tokens is announced once.
  PERFORM pg_notify('stopalava_coordination',
    json_build_object('type', 'session_revoked', 'id', row.family, 'from', 'database')::text);
  RETURN NULL;
END;
$$;

DROP TRIGGER IF EXISTS refresh_tokens_revoked ON auth.refresh_tokens;
CREATE TRIGGER refresh_tokens_revoked
  AFTER UPDATE OF revoked ON auth.refresh_tokens
  FOR EACH ROW WHEN (NEW.revoked AND NOT OLD.revoked)
  EXECUTE FUNCTION auth.record_session_revocation();

DROP TRIGGER IF EXISTS refresh_tokens_deleted ON auth.refresh_tokens;
CREATE TRIGGER refresh_tokens_deleted
  AFTER DELETE ON auth.refresh_tokens
  FOR EACH ROW WHEN (NOT OLD.revoked)
  EXECUTE FUNCTION auth.record_session_revocation();

-- ---------------------------------------------------------------- auth.uid()
-- Third-party tokens (Clerk, Auth0, Firebase...) may carry a subject that is not a UUID. auth.uid()
-- returns NULL for those instead of failing every policy that calls it; use auth.jwt() ->> 'sub'.
CREATE OR REPLACE FUNCTION auth.uid() RETURNS uuid
LANGUAGE sql STABLE AS $$
  SELECT CASE
    WHEN auth.jwt() ->> 'sub' ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
    THEN (auth.jwt() ->> 'sub')::uuid
  END
$$;

-- ---------------------------------------------------------------- email templates
-- Custom subject, HTML and text for each auth email. Variables use Supabase's names:
-- {{ .ConfirmationURL }}, {{ .Token }}, {{ .TokenHash }}, {{ .SiteURL }}, {{ .Email }},
-- {{ .RedirectTo }} and {{ .ExpiresInMinutes }}. A kind without a row uses the built-in email.
CREATE TABLE IF NOT EXISTS auth.email_templates (
  kind       text PRIMARY KEY CHECK (kind IN ('signup', 'recovery', 'magiclink', 'invite', 'email_change')),
  subject    text NOT NULL CHECK (length(subject) BETWEEN 1 AND 300),
  html       text NOT NULL CHECK (length(html) <= 100000),
  text_body  text NOT NULL CHECK (length(text_body) <= 50000),
  updated_at timestamptz NOT NULL DEFAULT now()
);
REVOKE ALL ON auth.email_templates FROM PUBLIC, anon, authenticated, service_role;
