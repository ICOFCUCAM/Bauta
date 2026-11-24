-- Database branches (design 10): isolated copies of the database for feature work, previews and
-- AI agents, with the main schema at branch time (for merges) and an expiry.
CREATE TABLE IF NOT EXISTS stopalava.branches (
  name          text PRIMARY KEY CHECK (name ~ '^[a-z][a-z0-9-]{0,39}$'),
  database      text NOT NULL UNIQUE,
  with_data     boolean NOT NULL DEFAULT false,
  -- The schema both sides started from (main's, at branch time or the last merge) ...
  base_snapshot jsonb NOT NULL,
  -- ... and the branch's own state at the last merge (null: same as base_snapshot).
  branch_base   jsonb,
  created_at    timestamptz NOT NULL DEFAULT now(),
  created_by    text NOT NULL,
  expires_at    timestamptz,
  merged_at     timestamptz,
  merged_as     text
);
