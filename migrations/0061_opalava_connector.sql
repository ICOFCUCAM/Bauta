-- 0061: the OPALAVA connector (docs/security.md#opalava-connector, protocol bauta-opalava/1 in
-- docs/protocols/). Off unless connected: every table stays empty until an owner enrolls Bauta.
-- Sealed columns are AES-GCM boxes made from VAULT_KEY (purpose 'opalava-connector'); no API role
-- can read any of these tables.

-- The one connection, while there is one.
CREATE TABLE IF NOT EXISTS bauta.opalava_connection (
  one                  boolean PRIMARY KEY DEFAULT true CHECK (one),
  url                  text NOT NULL,
  name                 text NOT NULL,
  installation_id      uuid NOT NULL,
  tenant_id            text,
  status               text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'revoked')),
  key_id               text NOT NULL,
  public_key           text NOT NULL,
  private_key_sealed   text NOT NULL,
  credential_sealed    text NOT NULL,
  pseudonym_key_sealed text NOT NULL,
  -- Action classes the owner lets Bauta apply without asking.
  auto_apply           text[] NOT NULL DEFAULT '{}',
  -- The next events batch's sequence, and the events dropped since the last batch.
  next_sequence        bigint NOT NULL DEFAULT 1,
  dropped              bigint NOT NULL DEFAULT 0,
  -- A signed batch sent but not yet accepted: resent unchanged until it is.
  pending_batch        jsonb,
  pending_ids          bigint[],
  -- Decisions: the poll cursor and the highest sequence accepted.
  poll_after           bigint NOT NULL DEFAULT 0,
  last_sequence        bigint NOT NULL DEFAULT 0,
  -- Where each event source was read up to.
  cursors              jsonb NOT NULL DEFAULT '{}',
  failures             int NOT NULL DEFAULT 0,
  retry_after          timestamptz,
  last_batch_at        timestamptz,
  last_batch_sequence  bigint,
  last_batch_error     text,
  last_poll_at         timestamptz,
  last_poll_error      text,
  last_posture_at      timestamptz,
  connected_by         text,
  connected_at         timestamptz NOT NULL DEFAULT now(),
  revoked_at           timestamptz
);

-- OPALAVA's signing keys, pinned at enrollment or announced later. Trusted only once confirmed.
CREATE TABLE IF NOT EXISTS bauta.opalava_keys (
  key_id        text PRIMARY KEY,
  public_key    text NOT NULL,
  fingerprint   text NOT NULL,
  source        text NOT NULL CHECK (source IN ('enrollment', 'announced')),
  decision_id   uuid,
  expires_at    timestamptz,
  added_at      timestamptz NOT NULL DEFAULT now(),
  confirmed_at  timestamptz,
  confirmed_by  text
);

-- Events waiting to be sent, oldest first. Bounded (OPALAVA_SPOOL_MAX_ROWS): the oldest are
-- dropped and counted.
CREATE TABLE IF NOT EXISTS bauta.opalava_spool (
  id         bigserial PRIMARY KEY,
  event      jsonb NOT NULL,
  bytes      int NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);

-- How many events each accepted batch carried (for a 409 that asks for batches no longer kept).
CREATE TABLE IF NOT EXISTS bauta.opalava_batches (
  sequence   bigint PRIMARY KEY,
  events     int NOT NULL,
  sent_at    timestamptz NOT NULL DEFAULT now()
);

-- userRef → user, so that a decision about a pseudonym can be applied. OPALAVA never sees user ids.
CREATE TABLE IF NOT EXISTS bauta.opalava_user_refs (
  user_ref   text PRIMARY KEY,
  user_id    uuid NOT NULL REFERENCES auth.users (id) ON DELETE CASCADE,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS opalava_user_refs_user_idx ON bauta.opalava_user_refs (user_id);

-- Every decision received, with its check result and what became of it.
CREATE TABLE IF NOT EXISTS bauta.opalava_decisions (
  id           bigserial PRIMARY KEY,
  decision_id  text,
  sequence     bigint,
  key_id       text,
  action       text,
  scope        jsonb,
  reason       text,
  case_ref     text,
  issued_at    timestamptz,
  not_before   timestamptz,
  expires_at   timestamptz,
  message      jsonb NOT NULL,
  received_at  timestamptz NOT NULL DEFAULT now(),
  -- valid or a rejection code (docs/protocols/bauta-opalava-1.md §6.2, or local_policy).
  check_result text NOT NULL,
  status       text NOT NULL CHECK (status IN ('held', 'waiting', 'inbox', 'applied', 'dismissed', 'rejected',
                                               'expired', 'lifted')),
  detail       text,
  decided_by   text,
  decided_at   timestamptz,
  lifted_at    timestamptz
);
CREATE INDEX IF NOT EXISTS opalava_decisions_status_idx ON bauta.opalava_decisions (status, received_at DESC);
CREATE INDEX IF NOT EXISTS opalava_decisions_decision_idx ON bauta.opalava_decisions (decision_id);

-- Decision ids already received (replay protection, §6.2 step 5).
CREATE TABLE IF NOT EXISTS bauta.opalava_seen (
  decision_id text PRIMARY KEY,
  seen_at     timestamptz NOT NULL DEFAULT now()
);

-- Restrictions in force because of a decision. Lifted at expiry, on withdraw and on disconnect.
CREATE TABLE IF NOT EXISTS bauta.opalava_restrictions (
  id          bigserial PRIMARY KEY,
  decision_id text NOT NULL,
  action      text NOT NULL,
  target      jsonb NOT NULL,
  applied_at  timestamptz NOT NULL DEFAULT now(),
  expires_at  timestamptz,
  lifted_at   timestamptz,
  lift_reason text
);
CREATE INDEX IF NOT EXISTS opalava_restrictions_active_idx ON bauta.opalava_restrictions (expires_at)
  WHERE lifted_at IS NULL;

REVOKE ALL ON bauta.opalava_connection, bauta.opalava_keys, bauta.opalava_spool, bauta.opalava_batches,
  bauta.opalava_user_refs, bauta.opalava_decisions, bauta.opalava_seen, bauta.opalava_restrictions
  FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON SEQUENCE bauta.opalava_spool_id_seq, bauta.opalava_decisions_id_seq, bauta.opalava_restrictions_id_seq
  FROM PUBLIC, anon, authenticated, service_role;

-- quarantine_object puts a stored file in the upload quarantine, where an administrator reviews it.
ALTER TABLE bauta.storage_quarantine DROP CONSTRAINT IF EXISTS storage_quarantine_kind_check;
ALTER TABLE bauta.storage_quarantine ADD CONSTRAINT storage_quarantine_kind_check
  CHECK (kind IN ('malware_detected', 'content_rejected', 'opalava_decision'));
