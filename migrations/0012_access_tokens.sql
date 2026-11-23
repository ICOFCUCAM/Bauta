-- 0012: scoped, expiring access tokens for administration (design 02).

CREATE TABLE stopalava.access_tokens (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name          text NOT NULL,
  -- First 12 characters (stp_pat_ + 4), for recognising a token; the token itself is never stored.
  prefix        text NOT NULL,
  token_hash    text NOT NULL UNIQUE,
  scopes        text[] NOT NULL CHECK (cardinality(scopes) > 0),
  created_by    text NOT NULL,
  created_at    timestamptz NOT NULL DEFAULT now(),
  expires_at    timestamptz NOT NULL,
  last_used_at  timestamptz,
  last_used_ip  inet,
  revoked_at    timestamptz,
  revoked_by    text,
  CHECK (expires_at > created_at)
);
CREATE INDEX access_tokens_created_idx ON stopalava.access_tokens (created_at DESC);
