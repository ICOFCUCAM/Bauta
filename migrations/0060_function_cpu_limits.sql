-- Edge Function CPU limits and explicit outbound policy (docs/functions.md#limits).
-- cpu_ms: CPU time one invocation may use; NULL means the server default (FUNCTIONS_CPU_MS).
-- cpu_ms_per_minute: CPU time all of a function's invocations may use per minute on one server;
-- NULL means the server default (FUNCTIONS_CPU_MS_PER_MINUTE), 0 means no per-minute budget.
ALTER TABLE bauta.functions
  ADD COLUMN IF NOT EXISTS cpu_ms int CHECK (cpu_ms BETWEEN 10 AND 150000),
  ADD COLUMN IF NOT EXISTS cpu_ms_per_minute int CHECK (cpu_ms_per_minute BETWEEN 0 AND 3600000);

-- CPU time each invocation used, measured from the function's process.
ALTER TABLE bauta.function_logs ADD COLUMN IF NOT EXISTS cpu_ms int;

-- Versions record the CPU limits and the outbound policy: allowed_hosts NULL is the project
-- default, an empty list denies every outside host, and a list allows only those hosts.
CREATE OR REPLACE FUNCTION bauta.record_function_version() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'UPDATE' AND NEW.version = OLD.version THEN
    -- The lockfile is written right after a deploy; keep it with that version.
    IF NEW.lockfile IS DISTINCT FROM OLD.lockfile THEN
      UPDATE bauta.function_versions SET lockfile = NEW.lockfile WHERE function = NEW.name AND version = NEW.version;
    END IF;
    RETURN NULL;
  END IF;
  INSERT INTO bauta.function_versions (function, version, source, hash, settings, lockfile)
  VALUES (NEW.name, NEW.version, NEW.source, NEW.hash, jsonb_build_object(
    'verify_jwt', NEW.verify_jwt, 'timeout_ms', NEW.timeout_ms, 'memory_mb', NEW.memory_mb,
    'allowed_hosts', NEW.allowed_hosts, 'service_key', NEW.service_key, 'warm_instances', NEW.warm_instances,
    'cpu_ms', NEW.cpu_ms, 'cpu_ms_per_minute', NEW.cpu_ms_per_minute,
    'egress', CASE WHEN NEW.allowed_hosts IS NULL THEN 'default'
                   WHEN cardinality(NEW.allowed_hosts) = 0 THEN 'none' ELSE 'allow_list' END),
    NEW.lockfile)
  ON CONFLICT (function, version) DO NOTHING;
  DELETE FROM bauta.function_versions
   WHERE function = NEW.name
     AND version < (SELECT min(version) FROM (
       SELECT version FROM bauta.function_versions WHERE function = NEW.name ORDER BY version DESC LIMIT 50) newest);
  RETURN NULL;
END;
$$;
