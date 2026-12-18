-- Batch 9 theme 8: leaked secret keys and per-member preferences.

-- A secret key is marked leaked when it is sent from a browser page on another site, or when a
-- secret scanner (GitHub secret scanning, gitleaks, trufflehog...) reports finding it somewhere.
ALTER TABLE bauta.api_keys
  ADD COLUMN IF NOT EXISTS leaked_at timestamptz,
  ADD COLUMN IF NOT EXISTS leak_source text,
  ADD COLUMN IF NOT EXISTS leak_url text,
  -- The key made to replace this one (rotate).
  ADD COLUMN IF NOT EXISTS replaced_by uuid REFERENCES bauta.api_keys (id) ON DELETE SET NULL;

CREATE INDEX IF NOT EXISTS api_keys_leaked_idx ON bauta.api_keys (leaked_at) WHERE leaked_at IS NOT NULL AND revoked_at IS NULL;

-- What a member chose for themselves in Studio: keyboard shortcuts turned off or rebound.
ALTER TABLE bauta.admin_members
  ADD COLUMN IF NOT EXISTS preferences jsonb NOT NULL DEFAULT '{}'::jsonb
    CHECK (jsonb_typeof(preferences) = 'object' AND pg_column_size(preferences) < 16384);
