-- SCIM 2.0 provisioning (M6.15, D-9): an identity provider creates, changes and removes the
-- project's users (target 'users': auth.users) or its Studio members (target 'members':
-- bauta.admin_members), and their groups. Additive.

CREATE TABLE IF NOT EXISTS bauta.scim_tokens (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name          text NOT NULL CHECK (length(name) BETWEEN 1 AND 100),
  target        text NOT NULL CHECK (target IN ('users', 'members')),
  token_hash    text NOT NULL UNIQUE,
  created_by    text NOT NULL,
  created_at    timestamptz NOT NULL DEFAULT now(),
  last_used_at  timestamptz,
  revoked_at    timestamptz
);

-- The identity provider's own id for a user or member (SCIM externalId).
CREATE TABLE IF NOT EXISTS bauta.scim_identities (
  target       text NOT NULL CHECK (target IN ('users', 'members')),
  local_id     uuid NOT NULL,
  external_id  text NOT NULL CHECK (length(external_id) BETWEEN 1 AND 500),
  PRIMARY KEY (target, local_id)
);

CREATE TABLE IF NOT EXISTS bauta.scim_groups (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  target        text NOT NULL CHECK (target IN ('users', 'members')),
  display_name  text NOT NULL CHECK (length(display_name) BETWEEN 1 AND 200),
  external_id   text CHECK (length(external_id) <= 500),
  created_at    timestamptz NOT NULL DEFAULT now(),
  updated_at    timestamptz NOT NULL DEFAULT now(),
  UNIQUE (target, display_name)
);

CREATE TABLE IF NOT EXISTS bauta.scim_group_members (
  group_id  uuid NOT NULL REFERENCES bauta.scim_groups (id) ON DELETE CASCADE,
  local_id  uuid NOT NULL,
  PRIMARY KEY (group_id, local_id)
);
CREATE INDEX IF NOT EXISTS scim_group_members_local ON bauta.scim_group_members (local_id);

-- Group → role for Studio members, set by an owner in Studio, never by the identity provider.
-- '*' is the role of a member in no mapped group. The lowest precedence wins.
CREATE TABLE IF NOT EXISTS bauta.scim_role_mappings (
  group_name  text PRIMARY KEY CHECK (length(group_name) BETWEEN 1 AND 200),
  role        text NOT NULL CHECK (role <> 'owner'),
  precedence  int NOT NULL DEFAULT 100,
  updated_at  timestamptz NOT NULL DEFAULT now()
);

-- A member provisioned and then deactivated before ever signing in has no password or SSO
-- subject: let 'disabled' stand without one (it grants nothing).
ALTER TABLE bauta.admin_members DROP CONSTRAINT IF EXISTS admin_members_check;
ALTER TABLE bauta.admin_members
  ADD CONSTRAINT admin_members_check
  CHECK (status IN ('invited', 'disabled') OR password_hash IS NOT NULL OR sso_subject IS NOT NULL);
