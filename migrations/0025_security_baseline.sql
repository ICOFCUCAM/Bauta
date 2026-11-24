-- Configuration drift detection (design 11): the security settings an operator approved, so the
-- posture audit can report any production setting that has changed since.
CREATE TABLE IF NOT EXISTS sentinel.config_baseline (
  id          smallint PRIMARY KEY DEFAULT 1 CHECK (id = 1),
  settings    jsonb NOT NULL,
  approved_by text NOT NULL,
  approved_at timestamptz NOT NULL DEFAULT now()
);
REVOKE ALL ON sentinel.config_baseline FROM PUBLIC, anon, authenticated, service_role;
