-- 0072: custom roles (transformation plan, phase D2): roles built from Bauta's permission list and
-- assigned to members like the built-in ones.

CREATE TABLE IF NOT EXISTS bauta.custom_roles (
  name         text PRIMARY KEY CHECK (name ~ '^[a-z][a-z0-9_]{2,30}$'
                 AND name NOT IN ('owner', 'admin', 'developer', 'security', 'read_only', 'billing')),
  description  text CHECK (length(description) <= 300),
  permissions  text[] NOT NULL,
  created_by   text NOT NULL,
  created_at   timestamptz NOT NULL DEFAULT now(),
  updated_at   timestamptz NOT NULL DEFAULT now()
);

-- A member's role is a built-in one or a custom role that exists; a custom role in use can't be dropped.
ALTER TABLE bauta.admin_members DROP CONSTRAINT IF EXISTS admin_members_role_check;
CREATE OR REPLACE FUNCTION bauta.check_member_role() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.role IN ('owner', 'admin', 'developer', 'security', 'read_only', 'billing')
     OR EXISTS (SELECT 1 FROM bauta.custom_roles WHERE name = NEW.role) THEN
    RETURN NEW;
  END IF;
  RAISE EXCEPTION 'unknown role %', NEW.role USING ERRCODE = '23514';
END $$;
DROP TRIGGER IF EXISTS admin_members_role_exists ON bauta.admin_members;
CREATE TRIGGER admin_members_role_exists BEFORE INSERT OR UPDATE OF role ON bauta.admin_members
  FOR EACH ROW EXECUTE FUNCTION bauta.check_member_role();

CREATE OR REPLACE FUNCTION bauta.custom_role_in_use() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF EXISTS (SELECT 1 FROM bauta.admin_members WHERE role = OLD.name) THEN
    RAISE EXCEPTION 'role % is assigned to members', OLD.name USING ERRCODE = '23503';
  END IF;
  RETURN OLD;
END $$;
DROP TRIGGER IF EXISTS custom_roles_in_use ON bauta.custom_roles;
CREATE TRIGGER custom_roles_in_use BEFORE DELETE ON bauta.custom_roles
  FOR EACH ROW EXECUTE FUNCTION bauta.custom_role_in_use();

REVOKE ALL ON bauta.custom_roles FROM PUBLIC, anon, authenticated, service_role;
