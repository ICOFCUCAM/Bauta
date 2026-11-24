-- Edge Function operations (design 12): dependency lockfiles, deployment previews, saved test
-- cases, and versioned, scoped secrets.

-- The resolved dependency graph with integrity hashes, recorded at deploy and enforced whenever
-- another server (or a rollback) prepares the same version: a registry serving different code fails.
ALTER TABLE stopalava.functions ADD COLUMN IF NOT EXISTS lockfile text;
ALTER TABLE stopalava.function_versions ADD COLUMN IF NOT EXISTS lockfile text;

CREATE OR REPLACE FUNCTION stopalava.record_function_version() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'UPDATE' AND NEW.version = OLD.version THEN
    -- The lockfile is written right after a deploy; keep it with that version.
    IF NEW.lockfile IS DISTINCT FROM OLD.lockfile THEN
      UPDATE stopalava.function_versions SET lockfile = NEW.lockfile WHERE function = NEW.name AND version = NEW.version;
    END IF;
    RETURN NULL;
  END IF;
  INSERT INTO stopalava.function_versions (function, version, source, hash, settings, lockfile)
  VALUES (NEW.name, NEW.version, NEW.source, NEW.hash, jsonb_build_object(
    'verify_jwt', NEW.verify_jwt, 'timeout_ms', NEW.timeout_ms, 'memory_mb', NEW.memory_mb,
    'allowed_hosts', NEW.allowed_hosts, 'service_key', NEW.service_key, 'warm_instances', NEW.warm_instances),
    NEW.lockfile)
  ON CONFLICT (function, version) DO NOTHING;
  DELETE FROM stopalava.function_versions
   WHERE function = NEW.name
     AND version < (SELECT min(version) FROM (
       SELECT version FROM stopalava.function_versions WHERE function = NEW.name ORDER BY version DESC LIMIT 50) newest);
  RETURN NULL;
END;
$$;

-- A build of new code that runs beside production, reached with a preview token, until promoted
-- or it expires.
CREATE TABLE IF NOT EXISTS stopalava.function_previews (
  id          text PRIMARY KEY,
  function    text NOT NULL,
  source      text NOT NULL,
  hash        text NOT NULL,
  settings    jsonb NOT NULL,
  lockfile    text,
  created_by  text,
  created_at  timestamptz NOT NULL DEFAULT now(),
  expires_at  timestamptz NOT NULL
);
CREATE INDEX IF NOT EXISTS function_previews_function_idx ON stopalava.function_previews (function);

-- Request-level test cases, run against a preview before promotion, or on demand.
CREATE TABLE IF NOT EXISTS stopalava.function_tests (
  function    text PRIMARY KEY REFERENCES stopalava.functions(name) ON DELETE CASCADE ON UPDATE CASCADE,
  cases       jsonb NOT NULL,
  updated_at  timestamptz NOT NULL DEFAULT now()
);

-- Secrets: a description, a version per change (the previous values are kept, encrypted, so a
-- rotation can be undone), an optional list of the functions that may see the secret, and when it
-- was last given to an invocation.
ALTER TABLE stopalava.function_secrets
  ADD COLUMN IF NOT EXISTS description   text NOT NULL DEFAULT '',
  ADD COLUMN IF NOT EXISTS version       int NOT NULL DEFAULT 1,
  ADD COLUMN IF NOT EXISTS functions     text[],
  ADD COLUMN IF NOT EXISTS last_used_at  timestamptz;

CREATE TABLE IF NOT EXISTS stopalava.function_secret_versions (
  name        text NOT NULL,
  version     int NOT NULL,
  value_enc   text NOT NULL,
  created_at  timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (name, version)
);
