-- 0088: alert silences (M3.3, docs/observability.md#silences). While a silence covers a rule, an
-- incident it opens is recorded but nobody is told; if it still fires when the silence ends, the
-- channels are told then.
CREATE TABLE IF NOT EXISTS bauta.alert_silences (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  -- Which rules: one rule, every rule of a severity, or (both null) every rule.
  rule_id     uuid REFERENCES bauta.alert_rules (id) ON DELETE CASCADE,
  severity    text CHECK (severity IS NULL OR severity IN ('info', 'warning', 'critical')),
  starts_at   timestamptz NOT NULL DEFAULT now(),
  ends_at     timestamptz NOT NULL,
  reason      text NOT NULL DEFAULT '',
  created_by  text,
  created_at  timestamptz NOT NULL DEFAULT now(),
  CHECK (ends_at > starts_at)
);
CREATE INDEX IF NOT EXISTS alert_silences_ends_idx ON bauta.alert_silences (ends_at);
REVOKE ALL ON bauta.alert_silences FROM PUBLIC;

ALTER TABLE bauta.alert_incidents ADD COLUMN IF NOT EXISTS silenced boolean NOT NULL DEFAULT false;
