-- 0083: scheduled re-verification of off-site backup copies (M2.3, docs/backups.md#checking-off-site-copies).
-- One row per run: what was read back from the bucket and checked, and every problem found.
CREATE TABLE IF NOT EXISTS bauta.offsite_verifications (
  id          bigserial PRIMARY KEY,
  started_at  timestamptz NOT NULL DEFAULT now(),
  finished_at timestamptz,
  kind        text NOT NULL DEFAULT 'scheduled' CHECK (kind IN ('scheduled', 'manual')),
  ok          boolean,
  checked     jsonb NOT NULL DEFAULT '{}',
  problems    jsonb NOT NULL DEFAULT '[]',
  error       text
);
CREATE INDEX IF NOT EXISTS offsite_verifications_started_idx ON bauta.offsite_verifications (started_at DESC);
REVOKE ALL ON bauta.offsite_verifications FROM PUBLIC;
