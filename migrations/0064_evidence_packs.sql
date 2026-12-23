-- 0064: compliance evidence packs (docs/compliance.md). A pack is a .tar.gz of facts collected
-- from this installation, with a manifest of SHA-256 hashes signed by an Ed25519 key that is kept
-- here, sealed with VAULT_KEY (purpose 'compliance-evidence'), the way the OPALAVA connector keeps
-- its key. No API role can read these tables.

-- The signing keys: the newest unretired one signs; retired ones are kept so older packs can be
-- traced to the key that signed them.
CREATE TABLE IF NOT EXISTS bauta.evidence_keys (
  key_id             text PRIMARY KEY,
  public_key         text NOT NULL,
  fingerprint        text NOT NULL UNIQUE,
  private_key_sealed text NOT NULL,
  created_at         timestamptz NOT NULL DEFAULT now(),
  retired_at         timestamptz
);
CREATE UNIQUE INDEX IF NOT EXISTS evidence_keys_one_current ON bauta.evidence_keys ((true)) WHERE retired_at IS NULL;

-- Every pack generated, with the archive itself (packs are small: facts, not data). The archive
-- of older packs is dropped past EVIDENCE_KEEP; the row stays as history.
CREATE TABLE IF NOT EXISTS bauta.evidence_packs (
  id               text PRIMARY KEY,
  period_from      timestamptz NOT NULL,
  period_to        timestamptz NOT NULL,
  created_at       timestamptz NOT NULL DEFAULT now(),
  created_by       text NOT NULL,
  key_id           text NOT NULL REFERENCES bauta.evidence_keys (key_id),
  key_fingerprint  text NOT NULL,
  manifest_sha256  text NOT NULL,
  archive_sha256   text NOT NULL,
  size_bytes       int NOT NULL,
  files            int NOT NULL,
  summary          jsonb NOT NULL DEFAULT '{}',
  archive          bytea,
  CHECK (period_to > period_from)
);
CREATE INDEX IF NOT EXISTS evidence_packs_created_idx ON bauta.evidence_packs (created_at DESC);

REVOKE ALL ON bauta.evidence_keys, bauta.evidence_packs FROM PUBLIC, anon, authenticated, service_role;
