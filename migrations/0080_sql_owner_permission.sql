-- M1.13 (D-4): sql:write no longer means "run SQL as the database owner"; sql:owner does. Every
-- stored scope list that had sql:write keeps what it could do by also getting sql:owner. Tokens and
-- MCP grants owned by a member stay capped by that member's role, so a developer's token gains
-- nothing (developers don't have sql:owner).
UPDATE bauta.access_tokens SET scopes = scopes || '{sql:owner}'::text[]
 WHERE 'sql:write' = ANY (scopes) AND NOT 'sql:owner' = ANY (scopes);
UPDATE bauta.mcp_oauth_grants SET scopes = scopes || '{sql:owner}'::text[]
 WHERE 'sql:write' = ANY (scopes) AND NOT 'sql:owner' = ANY (scopes);
UPDATE bauta.mcp_oauth_codes SET scopes = scopes || '{sql:owner}'::text[]
 WHERE 'sql:write' = ANY (scopes) AND NOT 'sql:owner' = ANY (scopes);
UPDATE bauta.mcp_oauth_clients SET allowed_scopes = allowed_scopes || '{sql:owner}'::text[]
 WHERE allowed_scopes IS NOT NULL AND 'sql:write' = ANY (allowed_scopes) AND NOT 'sql:owner' = ANY (allowed_scopes);

-- Privileged-access defaults (D-4): seeded once in production, when two members can approve. A
-- row here means it happened (or the policy was set by hand first), so removing a default stays.
CREATE TABLE IF NOT EXISTS bauta.privileged_defaults (
  id          boolean PRIMARY KEY DEFAULT true CHECK (id),
  seeded_at   timestamptz NOT NULL DEFAULT now(),
  operations  text[] NOT NULL
);
REVOKE ALL ON bauta.privileged_defaults FROM PUBLIC, anon, authenticated, service_role;
