-- 0041 (gap batch 8): merge requests and sync history on branches, and notebooks.

-- A merge request: a branch put up for review before it is merged into main.
ALTER TABLE bauta.branches
  ADD COLUMN IF NOT EXISTS review_state     text CHECK (review_state IN ('open', 'closed', 'merged')),
  ADD COLUMN IF NOT EXISTS review_title     text,
  ADD COLUMN IF NOT EXISTS review_notes     text,
  ADD COLUMN IF NOT EXISTS review_opened_by text,
  ADD COLUMN IF NOT EXISTS review_opened_at timestamptz,
  -- When main's changes were last brought into the branch, and when it was last recreated.
  ADD COLUMN IF NOT EXISTS synced_at        timestamptz,
  ADD COLUMN IF NOT EXISTS reset_at         timestamptz;

-- Notebooks: markdown and SQL cells, with the last result of each SQL cell kept alongside it.
CREATE TABLE IF NOT EXISTS bauta.notebooks (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name        text NOT NULL CHECK (length(name) BETWEEN 1 AND 200),
  description text,
  -- [{id, type: 'markdown' | 'sql', source, read_only?, result?}]
  cells       jsonb NOT NULL DEFAULT '[]',
  shared      boolean NOT NULL DEFAULT false,
  owner       text NOT NULL,
  created_at  timestamptz NOT NULL DEFAULT now(),
  updated_at  timestamptz NOT NULL DEFAULT now(),
  updated_by  text
);
CREATE INDEX IF NOT EXISTS notebooks_by_owner ON bauta.notebooks (owner, updated_at DESC);

REVOKE ALL ON bauta.notebooks FROM PUBLIC, anon, authenticated, service_role;
