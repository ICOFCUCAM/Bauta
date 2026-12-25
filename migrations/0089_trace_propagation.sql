-- 0089: trace propagation (M3.4, docs/observability.md#traces). Request transactions carry the
-- request's W3C traceparent in application_name ("bauta 00-<trace>-<span>-<flags>"); rows queued
-- inside them record it, so a webhook delivery continues the trace of the change that caused it.
CREATE OR REPLACE FUNCTION bauta.current_traceparent() RETURNS text
  LANGUAGE sql STABLE PARALLEL SAFE
  AS $$ SELECT substring(current_setting('application_name', true) FROM '^bauta (00-[0-9a-f]{32}-[0-9a-f]{16}-0[01])$') $$;
REVOKE EXECUTE ON FUNCTION bauta.current_traceparent() FROM PUBLIC;

-- Stable default: existing rows get NULL without a table rewrite.
ALTER TABLE bauta.webhook_deliveries ADD COLUMN IF NOT EXISTS traceparent text DEFAULT bauta.current_traceparent();
