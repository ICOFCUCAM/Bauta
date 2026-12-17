-- Advisor rules (gap batch 3): an administrator can turn a rule off or give it another level.
-- Rules without a row are on, at their default level.
CREATE TABLE IF NOT EXISTS bauta.advisor_rules (
  kind        text PRIMARY KEY,
  enabled     boolean NOT NULL DEFAULT true,
  level       text CHECK (level IN ('error', 'warn', 'info')),
  updated_at  timestamptz NOT NULL DEFAULT now(),
  updated_by  text
);
REVOKE ALL ON bauta.advisor_rules FROM PUBLIC, anon, authenticated, service_role;
