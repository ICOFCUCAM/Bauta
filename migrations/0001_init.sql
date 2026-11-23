-- 0001: core roles and the auth, storage, realtime and sentinel schemas.

-- ---------------------------------------------------------------------------
-- Roles. Requests run under one of these via SET LOCAL ROLE so Postgres
-- row-level security (RLS) is the single source of truth for authorization.
-- ---------------------------------------------------------------------------
-- A superuser connection creates and grants these itself. A non-superuser
-- owner (recommended for production) needs them created once by a superuser:
-- see scripts/bootstrap-roles.sql.
DO $$
DECLARE
  r text;
  hint text := 'Run scripts/bootstrap-roles.sql once as a superuser (see docs/deployment.md).';
BEGIN
  FOREACH r IN ARRAY ARRAY['anon', 'authenticated', 'service_role'] LOOP
    IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = r) THEN
      BEGIN
        EXECUTE format('CREATE ROLE %I NOLOGIN NOINHERIT%s', r, CASE WHEN r = 'service_role' THEN ' BYPASSRLS' ELSE '' END);
      EXCEPTION WHEN insufficient_privilege THEN
        RAISE EXCEPTION 'Role "%" does not exist and % cannot create it.', r, current_user USING HINT = hint;
      END;
    END IF;
    IF NOT pg_has_role(current_user, r, 'MEMBER') THEN
      BEGIN
        EXECUTE format('GRANT %I TO %I', r, current_user);
      EXCEPTION WHEN insufficient_privilege THEN
        RAISE EXCEPTION '% is not a member of role "%".', current_user, r USING HINT = hint;
      END;
    END IF;
  END LOOP;
END $$;

GRANT USAGE ON SCHEMA public TO anon, authenticated, service_role;
GRANT ALL ON ALL TABLES IN SCHEMA public TO service_role;
GRANT ALL ON ALL SEQUENCES IN SCHEMA public TO service_role;
ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT ALL ON TABLES TO service_role;
ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT ALL ON SEQUENCES TO service_role;

-- ---------------------------------------------------------------------------
-- auth
-- ---------------------------------------------------------------------------
CREATE SCHEMA IF NOT EXISTS auth;
GRANT USAGE ON SCHEMA auth TO anon, authenticated, service_role;

CREATE TABLE IF NOT EXISTS auth.users (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  email           text UNIQUE NOT NULL,
  password_hash   text NOT NULL,
  role            text NOT NULL DEFAULT 'authenticated',
  user_metadata   jsonb NOT NULL DEFAULT '{}'::jsonb,
  app_metadata    jsonb NOT NULL DEFAULT '{}'::jsonb,
  banned_until    timestamptz,
  last_sign_in_at timestamptz,
  created_at      timestamptz NOT NULL DEFAULT now(),
  updated_at      timestamptz NOT NULL DEFAULT now()
);

-- Refresh tokens are stored hashed. `family` groups a rotation chain so that
-- reuse of an already-rotated token revokes the whole chain (token theft).
CREATE TABLE IF NOT EXISTS auth.refresh_tokens (
  id          bigserial PRIMARY KEY,
  token_hash  text UNIQUE NOT NULL,
  user_id     uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  family      uuid NOT NULL,
  revoked     boolean NOT NULL DEFAULT false,
  rotated     boolean NOT NULL DEFAULT false,
  created_at  timestamptz NOT NULL DEFAULT now(),
  expires_at  timestamptz NOT NULL
);
CREATE INDEX IF NOT EXISTS refresh_tokens_family_idx ON auth.refresh_tokens(family);

CREATE OR REPLACE FUNCTION auth.jwt() RETURNS jsonb
LANGUAGE sql STABLE AS $$
  SELECT coalesce(nullif(current_setting('request.jwt.claims', true), ''), '{}')::jsonb
$$;

CREATE OR REPLACE FUNCTION auth.uid() RETURNS uuid
LANGUAGE sql STABLE AS $$
  SELECT nullif(auth.jwt() ->> 'sub', '')::uuid
$$;

CREATE OR REPLACE FUNCTION auth.role() RETURNS text
LANGUAGE sql STABLE AS $$
  SELECT coalesce(auth.jwt() ->> 'role', 'anon')
$$;

GRANT EXECUTE ON FUNCTION auth.jwt(), auth.uid(), auth.role() TO anon, authenticated, service_role;
-- auth tables are only reachable through the auth API (which uses the owner role).
REVOKE ALL ON ALL TABLES IN SCHEMA auth FROM anon, authenticated;

-- ---------------------------------------------------------------------------
-- storage
-- ---------------------------------------------------------------------------
CREATE SCHEMA IF NOT EXISTS storage;
GRANT USAGE ON SCHEMA storage TO anon, authenticated, service_role;

CREATE TABLE IF NOT EXISTS storage.buckets (
  id                 text PRIMARY KEY CHECK (id ~ '^[a-z0-9][a-z0-9_-]{1,62}$'),
  public             boolean NOT NULL DEFAULT false,
  file_size_limit    bigint,
  allowed_mime_types text[],
  owner              uuid,
  created_at         timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS storage.objects (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  bucket_id   text NOT NULL REFERENCES storage.buckets(id) ON DELETE CASCADE,
  name        text NOT NULL,
  owner       uuid DEFAULT auth.uid(),
  size        bigint NOT NULL,
  mime_type   text NOT NULL,
  sha256      text NOT NULL,
  created_at  timestamptz NOT NULL DEFAULT now(),
  updated_at  timestamptz NOT NULL DEFAULT now(),
  UNIQUE (bucket_id, name)
);

ALTER TABLE storage.buckets ENABLE ROW LEVEL SECURITY;
ALTER TABLE storage.objects ENABLE ROW LEVEL SECURITY;
GRANT SELECT ON storage.buckets TO anon, authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON storage.objects TO anon, authenticated;
GRANT ALL ON ALL TABLES IN SCHEMA storage TO service_role;

-- Default storage policies: public buckets are world-readable; authenticated
-- users fully own the objects they upload. Projects can add more policies.
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_policies WHERE schemaname='storage' AND policyname='buckets_visible') THEN
    CREATE POLICY buckets_visible ON storage.buckets FOR SELECT
      USING (public OR owner = auth.uid());
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_policies WHERE schemaname='storage' AND policyname='objects_public_read') THEN
    CREATE POLICY objects_public_read ON storage.objects FOR SELECT
      USING (EXISTS (SELECT 1 FROM storage.buckets b WHERE b.id = bucket_id AND b.public));
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_policies WHERE schemaname='storage' AND policyname='objects_owner_all') THEN
    CREATE POLICY objects_owner_all ON storage.objects FOR ALL TO authenticated
      USING (owner = auth.uid()) WITH CHECK (owner = auth.uid());
  END IF;
END $$;

-- ---------------------------------------------------------------------------
-- realtime: tables opt in with  SELECT realtime.enable('public.my_table');
-- Only primary keys travel through NOTIFY; the server re-reads each row under
-- the subscriber's own role, so realtime can never leak rows RLS would hide.
-- ---------------------------------------------------------------------------
CREATE SCHEMA IF NOT EXISTS realtime;

CREATE OR REPLACE FUNCTION realtime.notify_change() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  pk_cols text[];
  rec     jsonb;
  pk      jsonb := '{}'::jsonb;
  c       text;
BEGIN
  SELECT array_agg(a.attname ORDER BY a.attnum) INTO pk_cols
  FROM pg_index i JOIN pg_attribute a ON a.attrelid = i.indrelid AND a.attnum = ANY(i.indkey)
  WHERE i.indrelid = TG_RELID AND i.indisprimary;

  rec := CASE WHEN TG_OP = 'DELETE' THEN to_jsonb(OLD) ELSE to_jsonb(NEW) END;
  FOREACH c IN ARRAY coalesce(pk_cols, ARRAY[]::text[]) LOOP
    pk := pk || jsonb_build_object(c, rec -> c);
  END LOOP;

  PERFORM pg_notify('stopalava_realtime', jsonb_build_object(
    'schema', TG_TABLE_SCHEMA, 'table', TG_TABLE_NAME, 'type', TG_OP, 'pk', pk
  )::text);
  RETURN NULL;
END $$;

CREATE OR REPLACE FUNCTION realtime.enable(tbl regclass) RETURNS void
LANGUAGE plpgsql AS $$
BEGIN
  EXECUTE format('DROP TRIGGER IF EXISTS stopalava_realtime ON %s', tbl);
  EXECUTE format(
    'CREATE TRIGGER stopalava_realtime AFTER INSERT OR UPDATE OR DELETE ON %s
     FOR EACH ROW EXECUTE FUNCTION realtime.notify_change()', tbl);
END $$;

-- ---------------------------------------------------------------------------
-- sentinel: the security layer's persistent memory.
-- ---------------------------------------------------------------------------
CREATE SCHEMA IF NOT EXISTS sentinel;

CREATE TABLE IF NOT EXISTS sentinel.events (
  id          bigserial PRIMARY KEY,
  at          timestamptz NOT NULL DEFAULT now(),
  ip          text NOT NULL,
  kind        text NOT NULL,          -- waf | rate_limit | brute_force | token_reuse | blocked | ...
  rule_id     text,
  category    text,
  severity    int NOT NULL DEFAULT 1, -- 1 info .. 5 critical
  method      text,
  path        text,
  detail      jsonb NOT NULL DEFAULT '{}'::jsonb
);
CREATE INDEX IF NOT EXISTS events_at_idx ON sentinel.events(at);
CREATE INDEX IF NOT EXISTS events_ip_idx ON sentinel.events(ip);

CREATE TABLE IF NOT EXISTS sentinel.blocks (
  ip          text PRIMARY KEY,
  reason      text NOT NULL,
  created_at  timestamptz NOT NULL DEFAULT now(),
  expires_at  timestamptz NOT NULL
);

CREATE TABLE IF NOT EXISTS sentinel.rule_feed_state (
  id          int PRIMARY KEY DEFAULT 1 CHECK (id = 1),
  version     text,
  fetched_at  timestamptz,
  rules       jsonb
);

REVOKE ALL ON SCHEMA sentinel FROM PUBLIC;
REVOKE ALL ON SCHEMA realtime FROM PUBLIC;

CREATE TABLE IF NOT EXISTS sentinel.custom_rules (
  id          text PRIMARY KEY,
  rule        jsonb NOT NULL,
  created_at  timestamptz NOT NULL DEFAULT now()
);
