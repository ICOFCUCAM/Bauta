-- 0002: append-only audit trail of administrative actions.

CREATE TABLE stopalava.audit_log (
  id          bigserial PRIMARY KEY,
  at          timestamptz NOT NULL DEFAULT now(),
  actor       text NOT NULL,          -- 'service_role' or a user id
  action      text NOT NULL,          -- e.g. user.ban, bucket.delete, sentinel.unblock
  target      text,
  ip          text,
  request_id  text,
  detail      jsonb NOT NULL DEFAULT '{}'::jsonb
);
CREATE INDEX audit_log_at_idx ON stopalava.audit_log (at);
CREATE INDEX audit_log_action_idx ON stopalava.audit_log (action);

-- Entries can be added but never changed or removed, so the trail can't be
-- quietly rewritten through the application. (A database superuser can still
-- drop the trigger; ship the log to external storage if that matters.)
CREATE FUNCTION stopalava.audit_log_immutable() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'stopalava.audit_log is append-only';
END $$;

CREATE TRIGGER audit_log_immutable
  BEFORE UPDATE OR DELETE OR TRUNCATE ON stopalava.audit_log
  FOR EACH STATEMENT EXECUTE FUNCTION stopalava.audit_log_immutable();
