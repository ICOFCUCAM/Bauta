-- Why a one-time token was issued. SMS sign-up confirmations and SMS sign-in codes share the kind
-- 'sms'; only a sign-in code ('signin') proves the phone for an account someone else may have
-- pre-registered with a password, which is then discarded (account pre-hijacking).
ALTER TABLE auth.one_time_tokens ADD COLUMN IF NOT EXISTS purpose text CHECK (purpose IN ('signin'));
