-- 0048 (batch 9 theme 8): a GitHub repository connected to the project. Pull requests get a
-- preview branch with the pull request's migrations applied, merges to the production branch
-- deploy the new migrations, and both report back to GitHub as commit statuses.
CREATE TABLE IF NOT EXISTS bauta.github_connection (
  id                 int PRIMARY KEY DEFAULT 1 CHECK (id = 1),
  repo               text NOT NULL CHECK (repo ~ '^[A-Za-z0-9_.-]{1,100}/[A-Za-z0-9_.-]{1,100}$'),
  token_enc          text NOT NULL,
  token_hint         text NOT NULL,
  webhook_secret_enc text NOT NULL,
  production_branch  text NOT NULL DEFAULT 'main',
  migrations_dir     text NOT NULL DEFAULT 'bauta/migrations',
  preview_branches   boolean NOT NULL DEFAULT true,
  deploy_on_merge    boolean NOT NULL DEFAULT true,
  status_checks      boolean NOT NULL DEFAULT true,
  private            boolean,
  hook_id            bigint,
  connected_at       timestamptz NOT NULL DEFAULT now(),
  connected_by       text,
  last_event_at      timestamptz
);
REVOKE ALL ON bauta.github_connection FROM PUBLIC, anon, authenticated, service_role;

-- What the connection did: previews for pull requests, deploys of the production branch, and
-- clean-ups when pull requests close.
CREATE TABLE IF NOT EXISTS bauta.github_runs (
  id           bigserial PRIMARY KEY,
  kind         text NOT NULL CHECK (kind IN ('preview', 'deploy', 'cleanup', 'ping')),
  delivery     text,
  ref          text,
  sha          text,
  pull_request int,
  title        text,
  status       text NOT NULL CHECK (status IN ('queued', 'running', 'success', 'failure', 'skipped')),
  detail       jsonb NOT NULL DEFAULT '{}',
  started_at   timestamptz NOT NULL DEFAULT now(),
  finished_at  timestamptz
);
CREATE UNIQUE INDEX IF NOT EXISTS github_runs_delivery ON bauta.github_runs (delivery) WHERE delivery IS NOT NULL;
CREATE INDEX IF NOT EXISTS github_runs_recent ON bauta.github_runs (started_at DESC);
REVOKE ALL ON bauta.github_runs FROM PUBLIC, anon, authenticated, service_role;
