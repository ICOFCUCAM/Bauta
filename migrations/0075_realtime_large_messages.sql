-- Large realtime messages (master mandate M1.5). pg_notify refuses payloads of 8000 bytes or more,
-- while REALTIME_MAX_PAYLOAD_BYTES allows up to 3 MiB. A message too large for NOTIFY is written
-- here and only its id is notified; every server reads it once. Rows are removed after a minute.
CREATE TABLE bauta.realtime_messages (
  id bigserial PRIMARY KEY,
  wire text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX realtime_messages_created_at ON bauta.realtime_messages (created_at);
REVOKE ALL ON bauta.realtime_messages FROM PUBLIC;

-- Broadcast from SQL, as before; a large message now goes through the table instead of failing.
CREATE OR REPLACE FUNCTION realtime.send(payload jsonb, event text, topic text, private boolean DEFAULT true) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE
  msg text := jsonb_build_object('i', 'db', 'k', 'b', 't', topic, 'v', private, 'e', event, 'p', payload)::text;
  id bigint;
BEGIN
  IF octet_length(msg) > 3145728 THEN
    RAISE EXCEPTION 'realtime.send payload too large (max 3 MiB)';
  END IF;
  IF octet_length(msg) < 7900 THEN
    PERFORM pg_notify('bauta_broadcast', msg);
  ELSE
    INSERT INTO bauta.realtime_messages (wire) VALUES (msg) RETURNING realtime_messages.id INTO id;
    PERFORM pg_notify('bauta_broadcast', jsonb_build_object('L', id)::text);
  END IF;
END $$;
REVOKE EXECUTE ON FUNCTION realtime.send(jsonb, text, text, boolean) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION realtime.send(jsonb, text, text, boolean) TO service_role;
