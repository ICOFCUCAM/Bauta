-- Edge Function version history and rollback (design 11).
-- Every deploy, from the API, the CLI or Studio, is kept here with its source and settings, so an
-- earlier version can be inspected and redeployed. The newest 50 versions of each function are kept.

CREATE TABLE IF NOT EXISTS stopalava.function_versions (
  function    text NOT NULL REFERENCES stopalava.functions(name) ON DELETE CASCADE ON UPDATE CASCADE,
  version     int NOT NULL,
  source      text NOT NULL,
  hash        text NOT NULL,
  settings    jsonb NOT NULL,
  deployed_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (function, version)
);

CREATE OR REPLACE FUNCTION stopalava.record_function_version() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'UPDATE' AND NEW.version = OLD.version THEN
    RETURN NULL; -- a settings change that isn't a deploy
  END IF;
  INSERT INTO stopalava.function_versions (function, version, source, hash, settings)
  VALUES (NEW.name, NEW.version, NEW.source, NEW.hash, jsonb_build_object(
    'verify_jwt', NEW.verify_jwt, 'timeout_ms', NEW.timeout_ms, 'memory_mb', NEW.memory_mb,
    'allowed_hosts', NEW.allowed_hosts, 'service_key', NEW.service_key, 'warm_instances', NEW.warm_instances))
  ON CONFLICT (function, version) DO NOTHING;
  DELETE FROM stopalava.function_versions
   WHERE function = NEW.name
     AND version < (SELECT min(version) FROM (
       SELECT version FROM stopalava.function_versions WHERE function = NEW.name ORDER BY version DESC LIMIT 50) newest);
  RETURN NULL;
END;
$$;

DROP TRIGGER IF EXISTS functions_versioned ON stopalava.functions;
CREATE TRIGGER functions_versioned
  AFTER INSERT OR UPDATE ON stopalava.functions
  FOR EACH ROW EXECUTE FUNCTION stopalava.record_function_version();

-- Functions deployed before this migration: their current version is the first one on record.
INSERT INTO stopalava.function_versions (function, version, source, hash, settings, deployed_at)
SELECT name, version, source, hash, jsonb_build_object(
  'verify_jwt', verify_jwt, 'timeout_ms', timeout_ms, 'memory_mb', memory_mb,
  'allowed_hosts', allowed_hosts, 'service_key', service_key, 'warm_instances', warm_instances), updated_at
  FROM stopalava.functions
ON CONFLICT (function, version) DO NOTHING;
