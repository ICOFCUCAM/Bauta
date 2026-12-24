-- 0085: audit chain heads anchored outside the database (M2.9, D-20, docs/security.md#audit-anchors).
-- One row per anchor written to the locked bucket, and one per check of the chains against the
-- newest anchor read back from it. The bucket, not this table, is what an attacker cannot change.
CREATE TABLE IF NOT EXISTS bauta.audit_anchors (
  id            bigserial PRIMARY KEY,
  created_at    timestamptz NOT NULL DEFAULT now(),
  kind          text NOT NULL CHECK (kind IN ('write', 'check')),
  trigger       text NOT NULL DEFAULT 'scheduled' CHECK (trigger IN ('scheduled', 'manual')),
  ok            boolean,
  object_key    text,
  admin_last_id bigint,
  admin_hash    text,
  auth_last_pos bigint,
  auth_hash     text,
  lock_mode     text,
  locked_until  timestamptz,
  detail        jsonb NOT NULL DEFAULT '{}',
  error         text
);
CREATE INDEX IF NOT EXISTS audit_anchors_kind_idx ON bauta.audit_anchors (kind, id DESC);
REVOKE ALL ON bauta.audit_anchors FROM PUBLIC;
