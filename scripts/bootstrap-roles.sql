-- One-time setup, run as a PostgreSQL superuser, so that Stopalava can run as
-- a dedicated non-superuser owner role (recommended for production).
--
--   psql "$SUPERUSER_URL" -v owner=stopalava -v password="'<strong password>'" -v db=app \
--        -f scripts/bootstrap-roles.sql
--
-- service_role needs BYPASSRLS, which only a superuser can grant.

CREATE ROLE :"owner" LOGIN PASSWORD :password;

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN
    CREATE ROLE anon NOLOGIN NOINHERIT;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN
    CREATE ROLE authenticated NOLOGIN NOINHERIT;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN
    CREATE ROLE service_role NOLOGIN NOINHERIT BYPASSRLS;
  END IF;
END $$;

-- The owner switches into these roles per request (SET LOCAL ROLE).
GRANT anon, authenticated, service_role TO :"owner";

GRANT CREATE ON DATABASE :"db" TO :"owner";
\connect :db
ALTER SCHEMA public OWNER TO :"owner";
