-- Licensing (BEFORE-STRIPE L1, L2): this installation's identity, the licences activated on it and
-- their history. Licences are verified on this server (Ed25519), so activation works offline.

-- One row: a random identity created once. It survives restores and migrations (it lives in the
-- database), and is what a licence is bound to.
CREATE TABLE IF NOT EXISTS stopalava.installation (
  singleton        boolean PRIMARY KEY DEFAULT true CHECK (singleton),
  installation_id  uuid NOT NULL DEFAULT gen_random_uuid(),
  created_at       timestamptz NOT NULL DEFAULT now()
);
INSERT INTO stopalava.installation DEFAULT VALUES ON CONFLICT DO NOTHING;

CREATE TABLE IF NOT EXISTS stopalava.licences (
  id              text PRIMARY KEY,
  licence         text NOT NULL,
  payload         jsonb NOT NULL,
  activated_at    timestamptz NOT NULL DEFAULT now(),
  activated_by    text NOT NULL,
  deactivated_at  timestamptz,
  deactivated_by  text
);
-- At most one licence is active at a time.
CREATE UNIQUE INDEX IF NOT EXISTS licences_one_active ON stopalava.licences ((true)) WHERE deactivated_at IS NULL;

CREATE TABLE IF NOT EXISTS stopalava.licence_events (
  id          bigserial PRIMARY KEY,
  at          timestamptz NOT NULL DEFAULT now(),
  action      text NOT NULL,
  licence_id  text,
  actor       text NOT NULL,
  detail      jsonb NOT NULL DEFAULT '{}'
);
CREATE INDEX IF NOT EXISTS licence_events_at_idx ON stopalava.licence_events (at DESC);

REVOKE ALL ON stopalava.installation, stopalava.licences, stopalava.licence_events FROM PUBLIC, anon, authenticated, service_role;
