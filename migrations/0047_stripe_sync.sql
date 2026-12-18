-- 0047 (batch 9 theme 8): the Stripe Sync Engine. Stripe objects are copied into a schema of the
-- project's own (`stripe` unless chosen otherwise), backfilled from the Stripe API and kept current
-- from Stripe's signed webhooks. This row says where they go and holds the keys, sealed by the
-- server; the schema itself is created when the integration is installed.
CREATE TABLE IF NOT EXISTS bauta.stripe_sync (
  id                 int PRIMARY KEY DEFAULT 1 CHECK (id = 1),
  schema_name        text NOT NULL CHECK (schema_name ~ '^[a-z_][a-z0-9_]{0,62}$'),
  secret_key_enc     text NOT NULL,
  key_hint           text NOT NULL,
  webhook_secret_enc text,
  account_id         text,
  livemode           boolean NOT NULL DEFAULT false,
  -- What a backfill runs: state, when, how far, how many rows per table, and the last error.
  backfill           jsonb NOT NULL DEFAULT '{}',
  events_received    bigint NOT NULL DEFAULT 0,
  last_event_at      timestamptz,
  installed_at       timestamptz NOT NULL DEFAULT now(),
  installed_by       text,
  updated_at         timestamptz NOT NULL DEFAULT now()
);
REVOKE ALL ON bauta.stripe_sync FROM PUBLIC, anon, authenticated, service_role;
