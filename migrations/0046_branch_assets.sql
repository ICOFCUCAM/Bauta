-- 0046 (batch 9 theme 8): branches carry Edge Functions, function secrets and runtime settings.
-- Each branch keeps its own copies in its database's bauta tables. To tell who changed what, the
-- branch records a fingerprint of every item as main had it when the branch was made (or last
-- synced or merged), and as the branch had it right after its last merge.
ALTER TABLE bauta.branches
  ADD COLUMN IF NOT EXISTS assets_base        jsonb,
  ADD COLUMN IF NOT EXISTS assets_branch_base jsonb;
