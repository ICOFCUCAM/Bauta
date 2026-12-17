-- Gap batch 6: auth extensions. Phone MFA, reauthentication codes, security notices, an OAuth 2.1
-- authorization server (Bauta as the identity provider of other apps), SAML 2.0 single sign-on and
-- sign-in with a Web3 wallet.

-- ---------------------------------------------------------------- phone MFA

ALTER TABLE auth.mfa_factors DROP CONSTRAINT IF EXISTS mfa_factors_factor_type_check;
ALTER TABLE auth.mfa_factors ADD CONSTRAINT mfa_factors_factor_type_check CHECK (factor_type IN ('totp', 'phone'));
ALTER TABLE auth.mfa_factors ALTER COLUMN secret_enc DROP NOT NULL;
ALTER TABLE auth.mfa_factors ADD COLUMN IF NOT EXISTS phone text;
ALTER TABLE auth.mfa_factors ADD CONSTRAINT mfa_factors_kind_fields_check
  CHECK ((factor_type = 'totp' AND secret_enc IS NOT NULL) OR (factor_type = 'phone' AND phone IS NOT NULL));
-- The code sent by SMS for a phone factor (hashed), and where it went.
ALTER TABLE auth.mfa_challenges ADD COLUMN IF NOT EXISTS otp_hash text;
ALTER TABLE auth.mfa_challenges ADD COLUMN IF NOT EXISTS channel text;

-- ---------------------------------------------------------------- reauthentication

ALTER TABLE auth.one_time_tokens DROP CONSTRAINT one_time_tokens_kind_check;
ALTER TABLE auth.one_time_tokens ADD CONSTRAINT one_time_tokens_kind_check
  CHECK (kind IN ('signup', 'recovery', 'magiclink', 'invite', 'email_change', 'sms', 'phone_change', 'reauthentication'));

-- ---------------------------------------------------------------- email templates for notices

ALTER TABLE auth.email_templates DROP CONSTRAINT IF EXISTS email_templates_kind_check;
ALTER TABLE auth.email_templates ADD CONSTRAINT email_templates_kind_check CHECK (kind IN (
  'signup', 'recovery', 'magiclink', 'invite', 'email_change', 'reauthentication',
  'password_changed_notification', 'email_changed_notification', 'phone_changed_notification',
  'identity_linked_notification', 'identity_unlinked_notification',
  'mfa_factor_enrolled_notification', 'mfa_factor_unenrolled_notification'));

-- ---------------------------------------------------------------- OAuth 2.1 server

CREATE TABLE IF NOT EXISTS auth.oauth_clients (
  id                 uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  client_id          text NOT NULL UNIQUE,
  -- sha256 of the secret; NULL for public clients (single-page and native apps, PKCE only).
  client_secret_hash text,
  client_type        text NOT NULL CHECK (client_type IN ('public', 'confidential')),
  name               text NOT NULL CHECK (length(name) BETWEEN 1 AND 100),
  redirect_uris      text[] NOT NULL CHECK (cardinality(redirect_uris) BETWEEN 1 AND 20),
  grant_types        text[] NOT NULL DEFAULT ARRAY['authorization_code', 'refresh_token'],
  logo_uri           text,
  client_uri         text,
  registration_type  text NOT NULL DEFAULT 'manual' CHECK (registration_type IN ('manual', 'dynamic')),
  created_at         timestamptz NOT NULL DEFAULT now(),
  updated_at         timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS auth.oauth_authorizations (
  id                    uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  client_id             uuid NOT NULL REFERENCES auth.oauth_clients(id) ON DELETE CASCADE,
  user_id               uuid REFERENCES auth.users(id) ON DELETE CASCADE,
  redirect_uri          text NOT NULL,
  scope                 text NOT NULL,
  state                 text,
  nonce                 text,
  code_challenge        text NOT NULL,
  code_challenge_method text NOT NULL DEFAULT 'S256',
  status                text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'approved', 'denied', 'used')),
  code_hash             text UNIQUE,
  -- The session (refresh token family) that approved, so the app's tokens carry its auth level.
  aal                   text,
  created_at            timestamptz NOT NULL DEFAULT now(),
  expires_at            timestamptz NOT NULL,
  approved_at           timestamptz
);
CREATE INDEX IF NOT EXISTS oauth_authorizations_expires_idx ON auth.oauth_authorizations (expires_at);
CREATE INDEX IF NOT EXISTS oauth_authorizations_client_idx ON auth.oauth_authorizations (client_id);
CREATE INDEX IF NOT EXISTS oauth_authorizations_user_idx ON auth.oauth_authorizations (user_id);

CREATE TABLE IF NOT EXISTS auth.oauth_consents (
  user_id    uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  client_id  uuid NOT NULL REFERENCES auth.oauth_clients(id) ON DELETE CASCADE,
  scopes     text[] NOT NULL,
  granted_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (user_id, client_id)
);
CREATE INDEX IF NOT EXISTS oauth_consents_client_idx ON auth.oauth_consents (client_id);

-- Sessions an OAuth client holds for a user (revoked with the consent or the client).
ALTER TABLE auth.refresh_tokens ADD COLUMN IF NOT EXISTS oauth_client_id uuid REFERENCES auth.oauth_clients(id) ON DELETE CASCADE;
ALTER TABLE auth.refresh_tokens ADD COLUMN IF NOT EXISTS oauth_scope text;
CREATE INDEX IF NOT EXISTS refresh_tokens_oauth_client_idx ON auth.refresh_tokens (oauth_client_id) WHERE oauth_client_id IS NOT NULL;

-- ---------------------------------------------------------------- SAML 2.0 single sign-on

CREATE TABLE IF NOT EXISTS auth.sso_providers (
  id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name              text,
  disabled          boolean NOT NULL DEFAULT false,
  entity_id         text NOT NULL UNIQUE,
  sso_url           text NOT NULL,
  certificates      text[] NOT NULL CHECK (cardinality(certificates) BETWEEN 1 AND 5),
  metadata_xml      text,
  metadata_url      text,
  attribute_mapping jsonb NOT NULL DEFAULT '{}',
  name_id_format    text,
  created_at        timestamptz NOT NULL DEFAULT now(),
  updated_at        timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS auth.sso_domains (
  domain          text PRIMARY KEY CHECK (domain = lower(domain)),
  sso_provider_id uuid NOT NULL REFERENCES auth.sso_providers(id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS sso_domains_provider_idx ON auth.sso_domains (sso_provider_id);

CREATE TABLE IF NOT EXISTS auth.saml_relay_states (
  id                    uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  sso_provider_id       uuid NOT NULL REFERENCES auth.sso_providers(id) ON DELETE CASCADE,
  request_id            text NOT NULL UNIQUE,
  redirect_to           text NOT NULL,
  code_challenge        text,
  code_challenge_method text,
  created_at            timestamptz NOT NULL DEFAULT now(),
  expires_at            timestamptz NOT NULL
);
CREATE INDEX IF NOT EXISTS saml_relay_states_expires_idx ON auth.saml_relay_states (expires_at);
CREATE INDEX IF NOT EXISTS saml_relay_states_provider_idx ON auth.saml_relay_states (sso_provider_id);

-- Assertions already used (each works once).
CREATE TABLE IF NOT EXISTS auth.saml_used_assertions (
  assertion_id text PRIMARY KEY,
  expires_at   timestamptz NOT NULL
);

-- ---------------------------------------------------------------- Web3 wallets

-- Signed sign-in messages already used (each works once).
CREATE TABLE IF NOT EXISTS auth.web3_used_messages (
  message_hash text PRIMARY KEY,
  expires_at   timestamptz NOT NULL
);

-- flow_state (OAuth PKCE codes) can now come from SSO too.
ALTER TABLE auth.flow_state ALTER COLUMN provider_verifier DROP NOT NULL;

REVOKE ALL ON auth.oauth_clients, auth.oauth_authorizations, auth.oauth_consents, auth.sso_providers,
  auth.sso_domains, auth.saml_relay_states, auth.saml_used_assertions, auth.web3_used_messages
  FROM PUBLIC, anon, authenticated, service_role;
