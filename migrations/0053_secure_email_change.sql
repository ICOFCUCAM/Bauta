-- 0053: secure email change (AUTH_SECURE_EMAIL_CHANGE). Changing a confirmed email sends a code to
-- the current address as well as the new one; the change applies once both are confirmed. The two
-- tokens share a pair_id; confirmed_at records which halves were confirmed.

ALTER TABLE auth.one_time_tokens DROP CONSTRAINT IF EXISTS one_time_tokens_purpose_check;
ALTER TABLE auth.one_time_tokens ADD CONSTRAINT one_time_tokens_purpose_check
  CHECK (purpose IN ('signin', 'current_email'));
ALTER TABLE auth.one_time_tokens
  ADD COLUMN IF NOT EXISTS pair_id uuid,
  ADD COLUMN IF NOT EXISTS confirmed_at timestamptz;
CREATE INDEX IF NOT EXISTS one_time_tokens_pair_idx ON auth.one_time_tokens (pair_id) WHERE pair_id IS NOT NULL;
