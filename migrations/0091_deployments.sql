-- 0091: deployment history and named environments (M4.6). Additive: a new table and a nullable
-- column; nothing existing changes.

-- One row per deployment of this project: a server starting on a version not seen before, an
-- upgrade run by `bauta upgrade`, or a deployment reported by an external system (for example
-- DeployPro calling POST /admin/v1/deployments).
CREATE TABLE IF NOT EXISTS bauta.deployments (
  id               bigserial PRIMARY KEY,
  version          text NOT NULL CHECK (length(version) BETWEEN 1 AND 100),
  release          text CHECK (release IS NULL OR length(release) <= 200),
  previous_version text,
  source           text NOT NULL CHECK (source IN ('startup', 'upgrade', 'external')),
  status           text NOT NULL CHECK (status IN ('running', 'succeeded', 'failed', 'rolled_back', 'aborted')),
  node             text,
  actor            text,
  -- What the deployer reports: steps, a build link, a commit. At most 16 kB (checked by the API).
  detail           jsonb NOT NULL DEFAULT '{}',
  started_at       timestamptz NOT NULL DEFAULT now(),
  finished_at      timestamptz
);
CREATE INDEX IF NOT EXISTS deployments_recent ON bauta.deployments (started_at DESC);
REVOKE ALL ON bauta.deployments FROM PUBLIC;

-- The environment a linked project serves (production, staging, development, or a name of the
-- owner's choosing), for Studio's environment selector. Null: not labelled.
ALTER TABLE bauta.org_projects ADD COLUMN IF NOT EXISTS environment text
  CHECK (environment IS NULL OR environment ~ '^[a-z][a-z0-9-]{0,31}$');
