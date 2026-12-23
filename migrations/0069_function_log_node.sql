-- Which server ran each Edge Function invocation (the self-hosted counterpart of a region): the
-- server's node id, as listed under Observability → Servers. NULL for invocations logged before.
ALTER TABLE bauta.function_logs ADD COLUMN IF NOT EXISTS node text;
CREATE INDEX IF NOT EXISTS function_logs_node_idx ON bauta.function_logs (function, node, at DESC)
  WHERE node IS NOT NULL;

-- SQL over logs sees it too (columns may only be added at the end of a view).
CREATE OR REPLACE VIEW bauta_logs.function_logs AS
  SELECT id, at, function, version, method, path, status, duration_ms, error, request_id, logs, node
    FROM bauta.function_logs;
