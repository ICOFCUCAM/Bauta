-- Runtime settings (gap batch 2): values changed from Studio or the admin API. Each row replaces the
-- environment variable of the same name; deleting the row falls back to the environment again.
-- Secret values are sealed (AES-256-GCM) by the server before they are stored.
CREATE TABLE IF NOT EXISTS bauta.settings (
  key         text PRIMARY KEY CHECK (key ~ '^[A-Z][A-Z0-9_]{1,80}$'),
  value       text NOT NULL,
  secret      boolean NOT NULL DEFAULT false,
  updated_at  timestamptz NOT NULL DEFAULT now(),
  updated_by  text
);
REVOKE ALL ON bauta.settings FROM PUBLIC, anon, authenticated, service_role;
