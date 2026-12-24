-- 0073: the organisation (transformation plan, phase D1). This project can be the organisation that
-- other Bauta projects trust for their Studio sign-in: it is an OpenID Connect provider for its own
-- members. No password, session or key is shared; each project keeps its own members, roles and
-- audit log.

-- The organisation's projects: the OpenID clients allowed to sign members in.
CREATE TABLE IF NOT EXISTS bauta.org_projects (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name          text NOT NULL CHECK (length(name) BETWEEN 1 AND 100),
  url           text NOT NULL,
  client_id     text NOT NULL UNIQUE,
  secret_hash   text NOT NULL,
  redirect_uri  text NOT NULL,
  -- Which of this project's members may sign in there: these roles, or every active member (null).
  roles         text[],
  created_by    text NOT NULL,
  created_at    timestamptz NOT NULL DEFAULT now(),
  last_used_at  timestamptz,
  revoked_at    timestamptz
);

-- The key that signs ID tokens (the private half sealed with the project secret).
CREATE TABLE IF NOT EXISTS bauta.org_keys (
  kid          text PRIMARY KEY,
  private_enc  text NOT NULL,
  public_jwk   jsonb NOT NULL,
  created_at   timestamptz NOT NULL DEFAULT now()
);

-- A sign-in in progress: asked for by a project, approved by the member in this project's Studio.
CREATE TABLE IF NOT EXISTS bauta.org_requests (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  project_id      uuid NOT NULL REFERENCES bauta.org_projects (id) ON DELETE CASCADE,
  state           text NOT NULL,
  nonce           text,
  code_challenge  text NOT NULL,
  member_id       uuid REFERENCES bauta.admin_members (id) ON DELETE CASCADE,
  code_hash       text UNIQUE,
  status          text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'approved', 'used', 'denied')),
  expires_at      timestamptz NOT NULL,
  created_at      timestamptz NOT NULL DEFAULT now()
);

REVOKE ALL ON bauta.org_projects, bauta.org_keys, bauta.org_requests FROM PUBLIC, anon, authenticated, service_role;
