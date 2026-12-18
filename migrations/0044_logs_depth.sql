-- Batch 9 theme 7: more of what happens in the logs explorer and SQL over logs.
-- Pipelines and read replicas write events to bauta.logs (services "pipelines" and "replicas");
-- the storage access log (with its cache column) becomes readable by bauta_log_reader.

CREATE OR REPLACE VIEW bauta_logs.pipeline_logs AS SELECT * FROM bauta_logs.logs WHERE service = 'pipelines';
CREATE OR REPLACE VIEW bauta_logs.replica_logs AS SELECT * FROM bauta_logs.logs WHERE service = 'replicas';
CREATE OR REPLACE VIEW bauta_logs.storage_access AS
  SELECT at, request_id, method, operation, bucket_id, name, status, bytes_in, bytes_out, duration_ms,
         role, user_id, ip::text AS ip, user_agent, cache
    FROM storage.access_log;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'bauta_log_reader') THEN
    GRANT SELECT ON bauta_logs.pipeline_logs, bauta_logs.replica_logs, bauta_logs.storage_access TO bauta_log_reader;
  END IF;
EXCEPTION WHEN insufficient_privilege THEN
  RAISE NOTICE 'bauta_log_reader grants skipped: %', SQLERRM;
END $$;
