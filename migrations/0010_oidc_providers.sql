-- 0010: OpenID Connect providers (Apple, Microsoft, GitLab, Slack, LinkedIn, custom OIDC) and native ID-token sign-in.

-- The nonce sent to an OpenID provider; its signed ID token must echo it (stops ID-token injection and replay).
ALTER TABLE auth.flow_state ADD COLUMN nonce text;

-- ID tokens already exchanged through grant_type=id_token, kept until they expire, so each can be used once.
CREATE TABLE auth.used_id_tokens (
  token_hash  text PRIMARY KEY,
  provider    text NOT NULL,
  expires_at  timestamptz NOT NULL
);
CREATE INDEX used_id_tokens_expires_idx ON auth.used_id_tokens (expires_at);
