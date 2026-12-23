-- 0063: audit retention per stream, legal hold, signed archives of the audit log, saved filters
-- (BEFORE-STRIPE P5, docs/security.md#audit-retention-and-archives).
--
-- The audit log's oldest entries can now be pruned, but only through an archive: the pruned range
-- is first written to a signed, hash-linked archive file, then the chain head records where the
-- kept chain starts (base_id, base_hash). Verification starts from base_hash instead of 64 zeros
-- and checks that the archives link up from the first entry ever written to base_hash.

ALTER TABLE bauta.audit_chain_head
  ADD COLUMN IF NOT EXISTS base_id bigint NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS base_hash text NOT NULL DEFAULT repeat('0', 64);

-- Every archive written by retention, for every audit stream. For the admin audit log (stream
-- admin_audit) the chain fields say which part of the chain the file holds.
CREATE TABLE IF NOT EXISTS bauta.audit_archives (
  id              bigserial PRIMARY KEY,
  stream          text NOT NULL CHECK (stream IN ('admin_audit', 'auth_audit', 'security_events', 'opalava_decisions')),
  first_id        bigint,
  last_id         bigint,
  first_prev_hash text,
  last_hash       text,
  entries         bigint NOT NULL,
  file            text NOT NULL,
  offsite         text,
  bytes           bigint NOT NULL,
  sha256          text NOT NULL,
  key_id          text,
  public_key      text,
  created_at      timestamptz NOT NULL DEFAULT now(),
  created_by      text NOT NULL DEFAULT 'retention'
);
CREATE INDEX IF NOT EXISTS audit_archives_stream_idx ON bauta.audit_archives (stream, id);

-- Retention chosen in Studio or the API, per stream; a missing row or a null uses the environment.
CREATE TABLE IF NOT EXISTS bauta.audit_retention_policies (
  stream     text PRIMARY KEY CHECK (stream IN ('admin_audit', 'auth_audit', 'security_events', 'opalava_decisions')),
  keep_days  int CHECK (keep_days BETWEEN 0 AND 36500),
  archive    boolean,
  updated_at timestamptz NOT NULL DEFAULT now(),
  updated_by text NOT NULL
);

-- A legal hold pauses every deletion from the audit streams until it is released.
CREATE TABLE IF NOT EXISTS bauta.audit_legal_hold (
  one        boolean PRIMARY KEY DEFAULT true CHECK (one),
  active     boolean NOT NULL DEFAULT false,
  reason     text,
  set_by     text,
  set_at     timestamptz
);
INSERT INTO bauta.audit_legal_hold (one) VALUES (true) ON CONFLICT DO NOTHING;

-- Named audit log searches, shared by everyone who can read the audit log.
CREATE TABLE IF NOT EXISTS bauta.audit_saved_filters (
  id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name       text NOT NULL UNIQUE CHECK (length(name) BETWEEN 1 AND 100),
  filters    jsonb NOT NULL,
  created_by text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);

-- Still append-only, except for retention's own delete of archived entries (it sets
-- bauta.audit_prune for its transaction), and never while a legal hold is on. Like every trigger,
-- a database owner can still get around this; the chain and the archives show it if they do.
CREATE OR REPLACE FUNCTION bauta.audit_log_immutable() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' AND current_setting('bauta.audit_prune', true) = 'archived' THEN
    IF EXISTS (SELECT 1 FROM bauta.audit_legal_hold WHERE active) THEN
      RAISE EXCEPTION 'bauta.audit_log is under legal hold';
    END IF;
    RETURN NULL;
  END IF;
  RAISE EXCEPTION 'bauta.audit_log is append-only';
END $$;

-- Searching by address and outcome.
CREATE INDEX IF NOT EXISTS audit_log_ip_idx ON bauta.audit_log (ip, id DESC);

REVOKE ALL ON bauta.audit_archives, bauta.audit_retention_policies, bauta.audit_legal_hold, bauta.audit_saved_filters
  FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON SEQUENCE bauta.audit_archives_id_seq FROM PUBLIC, anon, authenticated, service_role;
