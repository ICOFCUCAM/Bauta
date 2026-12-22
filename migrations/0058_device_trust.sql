-- 0058: device trust and sign-in risk. A device is one browser or app a user signs in from, keyed by
-- an HMAC of the device id the client sends (X-Device-Id), or of the user agent when it sends none:
-- the identifier itself is never stored. networks holds the IP networks (/24 for IPv4, /48 for IPv6)
-- the device was seen on, most recent last. Sessions record their device; step_up marks a session
-- that must pass MFA (aal2) before its tokens are accepted outside the MFA endpoints.

CREATE TABLE IF NOT EXISTS auth.devices (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id       uuid NOT NULL REFERENCES auth.users (id) ON DELETE CASCADE,
  fingerprint   text NOT NULL,
  identified    boolean NOT NULL DEFAULT false,
  first_seen_at timestamptz NOT NULL DEFAULT now(),
  last_seen_at  timestamptz NOT NULL DEFAULT now(),
  ip            text,
  user_agent    text,
  networks      text[] NOT NULL DEFAULT '{}',
  UNIQUE (user_id, fingerprint)
);
REVOKE ALL ON auth.devices FROM PUBLIC, anon, authenticated, service_role;

ALTER TABLE auth.refresh_tokens
  ADD COLUMN IF NOT EXISTS device_id uuid REFERENCES auth.devices (id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS step_up boolean NOT NULL DEFAULT false;
CREATE INDEX IF NOT EXISTS refresh_tokens_device_idx ON auth.refresh_tokens (device_id) WHERE device_id IS NOT NULL;

ALTER TABLE auth.email_templates DROP CONSTRAINT IF EXISTS email_templates_kind_check;
ALTER TABLE auth.email_templates ADD CONSTRAINT email_templates_kind_check CHECK (kind IN (
  'signup', 'recovery', 'magiclink', 'invite', 'email_change', 'reauthentication',
  'password_changed_notification', 'email_changed_notification', 'phone_changed_notification',
  'identity_linked_notification', 'identity_unlinked_notification',
  'mfa_factor_enrolled_notification', 'mfa_factor_unenrolled_notification', 'new_sign_in_notification'));
