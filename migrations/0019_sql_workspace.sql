-- The SQL editor's workspace (design 09): saved queries, private or shared with the team, in
-- folders, with tags; favorites are per person.
CREATE TABLE IF NOT EXISTS stopalava.sql_snippets (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name        text NOT NULL CHECK (length(name) BETWEEN 1 AND 200),
  sql         text NOT NULL CHECK (length(sql) <= 1000000),
  description text,
  folder      text CHECK (folder IS NULL OR length(folder) <= 200),
  tags        text[] NOT NULL DEFAULT '{}',
  shared      boolean NOT NULL DEFAULT false,
  owner       text NOT NULL,
  created_at  timestamptz NOT NULL DEFAULT now(),
  updated_at  timestamptz NOT NULL DEFAULT now(),
  updated_by  text
);
CREATE INDEX IF NOT EXISTS sql_snippets_owner_idx ON stopalava.sql_snippets (owner);
CREATE TABLE IF NOT EXISTS stopalava.sql_snippet_favorites (
  snippet_id uuid NOT NULL REFERENCES stopalava.sql_snippets (id) ON DELETE CASCADE,
  actor      text NOT NULL,
  at         timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (actor, snippet_id)
);
CREATE INDEX IF NOT EXISTS sql_snippet_favorites_snippet_idx ON stopalava.sql_snippet_favorites (snippet_id);
