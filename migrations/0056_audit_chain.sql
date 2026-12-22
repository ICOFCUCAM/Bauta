-- 0056: a hash chain over bauta.audit_log, so a rewritten or deleted entry can be detected
-- (docs/security.md#tamper-evident-audit-log).
--
-- Every entry stores prev_hash (the hash of the entry before it) and
--   hash = sha256(prev_hash || '|' || f(id) || '|' || f(at) || '|' || f(actor) || '|' || f(action)
--                 || '|' || f(target) || '|' || f(ip) || '|' || f(request_id) || '|' || f(detail::text))
-- as lowercase hex, over the UTF-8 bytes, where f(NULL) = '~' and f(x) = octet_length(x) || ':' || x,
-- and `at` is written in UTC as YYYY-MM-DDTHH:MI:SS.USZ. The first entry's prev_hash is 64 zeros.
-- The hash is computed by a trigger, so every way of writing an entry is covered; the chain head
-- row is locked while an entry is added, so concurrent writers line up instead of forking it.

ALTER TABLE bauta.audit_log ADD COLUMN IF NOT EXISTS prev_hash text, ADD COLUMN IF NOT EXISTS hash text;

-- The newest entry in the chain. Writers lock this row; verification also checks the chain ends here.
CREATE TABLE IF NOT EXISTS bauta.audit_chain_head (
  one       boolean PRIMARY KEY DEFAULT true CHECK (one),
  last_id   bigint NOT NULL DEFAULT 0,
  hash      text NOT NULL DEFAULT repeat('0', 64),
  entries   bigint NOT NULL DEFAULT 0,
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE OR REPLACE FUNCTION bauta.audit_log_entry_hash(
  prev text, id bigint, at timestamptz, actor text, action text, target text, ip text, request_id text, detail jsonb
) RETURNS text
LANGUAGE sql IMMUTABLE AS $$
  SELECT encode(sha256(convert_to(
    prev || '|' || concat_ws('|', VARIADIC (
      SELECT array_agg(CASE WHEN x IS NULL THEN '~' ELSE octet_length(x) || ':' || x END ORDER BY n)
        FROM unnest(ARRAY[
          id::text,
          to_char(at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"'),
          actor, action, target, ip, request_id, detail::text
        ]) WITH ORDINALITY AS u(x, n)
    )), 'UTF8')), 'hex')
$$;

CREATE OR REPLACE FUNCTION bauta.audit_log_chain() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  head bauta.audit_chain_head;
BEGIN
  -- Waits for any other transaction adding an entry; under READ COMMITTED it then sees that entry.
  -- Under REPEATABLE READ or SERIALIZABLE a concurrent entry is a serialization failure (retry).
  SELECT * INTO head FROM bauta.audit_chain_head WHERE one FOR UPDATE;
  IF NOT FOUND THEN
    INSERT INTO bauta.audit_chain_head (one) VALUES (true) ON CONFLICT DO NOTHING;
    SELECT * INTO head FROM bauta.audit_chain_head WHERE one FOR UPDATE;
  END IF;
  -- Chain order is id order: an id taken before waiting for the lock is replaced by a newer one.
  IF NEW.id IS NULL OR NEW.id <= head.last_id THEN
    NEW.id := nextval(pg_get_serial_sequence('bauta.audit_log', 'id'));
    IF NEW.id <= head.last_id THEN
      RAISE EXCEPTION 'bauta.audit_log: id % is not after the chain head %', NEW.id, head.last_id;
    END IF;
  END IF;
  NEW.at := coalesce(NEW.at, now());
  NEW.detail := coalesce(NEW.detail, '{}'::jsonb);
  NEW.prev_hash := head.hash;
  NEW.hash := bauta.audit_log_entry_hash(
    head.hash, NEW.id, NEW.at, NEW.actor, NEW.action, NEW.target, NEW.ip, NEW.request_id, NEW.detail);
  UPDATE bauta.audit_chain_head
     SET last_id = NEW.id, hash = NEW.hash, entries = entries + 1, updated_at = now()
   WHERE one;
  RETURN NEW;
END $$;

-- Chain the entries written before this migration, oldest first.
LOCK TABLE bauta.audit_log IN EXCLUSIVE MODE;
ALTER TABLE bauta.audit_log DISABLE TRIGGER audit_log_immutable;
DO $chain$
DECLARE
  r record;
  prev text := repeat('0', 64);
  h text;
  last bigint := 0;
  n bigint := 0;
BEGIN
  FOR r IN SELECT * FROM bauta.audit_log ORDER BY id LOOP
    h := bauta.audit_log_entry_hash(prev, r.id, r.at, r.actor, r.action, r.target, r.ip, r.request_id, r.detail);
    UPDATE bauta.audit_log SET prev_hash = prev, hash = h WHERE id = r.id;
    prev := h;
    last := r.id;
    n := n + 1;
  END LOOP;
  INSERT INTO bauta.audit_chain_head (one, last_id, hash, entries) VALUES (true, last, prev, n)
  ON CONFLICT (one) DO UPDATE SET last_id = excluded.last_id, hash = excluded.hash, entries = excluded.entries,
    updated_at = now();
END
$chain$;
ALTER TABLE bauta.audit_log ENABLE TRIGGER audit_log_immutable;

ALTER TABLE bauta.audit_log ALTER COLUMN prev_hash SET NOT NULL, ALTER COLUMN hash SET NOT NULL;

DROP TRIGGER IF EXISTS audit_log_chain ON bauta.audit_log;
CREATE TRIGGER audit_log_chain
  BEFORE INSERT ON bauta.audit_log
  FOR EACH ROW EXECUTE FUNCTION bauta.audit_log_chain();
