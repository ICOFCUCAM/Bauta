-- Vault and queues (design 10).
--
-- Vault: secrets stored encrypted in the database (pgcrypto), readable through vault.decrypted_secrets
-- only on Stopalava's own connections, which carry the key in the session setting
-- stopalava.vault_key (from VAULT_KEY). Backups and direct connections see ciphertext only.
-- Needs the pgcrypto extension (PostgreSQL contrib); without it, the vault is not created.
DO $vault$
DECLARE
  crypto text;
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_available_extensions WHERE name = 'pgcrypto') THEN
    RAISE NOTICE 'pgcrypto is not available: the vault is not created';
    RETURN;
  END IF;
  CREATE SCHEMA IF NOT EXISTS vault;
  CREATE EXTENSION IF NOT EXISTS pgcrypto SCHEMA vault;
  SELECT n.nspname INTO crypto FROM pg_extension e JOIN pg_namespace n ON n.oid = e.extnamespace WHERE e.extname = 'pgcrypto';

  CREATE TABLE IF NOT EXISTS vault.secrets (
    id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    name        text UNIQUE CHECK (name IS NULL OR length(name) BETWEEN 1 AND 200),
    description text,
    secret      bytea NOT NULL,
    created_at  timestamptz NOT NULL DEFAULT now(),
    updated_at  timestamptz NOT NULL DEFAULT now()
  );

  CREATE OR REPLACE FUNCTION vault._key() RETURNS text LANGUAGE plpgsql STABLE SET search_path = '' AS $f$
  DECLARE k text := current_setting('stopalava.vault_key', true);
  BEGIN
    IF k IS NULL OR k = '' THEN
      RAISE EXCEPTION 'The vault can only be read through Stopalava (its connections carry the key)';
    END IF;
    RETURN k;
  END $f$;

  EXECUTE format($f$
    CREATE OR REPLACE FUNCTION vault.create_secret(new_secret text, new_name text DEFAULT NULL, new_description text DEFAULT NULL)
    RETURNS uuid LANGUAGE sql SECURITY DEFINER SET search_path = '' AS $b$
      INSERT INTO vault.secrets (name, description, secret)
      VALUES (new_name, new_description, %1$I.pgp_sym_encrypt(new_secret, vault._key()))
      RETURNING id
    $b$;
    CREATE OR REPLACE FUNCTION vault.update_secret(secret_id uuid, new_secret text DEFAULT NULL, new_name text DEFAULT NULL, new_description text DEFAULT NULL)
    RETURNS void LANGUAGE sql SECURITY DEFINER SET search_path = '' AS $b$
      UPDATE vault.secrets SET
        secret = CASE WHEN new_secret IS NULL THEN secret ELSE %1$I.pgp_sym_encrypt(new_secret, vault._key()) END,
        name = coalesce(new_name, name),
        description = coalesce(new_description, description),
        updated_at = now()
      WHERE id = secret_id
    $b$;
    CREATE OR REPLACE VIEW vault.decrypted_secrets AS
      SELECT id, name, description, %1$I.pgp_sym_decrypt(secret, vault._key()) AS decrypted_secret, created_at, updated_at
        FROM vault.secrets;
  $f$, crypto);

  REVOKE ALL ON SCHEMA vault FROM PUBLIC;
  REVOKE ALL ON ALL TABLES IN SCHEMA vault FROM PUBLIC;
  REVOKE ALL ON ALL FUNCTIONS IN SCHEMA vault FROM PUBLIC;
  GRANT USAGE ON SCHEMA vault TO service_role;
  GRANT SELECT ON vault.decrypted_secrets TO service_role;
  GRANT EXECUTE ON FUNCTION vault.create_secret(text, text, text), vault.update_secret(uuid, text, text, text), vault._key() TO service_role;
END
$vault$;

-- Queues: durable message queues in PostgreSQL with pgmq's SQL API (send, read with a visibility
-- timeout, pop, delete, archive, metrics), so code written for Supabase Queues works. Skipped
-- when the real pgmq extension is installed.
DO $queues$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_extension WHERE extname = 'pgmq') THEN
    RAISE NOTICE 'the pgmq extension is installed: Stopalava''s queues are not created';
    RETURN;
  END IF;
  CREATE SCHEMA IF NOT EXISTS pgmq;
  CREATE TABLE IF NOT EXISTS pgmq.queues (
    queue_name text PRIMARY KEY CHECK (queue_name ~ '^[a-z_][a-z0-9_]{0,47}$'),
    created_at timestamptz NOT NULL DEFAULT now()
  );
  CREATE TABLE IF NOT EXISTS pgmq.messages (
    queue_name  text NOT NULL REFERENCES pgmq.queues (queue_name) ON DELETE CASCADE,
    msg_id      bigint GENERATED ALWAYS AS IDENTITY,
    read_ct     int NOT NULL DEFAULT 0,
    enqueued_at timestamptz NOT NULL DEFAULT now(),
    vt          timestamptz NOT NULL DEFAULT now(),
    message     jsonb,
    PRIMARY KEY (queue_name, msg_id)
  );
  CREATE INDEX IF NOT EXISTS messages_ready_idx ON pgmq.messages (queue_name, vt, msg_id);
  CREATE TABLE IF NOT EXISTS pgmq.archive (
    queue_name  text NOT NULL REFERENCES pgmq.queues (queue_name) ON DELETE CASCADE,
    msg_id      bigint NOT NULL,
    read_ct     int NOT NULL,
    enqueued_at timestamptz NOT NULL,
    archived_at timestamptz NOT NULL DEFAULT now(),
    vt          timestamptz NOT NULL,
    message     jsonb,
    PRIMARY KEY (queue_name, msg_id)
  );
  IF NOT EXISTS (SELECT 1 FROM pg_type t JOIN pg_namespace n ON n.oid = t.typnamespace WHERE n.nspname = 'pgmq' AND t.typname = 'message_record') THEN
    CREATE TYPE pgmq.message_record AS (msg_id bigint, read_ct int, enqueued_at timestamptz, vt timestamptz, message jsonb);
  END IF;

  CREATE OR REPLACE FUNCTION pgmq._queue(q text) RETURNS text LANGUAGE plpgsql STABLE SET search_path = '' AS $f$
  BEGIN
    IF NOT EXISTS (SELECT 1 FROM pgmq.queues WHERE queue_name = q) THEN
      RAISE EXCEPTION 'queue "%" does not exist', q USING ERRCODE = 'undefined_table';
    END IF;
    RETURN q;
  END $f$;

  CREATE OR REPLACE FUNCTION pgmq.create(queue_name text) RETURNS void LANGUAGE sql SET search_path = '' AS $f$
    INSERT INTO pgmq.queues (queue_name) VALUES (queue_name) ON CONFLICT DO NOTHING
  $f$;

  CREATE OR REPLACE FUNCTION pgmq.send(queue_name text, msg jsonb, delay integer DEFAULT 0) RETURNS SETOF bigint LANGUAGE sql SET search_path = '' AS $f$
    INSERT INTO pgmq.messages (queue_name, message, vt)
    VALUES (pgmq._queue(queue_name), msg, now() + make_interval(secs => greatest(delay, 0)))
    RETURNING msg_id
  $f$;

  CREATE OR REPLACE FUNCTION pgmq.send_batch(queue_name text, msgs jsonb[], delay integer DEFAULT 0) RETURNS SETOF bigint LANGUAGE sql SET search_path = '' AS $f$
    INSERT INTO pgmq.messages (queue_name, message, vt)
    SELECT pgmq._queue(queue_name), m, now() + make_interval(secs => greatest(delay, 0)) FROM unnest(msgs) AS m
    RETURNING msg_id
  $f$;

  -- Up to qty visible messages, hidden for vt seconds; concurrent readers never get the same one.
  CREATE OR REPLACE FUNCTION pgmq.read(queue_name text, vt integer, qty integer) RETURNS SETOF pgmq.message_record LANGUAGE sql SET search_path = '' AS $f$
    WITH ready AS (
      SELECT m.queue_name, m.msg_id FROM pgmq.messages m
       WHERE m.queue_name = pgmq._queue(read.queue_name) AND m.vt <= now()
       ORDER BY m.msg_id LIMIT greatest(qty, 0)
       FOR UPDATE SKIP LOCKED
    )
    UPDATE pgmq.messages m SET vt = now() + make_interval(secs => greatest(read.vt, 0)), read_ct = m.read_ct + 1
      FROM ready WHERE m.queue_name = ready.queue_name AND m.msg_id = ready.msg_id
    RETURNING m.msg_id, m.read_ct, m.enqueued_at, m.vt, m.message
  $f$;

  CREATE OR REPLACE FUNCTION pgmq.pop(queue_name text) RETURNS SETOF pgmq.message_record LANGUAGE sql SET search_path = '' AS $f$
    WITH ready AS (
      SELECT m.queue_name, m.msg_id FROM pgmq.messages m
       WHERE m.queue_name = pgmq._queue(pop.queue_name) AND m.vt <= now()
       ORDER BY m.msg_id LIMIT 1 FOR UPDATE SKIP LOCKED
    )
    DELETE FROM pgmq.messages m USING ready WHERE m.queue_name = ready.queue_name AND m.msg_id = ready.msg_id
    RETURNING m.msg_id, m.read_ct, m.enqueued_at, m.vt, m.message
  $f$;

  CREATE OR REPLACE FUNCTION pgmq.delete(queue_name text, msg_id bigint) RETURNS boolean LANGUAGE sql SET search_path = '' AS $f$
    WITH d AS (DELETE FROM pgmq.messages m WHERE m.queue_name = pgmq._queue(delete.queue_name) AND m.msg_id = delete.msg_id RETURNING 1)
    SELECT EXISTS (SELECT 1 FROM d)
  $f$;

  CREATE OR REPLACE FUNCTION pgmq.archive(queue_name text, msg_id bigint) RETURNS boolean LANGUAGE sql SET search_path = '' AS $f$
    WITH d AS (
      DELETE FROM pgmq.messages m WHERE m.queue_name = pgmq._queue(archive.queue_name) AND m.msg_id = archive.msg_id
      RETURNING m.queue_name, m.msg_id, m.read_ct, m.enqueued_at, m.vt, m.message
    ), a AS (
      INSERT INTO pgmq.archive (queue_name, msg_id, read_ct, enqueued_at, vt, message) SELECT * FROM d RETURNING 1
    )
    SELECT EXISTS (SELECT 1 FROM a)
  $f$;

  CREATE OR REPLACE FUNCTION pgmq.purge_queue(queue_name text) RETURNS bigint LANGUAGE sql SET search_path = '' AS $f$
    WITH d AS (DELETE FROM pgmq.messages m WHERE m.queue_name = pgmq._queue(purge_queue.queue_name) RETURNING 1)
    SELECT count(*) FROM d
  $f$;

  CREATE OR REPLACE FUNCTION pgmq.drop_queue(queue_name text) RETURNS boolean LANGUAGE sql SET search_path = '' AS $f$
    WITH d AS (DELETE FROM pgmq.queues q WHERE q.queue_name = drop_queue.queue_name RETURNING 1)
    SELECT EXISTS (SELECT 1 FROM d)
  $f$;

  CREATE OR REPLACE FUNCTION pgmq.list_queues()
  RETURNS TABLE (queue_name text, created_at timestamptz, is_partitioned boolean, is_unlogged boolean)
  LANGUAGE sql STABLE SET search_path = '' AS $f$
    SELECT q.queue_name, q.created_at, false, false FROM pgmq.queues q ORDER BY 1
  $f$;

  CREATE OR REPLACE FUNCTION pgmq.metrics(queue_name text)
  RETURNS TABLE (queue_name text, queue_length bigint, newest_msg_age_sec int, oldest_msg_age_sec int, total_messages bigint, scrape_time timestamptz)
  LANGUAGE sql STABLE SET search_path = '' AS $f$
    SELECT q.queue_name,
           (SELECT count(*) FROM pgmq.messages m WHERE m.queue_name = q.queue_name),
           (SELECT extract(epoch FROM now() - max(m.enqueued_at))::int FROM pgmq.messages m WHERE m.queue_name = q.queue_name),
           (SELECT extract(epoch FROM now() - min(m.enqueued_at))::int FROM pgmq.messages m WHERE m.queue_name = q.queue_name),
           (SELECT count(*) FROM pgmq.messages m WHERE m.queue_name = q.queue_name)
             + (SELECT count(*) FROM pgmq.archive a WHERE a.queue_name = q.queue_name),
           now()
      FROM pgmq.queues q WHERE q.queue_name = metrics.queue_name
  $f$;

  CREATE OR REPLACE FUNCTION pgmq.metrics_all()
  RETURNS TABLE (queue_name text, queue_length bigint, newest_msg_age_sec int, oldest_msg_age_sec int, total_messages bigint, scrape_time timestamptz)
  LANGUAGE sql STABLE SET search_path = '' AS $f$
    SELECT m.* FROM pgmq.queues q, LATERAL pgmq.metrics(q.queue_name) m ORDER BY 1
  $f$;

  -- Supabase's client-facing wrappers (expose with API_SCHEMAS=public,pgmq_public; grant EXECUTE
  -- to the roles that may use queues: by default only the service role can).
  CREATE SCHEMA IF NOT EXISTS pgmq_public;
  CREATE OR REPLACE FUNCTION pgmq_public.send(queue_name text, message jsonb, sleep_seconds integer DEFAULT 0) RETURNS SETOF bigint
    LANGUAGE sql SECURITY DEFINER SET search_path = '' AS $f$ SELECT pgmq.send(queue_name, message, sleep_seconds) $f$;
  CREATE OR REPLACE FUNCTION pgmq_public.send_batch(queue_name text, messages jsonb[], sleep_seconds integer DEFAULT 0) RETURNS SETOF bigint
    LANGUAGE sql SECURITY DEFINER SET search_path = '' AS $f$ SELECT pgmq.send_batch(queue_name, messages, sleep_seconds) $f$;
  CREATE OR REPLACE FUNCTION pgmq_public.read(queue_name text, sleep_seconds integer, n integer) RETURNS SETOF pgmq.message_record
    LANGUAGE sql SECURITY DEFINER SET search_path = '' AS $f$ SELECT * FROM pgmq.read(queue_name, sleep_seconds, n) $f$;
  CREATE OR REPLACE FUNCTION pgmq_public.pop(queue_name text) RETURNS SETOF pgmq.message_record
    LANGUAGE sql SECURITY DEFINER SET search_path = '' AS $f$ SELECT * FROM pgmq.pop(queue_name) $f$;
  CREATE OR REPLACE FUNCTION pgmq_public.archive(queue_name text, message_id bigint) RETURNS boolean
    LANGUAGE sql SECURITY DEFINER SET search_path = '' AS $f$ SELECT pgmq.archive(queue_name, message_id) $f$;
  CREATE OR REPLACE FUNCTION pgmq_public.delete(queue_name text, message_id bigint) RETURNS boolean
    LANGUAGE sql SECURITY DEFINER SET search_path = '' AS $f$ SELECT pgmq.delete(queue_name, message_id) $f$;

  REVOKE ALL ON SCHEMA pgmq, pgmq_public FROM PUBLIC;
  REVOKE ALL ON ALL FUNCTIONS IN SCHEMA pgmq, pgmq_public FROM PUBLIC;
  GRANT USAGE ON SCHEMA pgmq, pgmq_public TO service_role;
  GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA pgmq, pgmq_public TO service_role;
  GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA pgmq TO service_role;
END
$queues$;
