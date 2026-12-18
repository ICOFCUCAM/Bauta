-- 0043: team access (batch 9 theme 6). Members change their own email address with a link sent
-- to the new one; each member reads their own audit trail (indexed by actor).
ALTER TABLE bauta.admin_members ADD COLUMN IF NOT EXISTS pending_email text;
ALTER TABLE bauta.admin_members ADD COLUMN IF NOT EXISTS email_change_token_hash text UNIQUE;
ALTER TABLE bauta.admin_members ADD COLUMN IF NOT EXISTS email_change_expires_at timestamptz;
CREATE INDEX IF NOT EXISTS audit_log_actor_idx ON bauta.audit_log (actor, id DESC);

-- OAuth apps an owner registers (Access → OAuth apps), next to the MCP clients that register
-- themselves: confidential (a hashed client secret) or public, limited to the permissions listed.
ALTER TABLE bauta.mcp_oauth_clients ADD COLUMN IF NOT EXISTS kind text NOT NULL DEFAULT 'mcp' CHECK (kind IN ('mcp', 'app'));
ALTER TABLE bauta.mcp_oauth_clients ADD COLUMN IF NOT EXISTS secret_hash text;
ALTER TABLE bauta.mcp_oauth_clients ADD COLUMN IF NOT EXISTS allowed_scopes text[];
ALTER TABLE bauta.mcp_oauth_clients ADD COLUMN IF NOT EXISTS description text;
ALTER TABLE bauta.mcp_oauth_clients ADD COLUMN IF NOT EXISTS created_by text;
ALTER TABLE bauta.mcp_oauth_clients ADD COLUMN IF NOT EXISTS secret_rotated_at timestamptz;

-- `bauta login` (device authorization, RFC 8628 style): the CLI shows a short code, a member
-- approves it in Studio, and the CLI collects a scoped access token once.
CREATE TABLE IF NOT EXISTS bauta.cli_device_codes (
  device_hash   text PRIMARY KEY,
  user_code     text NOT NULL UNIQUE,
  client_name   text NOT NULL,
  ip            inet,
  user_agent    text,
  created_at    timestamptz NOT NULL DEFAULT now(),
  expires_at    timestamptz NOT NULL,
  polled_at     timestamptz,
  decided_at    timestamptz,
  decided_by    text,
  approved      boolean,
  token_sealed  text
);
CREATE INDEX IF NOT EXISTS cli_device_codes_expires_idx ON bauta.cli_device_codes (expires_at);

-- The audit log as a log drain source (Datadog, OTLP, Loki, S3, HTTP), optionally only some actions.
ALTER TABLE bauta.log_drains ADD COLUMN IF NOT EXISTS source text NOT NULL DEFAULT 'logs' CHECK (source IN ('logs', 'audit'));
ALTER TABLE bauta.log_drains ADD COLUMN IF NOT EXISTS actions text[];

-- Assistant conversations kept on the server, per person (member, token or service key), so they
-- survive the browser tab and can be reopened by link.
CREATE TABLE IF NOT EXISTS bauta.assistant_chats (
  id          uuid PRIMARY KEY,
  owner       text NOT NULL,
  mode        text NOT NULL,
  title       text NOT NULL,
  messages    jsonb NOT NULL DEFAULT '[]',
  created_at  timestamptz NOT NULL DEFAULT now(),
  updated_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS assistant_chats_owner_idx ON bauta.assistant_chats (owner, updated_at DESC);
