-- 0042: the Auth audit trail (Authentication → Audit logs). Same shape as Supabase Auth's
-- auth.audit_log_entries, so existing queries and tools work: payload holds actor_id,
-- actor_username, action, log_type and traits. Written in the same transaction as the change.
CREATE TABLE IF NOT EXISTS auth.audit_log_entries (
  instance_id uuid,
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  payload     json,
  created_at  timestamptz DEFAULT now(),
  ip_address  varchar(64) NOT NULL DEFAULT ''
);
CREATE INDEX IF NOT EXISTS audit_logs_instance_id_idx ON auth.audit_log_entries (instance_id);
CREATE INDEX IF NOT EXISTS audit_log_entries_created_idx ON auth.audit_log_entries (created_at DESC);
CREATE INDEX IF NOT EXISTS audit_log_entries_actor_idx ON auth.audit_log_entries (((payload->>'actor_id')), created_at DESC);
COMMENT ON TABLE auth.audit_log_entries IS 'Auth: audit trail of sign-ins, sign-outs, token refreshes and account changes.';
REVOKE ALL ON auth.audit_log_entries FROM PUBLIC, anon, authenticated;
GRANT SELECT ON auth.audit_log_entries TO service_role;
