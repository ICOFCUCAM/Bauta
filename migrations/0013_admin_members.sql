-- 0013: team members for administration (design 02, stage B).
-- Separate from auth.users: an app's own sign-up, account deletion or auth settings never touch
-- the people who run it.

CREATE TABLE stopalava.admin_members (
  id                 uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  email              text NOT NULL UNIQUE CHECK (email = lower(email)),
  name               text,
  role               text NOT NULL CHECK (role IN ('owner', 'admin', 'developer', 'security', 'read_only', 'billing')),
  status             text NOT NULL DEFAULT 'invited' CHECK (status IN ('invited', 'active', 'disabled')),
  password_hash      text,
  -- TOTP secret, AES-256-GCM sealed; the pending one is being set up and not yet confirmed.
  totp_secret_enc    text,
  totp_pending_enc   text,
  totp_last_step     bigint,
  invite_token_hash  text UNIQUE,
  invite_expires_at  timestamptz,
  invited_by         text NOT NULL,
  created_at         timestamptz NOT NULL DEFAULT now(),
  last_sign_in_at    timestamptz,
  CHECK (status = 'invited' OR password_hash IS NOT NULL)
);

CREATE TABLE stopalava.admin_sessions (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  member_id     uuid NOT NULL REFERENCES stopalava.admin_members (id) ON DELETE CASCADE,
  token_hash    text NOT NULL UNIQUE,
  -- Signed in with the password, waiting for the TOTP code.
  mfa_pending   boolean NOT NULL DEFAULT false,
  mfa_attempts  int NOT NULL DEFAULT 0,
  aal           text NOT NULL DEFAULT 'aal1' CHECK (aal IN ('aal1', 'aal2')),
  ip            inet,
  user_agent    text,
  created_at    timestamptz NOT NULL DEFAULT now(),
  last_seen_at  timestamptz NOT NULL DEFAULT now(),
  expires_at    timestamptz NOT NULL,
  revoked_at    timestamptz
);
CREATE INDEX admin_sessions_member_idx ON stopalava.admin_sessions (member_id, created_at DESC);

-- A member's tokens can never do more than the member's role allows, and stop with the member.
ALTER TABLE stopalava.access_tokens
  ADD COLUMN member_id uuid REFERENCES stopalava.admin_members (id) ON DELETE CASCADE;
