-- 0081: the Auth audit trail becomes append-only and hash-chained (M1, docs/security.md#auth-audit-trail).
--
-- Sign-ins and token refreshes write here all the time, so the chain is not built inside each
-- transaction (that would make every auth request wait for one lock). Instead:
--   * at insert, a trigger stores payload_hash = sha256(f(payload::text) || '|' || f(ip_address)),
--     where f(NULL) = '~': the entry's content, fixed from the start;
--   * a sealer (src/auth/audit-chain.ts, every few seconds) gives new entries the next chain
--     positions in order and sets
--       hash = sha256(prev_hash || '|' || chain_pos || '|' || id || '|' || created_at || '|' || payload_hash)
--     with created_at in UTC as YYYY-MM-DDTHH:MI:SS.USZ; the first entry's prev_hash is 64 zeros.
-- Entries can't be changed or deleted, except: the sealer setting the chain columns once; a data
-- erasure replacing who and from where (payload_hash stays, so the chain still verifies and the
-- entry reads as erased); and retention deleting the oldest chained entries, which moves the
-- chain's base. Like every trigger, a database owner can get around this; the chain shows it.

ALTER TABLE auth.audit_log_entries
  ADD COLUMN IF NOT EXISTS payload_hash text,
  ADD COLUMN IF NOT EXISTS chain_pos bigint,
  ADD COLUMN IF NOT EXISTS prev_hash text,
  ADD COLUMN IF NOT EXISTS hash text;
CREATE UNIQUE INDEX IF NOT EXISTS audit_log_entries_chain_idx
  ON auth.audit_log_entries (chain_pos) WHERE chain_pos IS NOT NULL;
CREATE INDEX IF NOT EXISTS audit_log_entries_unchained_idx
  ON auth.audit_log_entries (created_at, id) WHERE chain_pos IS NULL;

-- The chain's newest entry (the sealer locks this row) and its base: the last entry retention removed.
CREATE TABLE IF NOT EXISTS auth.audit_chain_head (
  one        boolean PRIMARY KEY DEFAULT true CHECK (one),
  last_pos   bigint NOT NULL DEFAULT 0,
  hash       text NOT NULL DEFAULT repeat('0', 64),
  base_pos   bigint NOT NULL DEFAULT 0,
  base_hash  text NOT NULL DEFAULT repeat('0', 64),
  updated_at timestamptz NOT NULL DEFAULT now()
);
INSERT INTO auth.audit_chain_head (one) VALUES (true) ON CONFLICT DO NOTHING;
REVOKE ALL ON auth.audit_chain_head FROM PUBLIC, anon, authenticated;
GRANT SELECT ON auth.audit_chain_head TO service_role;

CREATE OR REPLACE FUNCTION auth.audit_payload_hash(payload json, ip text) RETURNS text
LANGUAGE sql IMMUTABLE AS $$
  SELECT encode(sha256(convert_to(coalesce(payload::text, '~') || '|' || coalesce(ip, '~'), 'UTF8')), 'hex')
$$;

CREATE OR REPLACE FUNCTION auth.audit_entry_hash(prev text, pos bigint, id uuid, created_at timestamptz, payload_hash text)
RETURNS text
LANGUAGE sql IMMUTABLE AS $$
  SELECT encode(sha256(convert_to(
    prev || '|' || pos::text || '|' || coalesce(id::text, '~') || '|'
      || coalesce(to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"'), '~') || '|' || payload_hash,
    'UTF8')), 'hex')
$$;

CREATE OR REPLACE FUNCTION auth.audit_log_guard() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  head auth.audit_chain_head;
BEGIN
  IF TG_OP = 'INSERT' THEN
    NEW.created_at := coalesce(NEW.created_at, now());
    NEW.payload_hash := auth.audit_payload_hash(NEW.payload, NEW.ip_address);
    NEW.chain_pos := NULL;
    NEW.prev_hash := NULL;
    NEW.hash := NULL;
    RETURN NEW;
  END IF;
  IF TG_OP = 'UPDATE' THEN
    -- The sealer: the chain columns, once.
    IF current_setting('bauta.auth_audit_seal', true) = 'on' AND OLD.chain_pos IS NULL AND NEW.chain_pos IS NOT NULL
       AND NEW.id = OLD.id AND NEW.created_at IS NOT DISTINCT FROM OLD.created_at
       AND NEW.payload::text IS NOT DISTINCT FROM OLD.payload::text AND NEW.ip_address = OLD.ip_address
       AND NEW.payload_hash = OLD.payload_hash THEN
      RETURN NEW;
    END IF;
    -- A data erasure: who and from where, nothing else.
    IF current_setting('bauta.auth_audit_erasure', true) = 'on'
       AND NEW.id = OLD.id AND NEW.created_at IS NOT DISTINCT FROM OLD.created_at
       AND NEW.payload_hash IS NOT DISTINCT FROM OLD.payload_hash
       AND NEW.chain_pos IS NOT DISTINCT FROM OLD.chain_pos AND NEW.prev_hash IS NOT DISTINCT FROM OLD.prev_hash
       AND NEW.hash IS NOT DISTINCT FROM OLD.hash THEN
      RETURN NEW;
    END IF;
    RAISE EXCEPTION 'auth.audit_log_entries is append-only';
  END IF;
  -- DELETE: retention only, oldest chained entries first, never the newest, never under legal hold.
  IF current_setting('bauta.audit_prune', true) = 'auth_retention' AND OLD.chain_pos IS NOT NULL THEN
    IF EXISTS (SELECT 1 FROM bauta.audit_legal_hold WHERE active) THEN
      RAISE EXCEPTION 'the audit trails are under legal hold';
    END IF;
    SELECT * INTO head FROM auth.audit_chain_head WHERE one FOR UPDATE;
    IF OLD.chain_pos >= head.last_pos THEN
      RAISE EXCEPTION 'the newest entry of the auth audit chain is never deleted';
    END IF;
    IF OLD.chain_pos > head.base_pos THEN
      UPDATE auth.audit_chain_head SET base_pos = OLD.chain_pos, base_hash = OLD.hash, updated_at = now() WHERE one;
    END IF;
    RETURN OLD;
  END IF;
  RAISE EXCEPTION 'auth.audit_log_entries is append-only';
END $$;

-- Content hashes for the entries already there; the sealer chains them, oldest first.
UPDATE auth.audit_log_entries SET payload_hash = auth.audit_payload_hash(payload, ip_address) WHERE payload_hash IS NULL;

DROP TRIGGER IF EXISTS audit_log_entries_guard ON auth.audit_log_entries;
CREATE TRIGGER audit_log_entries_guard BEFORE INSERT OR UPDATE OR DELETE ON auth.audit_log_entries
  FOR EACH ROW EXECUTE FUNCTION auth.audit_log_guard();
-- TRUNCATE skips row triggers: refuse it too.
CREATE OR REPLACE FUNCTION auth.audit_log_no_truncate() RETURNS trigger
LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'auth.audit_log_entries is append-only'; END $$;
DROP TRIGGER IF EXISTS audit_log_entries_no_truncate ON auth.audit_log_entries;
CREATE TRIGGER audit_log_entries_no_truncate BEFORE TRUNCATE ON auth.audit_log_entries
  FOR EACH STATEMENT EXECUTE FUNCTION auth.audit_log_no_truncate();
