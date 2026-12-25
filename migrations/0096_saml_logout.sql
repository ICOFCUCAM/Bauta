-- SAML Single Logout and encrypted assertions (M6.15, D-9). Additive.
ALTER TABLE auth.sso_providers ADD COLUMN IF NOT EXISTS slo_url text;
ALTER TABLE auth.sso_providers ADD COLUMN IF NOT EXISTS want_encrypted_assertions boolean NOT NULL DEFAULT false;
-- A pending logout is never taken for a pending sign-in, or the other way round.
ALTER TABLE auth.saml_relay_states ADD COLUMN IF NOT EXISTS purpose text NOT NULL DEFAULT 'login'
  CHECK (purpose IN ('login', 'logout'));
