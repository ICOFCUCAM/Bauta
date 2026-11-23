-- 0009: phone sign-in (SMS codes) and passkeys (WebAuthn).

-- Phone numbers in E.164 form (+14155550123).
ALTER TABLE auth.users
  ADD COLUMN phone text UNIQUE CHECK (phone ~ '^\+[1-9][0-9]{6,14}$'),
  ADD COLUMN phone_confirmed_at timestamptz;

-- SMS codes reuse the one-time token store; a token targets an email or a phone.
ALTER TABLE auth.one_time_tokens ALTER COLUMN email DROP NOT NULL;
ALTER TABLE auth.one_time_tokens ADD COLUMN phone text;
ALTER TABLE auth.one_time_tokens ADD CONSTRAINT one_time_tokens_target_check CHECK (email IS NOT NULL OR phone IS NOT NULL);
ALTER TABLE auth.one_time_tokens DROP CONSTRAINT one_time_tokens_kind_check;
ALTER TABLE auth.one_time_tokens ADD CONSTRAINT one_time_tokens_kind_check
  CHECK (kind IN ('signup', 'recovery', 'magiclink', 'invite', 'email_change', 'sms', 'phone_change'));
CREATE INDEX one_time_tokens_phone_idx ON auth.one_time_tokens (phone, created_at DESC) WHERE phone IS NOT NULL;

-- Every SMS sent, for rate limits and SMS-pumping (toll fraud) detection. Numbers are stored hashed.
CREATE TABLE auth.sms_log (
  id          bigserial PRIMARY KEY,
  at          timestamptz NOT NULL DEFAULT now(),
  phone_hash  text NOT NULL,
  -- The number without its last 3 digits, hashed: spots requests to a range of consecutive numbers.
  block_hash  text NOT NULL,
  -- Country calling code (e.g. "44"), for per-country anomaly detection.
  country     text NOT NULL,
  ip          text,
  kind        text NOT NULL
);
CREATE INDEX sms_log_at_idx ON auth.sms_log (at);
CREATE INDEX sms_log_ip_idx ON auth.sms_log (ip, at);

-- Passkeys (WebAuthn credentials). Only public keys are stored.
CREATE TABLE auth.passkeys (
  id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id        uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  credential_id  text NOT NULL UNIQUE,
  public_key     bytea NOT NULL,
  counter        bigint NOT NULL DEFAULT 0,
  transports     text[] NOT NULL DEFAULT '{}',
  aaguid         text,
  device_type    text NOT NULL CHECK (device_type IN ('singleDevice', 'multiDevice')),
  backed_up      boolean NOT NULL DEFAULT false,
  friendly_name  text CHECK (length(friendly_name) <= 100),
  created_at     timestamptz NOT NULL DEFAULT now(),
  last_used_at   timestamptz
);
CREATE INDEX passkeys_user_idx ON auth.passkeys (user_id);

-- WebAuthn challenges: single-use and short-lived.
CREATE TABLE auth.webauthn_challenges (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  kind        text NOT NULL CHECK (kind IN ('registration', 'authentication')),
  -- Set for registration (the signed-in user adding a passkey).
  user_id     uuid REFERENCES auth.users(id) ON DELETE CASCADE,
  challenge   text NOT NULL,
  ip          text,
  created_at  timestamptz NOT NULL DEFAULT now(),
  expires_at  timestamptz NOT NULL,
  used_at     timestamptz
);
CREATE INDEX webauthn_challenges_expires_idx ON auth.webauthn_challenges (expires_at);
