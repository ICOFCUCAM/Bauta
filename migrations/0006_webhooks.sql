-- 0006: database webhooks (HTTP calls on row changes) with a durable delivery queue.

CREATE TABLE stopalava.webhooks (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name          text NOT NULL UNIQUE CHECK (name ~ '^[a-z0-9][a-z0-9_-]{0,62}$'),
  table_schema  text NOT NULL DEFAULT 'public',
  table_name    text NOT NULL,
  events        text[] NOT NULL CHECK (events <@ ARRAY['INSERT', 'UPDATE', 'DELETE'] AND cardinality(events) > 0),
  url           text NOT NULL,
  secret        text NOT NULL,
  headers       jsonb NOT NULL DEFAULT '{}'::jsonb,
  enabled       boolean NOT NULL DEFAULT true,
  created_at    timestamptz NOT NULL DEFAULT now(),
  updated_at    timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE stopalava.webhook_deliveries (
  id              bigserial PRIMARY KEY,
  webhook_id      uuid NOT NULL REFERENCES stopalava.webhooks(id) ON DELETE CASCADE,
  event           jsonb NOT NULL,
  status          text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'delivered', 'dead')),
  attempts        int NOT NULL DEFAULT 0,
  next_attempt_at timestamptz NOT NULL DEFAULT now(),
  last_status     int,
  last_error      text,
  created_at      timestamptz NOT NULL DEFAULT now(),
  delivered_at    timestamptz
);
CREATE INDEX webhook_deliveries_due_idx ON stopalava.webhook_deliveries (next_attempt_at) WHERE status = 'pending';
CREATE INDEX webhook_deliveries_hook_idx ON stopalava.webhook_deliveries (webhook_id, id DESC);

-- Runs in the transaction that changed the row: the event is only queued if
-- that transaction commits. SECURITY DEFINER because the writer (e.g. an
-- authenticated user) has no access to the stopalava schema; search_path is
-- pinned so the function can't be hijacked.
CREATE FUNCTION stopalava.enqueue_webhook() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
BEGIN
  INSERT INTO stopalava.webhook_deliveries (webhook_id, event)
  VALUES (
    TG_ARGV[0]::uuid,
    jsonb_build_object(
      'type', TG_OP,
      'schema', TG_TABLE_SCHEMA,
      'table', TG_TABLE_NAME,
      'record', CASE WHEN TG_OP = 'DELETE' THEN NULL ELSE to_jsonb(NEW) END,
      'old_record', CASE WHEN TG_OP = 'INSERT' THEN NULL ELSE to_jsonb(OLD) END
    )
  );
  RETURN NULL;
END $$;
REVOKE EXECUTE ON FUNCTION stopalava.enqueue_webhook() FROM PUBLIC;
