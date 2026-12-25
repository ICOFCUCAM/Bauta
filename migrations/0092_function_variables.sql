-- 0092: plain function variables (M6.12). Additive: a new table; nothing existing changes.

-- Configuration that is not secret (a region, a feature flag, a public URL): stored and shown in
-- clear, unlike bauta.function_secrets. Each is an environment variable for every function, or only
-- for the functions listed. A name is either a secret or a variable, never both (checked by the API).
CREATE TABLE IF NOT EXISTS bauta.function_variables (
  name        text PRIMARY KEY CHECK (name ~ '^[A-Z_][A-Z0-9_]{0,62}$'),
  value       text NOT NULL CHECK (length(value) <= 16384),
  description text NOT NULL DEFAULT '' CHECK (length(description) <= 300),
  functions   text[],
  created_at  timestamptz NOT NULL DEFAULT now(),
  updated_at  timestamptz NOT NULL DEFAULT now()
);
