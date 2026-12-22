-- 0052: log views found missing by the December recheck: the connection pooler's events, events
-- that apps send in themselves (the logs warehouse: POST /admin/v1/logs/events), and the auth audit
-- trail, so SQL over logs and the log templates can read them.

CREATE OR REPLACE VIEW bauta_logs.pooler_logs AS SELECT * FROM bauta_logs.logs WHERE service = 'pooler';
CREATE OR REPLACE VIEW bauta_logs.custom_logs AS
  SELECT id, at, data->>'collection' AS collection, level, event, message, data, request_id, trace_id
    FROM bauta_logs.logs WHERE service = 'custom';
CREATE OR REPLACE VIEW bauta_logs.auth_audit AS
  SELECT id, created_at AS at, payload->>'action' AS action, payload->>'actor_id' AS actor_id,
         payload->>'actor_username' AS actor, payload->>'log_type' AS log_type, ip_address AS ip,
         payload->'traits' AS traits
    FROM auth.audit_log_entries;

CREATE INDEX IF NOT EXISTS logs_custom_collection_idx ON bauta.logs ((data->>'collection'), at DESC)
  WHERE service = 'custom';

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'bauta_log_reader') THEN
    GRANT SELECT ON bauta_logs.pooler_logs, bauta_logs.custom_logs, bauta_logs.auth_audit TO bauta_log_reader;
  END IF;
EXCEPTION WHEN insufficient_privilege THEN
  RAISE NOTICE 'bauta_log_reader grants skipped: %', SQLERRM;
END $$;
