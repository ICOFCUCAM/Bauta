-- 0004: Broadcast & Presence channels and their authorization.

-- Private channels are authorized with RLS policies on this table, e.g.
--   CREATE POLICY "members read" ON realtime.messages FOR SELECT TO authenticated
--     USING (realtime.topic() = 'room:' || auth.uid());
-- SELECT allows joining (receiving); INSERT allows sending (broadcast, presence).
CREATE TABLE realtime.messages (
  id          bigserial PRIMARY KEY,
  topic       text NOT NULL,
  extension   text NOT NULL CHECK (extension IN ('broadcast', 'presence')),
  event       text,
  payload     jsonb,
  private     boolean NOT NULL DEFAULT true,
  inserted_at timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE realtime.messages ENABLE ROW LEVEL SECURITY;

GRANT USAGE ON SCHEMA realtime TO anon, authenticated, service_role;
GRANT SELECT, INSERT ON realtime.messages TO anon, authenticated;
GRANT ALL ON realtime.messages TO service_role;
GRANT USAGE ON SEQUENCE realtime.messages_id_seq TO anon, authenticated, service_role;

-- Only the server and the database owner manage realtime triggers.
REVOKE EXECUTE ON FUNCTION realtime.enable(regclass) FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION realtime.notify_change() FROM PUBLIC;

-- The topic being authorized, for use in policies.
CREATE FUNCTION realtime.topic() RETURNS text
LANGUAGE sql STABLE AS $$
  SELECT nullif(current_setting('realtime.topic', true), '')
$$;
GRANT EXECUTE ON FUNCTION realtime.topic() TO anon, authenticated, service_role;

-- Broadcast from SQL (triggers, functions): SELECT realtime.send('{"x":1}', 'event', 'topic', false);
CREATE FUNCTION realtime.send(payload jsonb, event text, topic text, private boolean DEFAULT true) RETURNS void
LANGUAGE plpgsql AS $$
DECLARE
  msg text := jsonb_build_object('i', 'db', 'k', 'b', 't', topic, 'v', private, 'e', event, 'p', payload)::text;
BEGIN
  IF octet_length(msg) > 7000 THEN
    RAISE EXCEPTION 'realtime.send payload too large (max ~6KB)';
  END IF;
  PERFORM pg_notify('stopalava_broadcast', msg);
END $$;
REVOKE EXECUTE ON FUNCTION realtime.send(jsonb, text, text, boolean) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION realtime.send(jsonb, text, text, boolean) TO service_role;
