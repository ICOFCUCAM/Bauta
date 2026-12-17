-- 0037: API and access (gap batch 7): publishable and secret API keys, project event webhooks,
-- member password reset, recovery codes and single sign-on, and OAuth for MCP clients.

-- ---------------------------------------------------------------- API keys

-- Opaque keys that replace the JWT anon and service_role keys. Publishable keys are public (shown
-- in full); secret keys are stored only as a hash and shown once.
CREATE TABLE IF NOT EXISTS bauta.api_keys (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  kind          text NOT NULL CHECK (kind IN ('publishable', 'secret')),
  name          text NOT NULL CHECK (length(name) BETWEEN 1 AND 100),
  description   text,
  -- The first characters, for recognising a key (bauta_secret_AbCd...).
  prefix        text NOT NULL,
  key_hash      text NOT NULL UNIQUE,
  -- Publishable keys only: they are public anyway, and the API page shows them.
  value         text,
  created_by    text NOT NULL,
  created_at    timestamptz NOT NULL DEFAULT now(),
  last_used_at  timestamptz,
  revoked_at    timestamptz,
  revoked_by    text,
  CHECK ((kind = 'publishable') = (value IS NOT NULL))
);
CREATE INDEX IF NOT EXISTS api_keys_created_idx ON bauta.api_keys (created_at DESC);

-- ---------------------------------------------------------------- project event webhooks

-- Called when something happens to the project (a member joins, a backup finishes, a function
-- is deployed...): every audited action is an event.
CREATE TABLE IF NOT EXISTS bauta.project_webhooks (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name        text NOT NULL CHECK (length(name) BETWEEN 1 AND 100),
  url         text NOT NULL,
  -- Event patterns: exact names or a prefix ending in * (member.*), or * for everything.
  events      text[] NOT NULL CHECK (cardinality(events) BETWEEN 1 AND 50),
  secret_enc  text NOT NULL,
  enabled     boolean NOT NULL DEFAULT true,
  created_by  text NOT NULL,
  created_at  timestamptz NOT NULL DEFAULT now(),
  updated_at  timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS bauta.project_webhook_deliveries (
  id           bigserial PRIMARY KEY,
  webhook_id   uuid NOT NULL REFERENCES bauta.project_webhooks (id) ON DELETE CASCADE,
  event        text NOT NULL,
  payload      jsonb NOT NULL,
  status       text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'delivered', 'failed')),
  attempts     int NOT NULL DEFAULT 0,
  next_at      timestamptz NOT NULL DEFAULT now(),
  last_status  int,
  last_error   text,
  created_at   timestamptz NOT NULL DEFAULT now(),
  delivered_at timestamptz
);
CREATE INDEX IF NOT EXISTS project_webhook_deliveries_due_idx
  ON bauta.project_webhook_deliveries (next_at) WHERE status = 'pending';
CREATE INDEX IF NOT EXISTS project_webhook_deliveries_hook_idx
  ON bauta.project_webhook_deliveries (webhook_id, created_at DESC);

-- ---------------------------------------------------------------- members

ALTER TABLE bauta.admin_members ADD COLUMN IF NOT EXISTS reset_token_hash text UNIQUE;
ALTER TABLE bauta.admin_members ADD COLUMN IF NOT EXISTS reset_expires_at timestamptz;
-- Signed in through the company identity provider (OIDC): its issuer and subject.
ALTER TABLE bauta.admin_members ADD COLUMN IF NOT EXISTS sso_subject text UNIQUE;
-- SSO members have no password of their own.
ALTER TABLE bauta.admin_members DROP CONSTRAINT IF EXISTS admin_members_check;
ALTER TABLE bauta.admin_members
  ADD CONSTRAINT admin_members_check CHECK (status = 'invited' OR password_hash IS NOT NULL OR sso_subject IS NOT NULL);

-- One-time recovery codes for a member who lost their authenticator (stored hashed).
CREATE TABLE IF NOT EXISTS bauta.admin_recovery_codes (
  id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  member_id  uuid NOT NULL REFERENCES bauta.admin_members (id) ON DELETE CASCADE,
  code_hash  text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  used_at    timestamptz,
  UNIQUE (member_id, code_hash)
);

-- A single sign-on attempt in progress (state, nonce and PKCE verifier).
CREATE TABLE IF NOT EXISTS bauta.admin_sso_flows (
  state       text PRIMARY KEY,
  nonce       text NOT NULL,
  verifier    text NOT NULL,
  expires_at  timestamptz NOT NULL
);

-- ---------------------------------------------------------------- OAuth for MCP clients

-- AI apps (Claude, ChatGPT...) that registered themselves to connect to the MCP server.
CREATE TABLE IF NOT EXISTS bauta.mcp_oauth_clients (
  id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  client_id      text NOT NULL UNIQUE,
  name           text NOT NULL,
  redirect_uris  text[] NOT NULL CHECK (cardinality(redirect_uris) BETWEEN 1 AND 10),
  client_uri     text,
  created_at     timestamptz NOT NULL DEFAULT now(),
  last_used_at   timestamptz
);

-- Codes a member approved in Studio, exchanged once (with PKCE) for tokens.
CREATE TABLE IF NOT EXISTS bauta.mcp_oauth_codes (
  code_hash       text PRIMARY KEY,
  client_id       uuid NOT NULL REFERENCES bauta.mcp_oauth_clients (id) ON DELETE CASCADE,
  member_id       uuid NOT NULL REFERENCES bauta.admin_members (id) ON DELETE CASCADE,
  scopes          text[] NOT NULL,
  redirect_uri    text NOT NULL,
  code_challenge  text NOT NULL,
  resource        text,
  expires_at      timestamptz NOT NULL,
  used_at         timestamptz
);

-- Refresh tokens of MCP connections; each refresh rotates it and issues a new access token.
CREATE TABLE IF NOT EXISTS bauta.mcp_oauth_grants (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  client_id     uuid NOT NULL REFERENCES bauta.mcp_oauth_clients (id) ON DELETE CASCADE,
  member_id     uuid NOT NULL REFERENCES bauta.admin_members (id) ON DELETE CASCADE,
  scopes        text[] NOT NULL,
  refresh_hash  text NOT NULL UNIQUE,
  created_at    timestamptz NOT NULL DEFAULT now(),
  refreshed_at  timestamptz,
  expires_at    timestamptz NOT NULL,
  revoked_at    timestamptz
);
CREATE INDEX IF NOT EXISTS mcp_oauth_grants_member_idx ON bauta.mcp_oauth_grants (member_id);

-- Access tokens minted for an MCP connection end with it.
ALTER TABLE bauta.access_tokens
  ADD COLUMN IF NOT EXISTS mcp_grant_id uuid REFERENCES bauta.mcp_oauth_grants (id) ON DELETE CASCADE;

REVOKE ALL ON bauta.api_keys, bauta.project_webhooks, bauta.project_webhook_deliveries,
  bauta.admin_recovery_codes, bauta.admin_sso_flows, bauta.mcp_oauth_clients, bauta.mcp_oauth_codes,
  bauta.mcp_oauth_grants FROM PUBLIC, anon, authenticated, service_role;
