-- 0051: access tokens like an account's personal tokens (theme 8K): the last four characters for
-- recognising a token, tokens that follow the member's role ("full access"), tokens that never
-- expire (owners only, flagged by the advisors), an IP allow-list per token, regeneration with a
-- grace period, and per-day usage.

ALTER TABLE bauta.access_tokens
  ADD COLUMN IF NOT EXISTS last4 text,
  ADD COLUMN IF NOT EXISTS full_access boolean NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS allowed_cidrs text[] NOT NULL DEFAULT '{}',
  ADD COLUMN IF NOT EXISTS replaced_by uuid REFERENCES bauta.access_tokens (id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS updated_at timestamptz;

-- NULL: never expires. The CHECK (expires_at > created_at) still holds for every other token.
ALTER TABLE bauta.access_tokens ALTER COLUMN expires_at DROP NOT NULL;

CREATE INDEX IF NOT EXISTS access_tokens_expires_idx ON bauta.access_tokens (expires_at)
  WHERE revoked_at IS NULL;

-- Requests per token, day and address (counted in memory and added up about once a minute).
CREATE TABLE IF NOT EXISTS bauta.access_token_usage (
  token_id  uuid NOT NULL REFERENCES bauta.access_tokens (id) ON DELETE CASCADE,
  day       date NOT NULL,
  ip        text NOT NULL,
  reads     bigint NOT NULL DEFAULT 0,
  writes    bigint NOT NULL DEFAULT 0,
  denied    bigint NOT NULL DEFAULT 0,
  last_at   timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (token_id, day, ip)
);
CREATE INDEX IF NOT EXISTS access_token_usage_day_idx ON bauta.access_token_usage (day);

REVOKE ALL ON bauta.access_token_usage FROM PUBLIC, anon, authenticated, service_role;
