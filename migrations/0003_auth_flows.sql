-- 0003: email verification flows, anonymous users, session metadata, MFA and OAuth identities.

-- Users without a password (magic link, OAuth, invited) and without an email (anonymous).
ALTER TABLE auth.users ALTER COLUMN password_hash DROP NOT NULL;
ALTER TABLE auth.users ALTER COLUMN email DROP NOT NULL;
ALTER TABLE auth.users
  ADD COLUMN email_confirmed_at timestamptz,
  ADD COLUMN invited_at timestamptz,
  ADD COLUMN is_anonymous boolean NOT NULL DEFAULT false;
-- Accounts created before email confirmation existed are treated as confirmed.
UPDATE auth.users SET email_confirmed_at = created_at;

-- Single-use tokens sent by email: a long link token and a short 6-digit code, both stored hashed.
CREATE TABLE auth.one_time_tokens (
  id          bigserial PRIMARY KEY,
  user_id     uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  kind        text NOT NULL CHECK (kind IN ('signup', 'recovery', 'magiclink', 'invite', 'email_change')),
  token_hash  text NOT NULL UNIQUE,
  code_hash   text NOT NULL,
  -- Target address (the new address for email_change).
  email       text NOT NULL,
  redirect_to text,
  attempts    int NOT NULL DEFAULT 0,
  created_at  timestamptz NOT NULL DEFAULT now(),
  expires_at  timestamptz NOT NULL,
  used_at     timestamptz
);
CREATE INDEX one_time_tokens_user_kind_idx ON auth.one_time_tokens (user_id, kind, created_at DESC);

-- Session metadata, carried along refresh-token rotation.
ALTER TABLE auth.refresh_tokens
  ADD COLUMN user_agent text,
  ADD COLUMN ip text,
  ADD COLUMN aal text NOT NULL DEFAULT 'aal1' CHECK (aal IN ('aal1', 'aal2')),
  ADD COLUMN amr jsonb NOT NULL DEFAULT '[]'::jsonb;

-- Multi-factor authentication (TOTP). Secrets are encrypted by the server before storage.
CREATE TABLE auth.mfa_factors (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id         uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  factor_type     text NOT NULL DEFAULT 'totp' CHECK (factor_type IN ('totp')),
  friendly_name   text,
  status          text NOT NULL DEFAULT 'unverified' CHECK (status IN ('unverified', 'verified')),
  secret_enc      text NOT NULL,
  last_used_step  bigint,
  created_at      timestamptz NOT NULL DEFAULT now(),
  updated_at      timestamptz NOT NULL DEFAULT now(),
  UNIQUE (user_id, friendly_name)
);

CREATE TABLE auth.mfa_challenges (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  factor_id   uuid NOT NULL REFERENCES auth.mfa_factors(id) ON DELETE CASCADE,
  created_at  timestamptz NOT NULL DEFAULT now(),
  expires_at  timestamptz NOT NULL,
  verified_at timestamptz,
  attempts    int NOT NULL DEFAULT 0,
  ip          text
);

-- External identities (OAuth providers) linked to users.
CREATE TABLE auth.identities (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id       uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  provider      text NOT NULL,
  provider_id   text NOT NULL,
  email         text,
  identity_data jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at    timestamptz NOT NULL DEFAULT now(),
  last_sign_in_at timestamptz,
  UNIQUE (provider, provider_id)
);

-- In-flight OAuth logins (state parameter) and PKCE auth codes handed to the app.
CREATE TABLE auth.flow_state (
  id                    uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  provider              text NOT NULL,
  provider_verifier     text NOT NULL,
  redirect_to           text NOT NULL,
  code_challenge        text,
  code_challenge_method text CHECK (code_challenge_method IN ('s256', 'plain')),
  auth_code             text UNIQUE,
  user_id               uuid REFERENCES auth.users(id) ON DELETE CASCADE,
  created_at            timestamptz NOT NULL DEFAULT now(),
  expires_at            timestamptz NOT NULL
);

-- Helpers for RLS policies.
CREATE FUNCTION auth.aal() RETURNS text
LANGUAGE sql STABLE AS $$
  SELECT coalesce(auth.jwt() ->> 'aal', 'aal1')
$$;

CREATE FUNCTION auth.is_anonymous() RETURNS boolean
LANGUAGE sql STABLE AS $$
  SELECT coalesce((auth.jwt() ->> 'is_anonymous')::boolean, false)
$$;

GRANT EXECUTE ON FUNCTION auth.aal(), auth.is_anonymous() TO anon, authenticated, service_role;
REVOKE ALL ON ALL TABLES IN SCHEMA auth FROM anon, authenticated;
