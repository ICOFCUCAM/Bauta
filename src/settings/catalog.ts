import { BUILTIN_PROVIDERS } from '../config.js';

/**
 * Settings that can be changed at runtime from Studio (or the admin API), on top of the
 * environment. Each one is an environment variable: a stored value replaces the variable,
 * removing it falls back to the variable again.
 */
export type SettingType = 'bool' | 'int' | 'number' | 'string' | 'url' | 'enum' | 'list' | 'secret' | 'json' | 'text';

export interface SettingDef {
  key: string;
  section: string;
  label: string;
  help?: string;
  type: SettingType;
  options?: readonly string[];
  min?: number;
  max?: number;
  /** Seconds, bytes...: shown next to the field. */
  unit?: string;
  placeholder?: string;
  /** Longest text accepted (default 20 000 characters). */
  maxLength?: number;
  /** The change is stored at once but takes effect when the servers restart. */
  restart?: boolean;
}

export interface SettingSection {
  id: string;
  title: string;
  description: string;
}

export const SECTIONS: SettingSection[] = [
  { id: 'auth.signups', title: 'User sign-ups', description: 'Who can create an account and what they must confirm.' },
  {
    id: 'auth.urls',
    title: 'URL configuration',
    description: 'Where email links and OAuth sign-ins send people back to.',
  },
  {
    id: 'auth.email',
    title: 'Emails',
    description: 'The SMTP server that sends auth emails, the sender and the one-time code rules.',
  },
  { id: 'auth.sms', title: 'Phone (SMS)', description: 'The SMS provider for phone sign-in and its limits.' },
  {
    id: 'auth.sessions',
    title: 'Sessions',
    description: 'How long access tokens and sessions last, and whether a user may hold more than one session.',
  },
  {
    id: 'auth.protection',
    title: 'Attack protection',
    description: 'Password rules, leaked-password checks and CAPTCHA on sign-up and sign-in.',
  },
  {
    id: 'auth.ratelimits',
    title: 'Rate limits',
    description:
      'Requests per client IP address. 0 turns a limit off. Emails and text messages have their own limits under Emails and SMS.',
  },
  { id: 'auth.mfa', title: 'Multi-factor authentication', description: 'Authenticator apps (TOTP) and SMS codes.' },
  {
    id: 'auth.notices',
    title: 'Security notices',
    description: 'Emails telling users when their account changes, and checks before sensitive changes.',
  },
  {
    id: 'auth.devices',
    title: 'Devices and sign-in risk',
    description:
      'The devices each user signs in from, and what happens when a sign-in comes from a new device or network, or after failed attempts.',
  },
  {
    id: 'auth.risk',
    title: 'User risk and adaptive MFA',
    description:
      'A risk score for each user and session, MFA when risk is high or for sensitive actions, and automatic containment. Off by default; monitor records what would happen without changing anything.',
  },
  {
    id: 'auth.oauthserver',
    title: 'OAuth server',
    description: 'Let other apps sign people in with their account here (OAuth 2.1 and OpenID Connect).',
  },
  {
    id: 'auth.sso',
    title: 'SAML 2.0 single sign-on',
    description: "Sign in through an organization's identity provider.",
  },
  { id: 'auth.web3', title: 'Web3 wallets', description: 'Sign in with an Ethereum or Solana wallet.' },
  { id: 'auth.passkeys', title: 'Passkeys', description: 'The WebAuthn relying party your passkeys are bound to.' },
  {
    id: 'auth.hooks',
    title: 'Auth hooks',
    description: 'SQL functions or HTTPS endpoints called at points in the auth flow.',
  },
  {
    id: 'auth.thirdparty',
    title: 'Third-party auth',
    description: 'External identity providers whose user tokens BautaBase trusts (Clerk, Auth0, Firebase...).',
  },
  { id: 'general', title: 'General', description: 'How this project is named in Studio and in the emails it sends.' },
  {
    id: 'database',
    title: 'Database',
    description: 'How BautaBase connects to PostgreSQL. The connection itself is set in DATABASE_URL.',
  },
  {
    id: 'backups',
    title: 'Backups',
    description:
      'When scheduled backups and point-in-time base backups run and how long they are kept. Turning point-in-time recovery on needs database changes first (Backups page).',
  },
  {
    id: 'database.pooler',
    title: 'Connection pooling',
    description: 'The built-in pooler: how many database connections apps share, and how long they wait for one.',
  },
  {
    id: 'team',
    title: 'Team access',
    description: 'How members sign in to Studio: two-factor authentication, session limits and single sign-on.',
  },
  { id: 'api', title: 'API', description: 'What the Data API, GraphQL and MCP expose and to which sites.' },
  {
    id: 'network',
    title: 'Network restrictions',
    description: 'Which client addresses may reach the API, Studio, Realtime and Storage.',
  },
  { id: 'storage', title: 'Storage', description: 'Upload limits, the S3 protocol, image transformations and logs.' },
  { id: 'realtime', title: 'Realtime', description: 'Connection, channel and subscription limits.' },
  { id: 'logs', title: 'Logs and traces', description: 'What is logged, how much is traced and how long it is kept.' },
  { id: 'ai', title: 'AI assistant', description: 'The model behind the Studio assistant and what it may see.' },
];

const MIN = 'seconds';

const base: SettingDef[] = [
  // ---------------------------------------------------------------- sign-ups
  {
    key: 'AUTH_SIGNUP_ENABLED',
    section: 'auth.signups',
    label: 'Allow new users to sign up',
    help: 'Off: only administrators can create users (invite or admin API). Existing users still sign in.',
    type: 'bool',
  },
  {
    key: 'AUTH_MANUAL_LINKING',
    section: 'auth.signups',
    label: 'Allow manual identity linking',
    help: 'A signed-in user can add another sign-in provider to their account (supabase.auth.linkIdentity). Needs an aal2 session once they use MFA.',
    type: 'bool',
  },
  {
    key: 'AUTH_ANONYMOUS_ENABLED',
    section: 'auth.signups',
    label: 'Allow anonymous sign-ins',
    help: 'Guests get a real user id and the authenticated role, with is_anonymous = true in their token.',
    type: 'bool',
  },
  {
    key: 'AUTH_EMAIL_ENABLED',
    section: 'auth.signups',
    label: 'Enable the email provider',
    help: 'Off: nobody signs up or signs in with an email address, password, code or magic link. Other providers keep working.',
    type: 'bool',
  },
  {
    key: 'AUTH_SECURE_EMAIL_CHANGE',
    section: 'auth.signups',
    label: 'Secure email change',
    help: 'A user changing their email confirms it from both the current and the new address. Off: the new address only.',
    type: 'bool',
  },
  {
    key: 'AUTH_EMAIL_CONFIRM',
    section: 'auth.signups',
    label: 'Confirm email',
    help: 'Users must click the link in the confirmation email before they can sign in with a password.',
    type: 'bool',
  },
  {
    key: 'AUTH_PHONE_CONFIRM',
    section: 'auth.signups',
    label: 'Confirm phone',
    help: 'Phone sign-ups must enter a code sent by SMS before they can sign in.',
    type: 'bool',
  },
  // ---------------------------------------------------------------- URLs
  {
    key: 'SITE_URL',
    section: 'auth.urls',
    label: 'Site URL',
    help: "Your app's address: the default redirect after email links and OAuth sign-in.",
    type: 'url',
    placeholder: 'https://app.example.com',
  },
  {
    key: 'AUTH_REDIRECT_URLS',
    section: 'auth.urls',
    label: 'Redirect URLs',
    help: 'Other addresses redirect_to may point at. One per line; a trailing * matches by prefix.',
    type: 'list',
    placeholder: 'https://app.example.com/auth/callback',
  },
  // ---------------------------------------------------------------- emails
  {
    key: 'SMTP_URL',
    section: 'auth.email',
    label: 'SMTP server',
    help: 'smtps://user:password@smtp.example.com:465. Empty: emails are written to the server log.',
    type: 'secret',
    placeholder: 'smtps://user:password@smtp.example.com:465',
  },
  {
    key: 'MAIL_FROM',
    section: 'auth.email',
    label: 'Sender',
    help: 'Name and address emails come from.',
    type: 'string',
    placeholder: 'Example <no-reply@example.com>',
  },
  {
    key: 'AUTH_EMAIL_RATE_LIMIT',
    section: 'auth.email',
    label: 'Minimum time between emails',
    help: 'Per user and kind of email (confirmation, recovery, magic link...).',
    type: 'int',
    min: 0,
    max: 3600,
    unit: MIN,
  },
  {
    key: 'AUTH_OTP_TTL',
    section: 'auth.email',
    label: 'Email link and code lifetime',
    type: 'int',
    min: 60,
    max: 86_400,
    unit: MIN,
  },
  {
    key: 'AUTH_OTP_LENGTH',
    section: 'auth.email',
    label: 'One-time code length',
    help: 'Digits in codes sent by email or SMS.',
    type: 'int',
    min: 6,
    max: 10,
    unit: 'digits',
  },
  // ---------------------------------------------------------------- SMS
  {
    key: 'SMS_PROVIDER',
    section: 'auth.sms',
    label: 'SMS provider',
    help: 'none turns phone sign-in off; log writes codes to the server log (development).',
    type: 'enum',
    options: ['none', 'twilio', 'vonage', 'webhook', 'log'],
  },
  { key: 'SMS_TWILIO_ACCOUNT_SID', section: 'auth.sms', label: 'Twilio account SID', type: 'string' },
  { key: 'SMS_TWILIO_AUTH_TOKEN', section: 'auth.sms', label: 'Twilio auth token', type: 'secret' },
  { key: 'SMS_TWILIO_FROM', section: 'auth.sms', label: 'Twilio sender number', type: 'string' },
  {
    key: 'SMS_TWILIO_MESSAGING_SERVICE_SID',
    section: 'auth.sms',
    label: 'Twilio messaging service SID',
    help: 'Instead of a sender number.',
    type: 'string',
  },
  { key: 'SMS_VONAGE_API_KEY', section: 'auth.sms', label: 'Vonage API key', type: 'string' },
  { key: 'SMS_VONAGE_API_SECRET', section: 'auth.sms', label: 'Vonage API secret', type: 'secret' },
  { key: 'SMS_VONAGE_FROM', section: 'auth.sms', label: 'Vonage sender', type: 'string' },
  {
    key: 'SMS_WEBHOOK_URL',
    section: 'auth.sms',
    label: 'Webhook URL',
    help: 'Your own sender: BautaBase POSTs {phone, message, code}, signed with the secret.',
    type: 'url',
  },
  { key: 'SMS_WEBHOOK_SECRET', section: 'auth.sms', label: 'Webhook signing secret', type: 'secret' },
  {
    key: 'SMS_TEMPLATE',
    section: 'auth.sms',
    label: 'Message',
    help: '{code} is replaced with the code.',
    type: 'text',
  },
  { key: 'AUTH_SMS_OTP_TTL', section: 'auth.sms', label: 'Code lifetime', type: 'int', min: 60, unit: MIN },
  {
    key: 'AUTH_SMS_RATE_LIMIT',
    section: 'auth.sms',
    label: 'Minimum time between codes',
    help: 'Per phone number.',
    type: 'int',
    min: 0,
    unit: MIN,
  },
  {
    key: 'AUTH_SMS_MAX_PER_HOUR',
    section: 'auth.sms',
    label: 'Messages per hour',
    help: 'For the whole project: a ceiling on SMS spend.',
    type: 'int',
    min: 1,
  },
  { key: 'AUTH_SMS_MAX_PER_IP_HOUR', section: 'auth.sms', label: 'Messages per hour per IP', type: 'int', min: 1 },
  {
    key: 'AUTH_SMS_TEST_OTP',
    section: 'auth.sms',
    label: 'Test phone numbers',
    help: 'phone=code, one per line (+15550001111=123456). No SMS is sent to these numbers; the fixed code signs in. For app store review and automated tests.',
    type: 'list',
  },
  {
    key: 'AUTH_SMS_TEST_OTP_VALID_UNTIL',
    section: 'auth.sms',
    label: 'Test numbers valid until',
    help: 'A date and time (2027-01-31T00:00:00Z) after which the test numbers stop working. Empty: no end.',
    type: 'string',
  },
  {
    key: 'AUTH_SMS_ALLOWED_COUNTRIES',
    section: 'auth.sms',
    label: 'Allowed countries',
    help: 'Country calling codes, one per line (1, 44, 49...). Empty: any country.',
    type: 'list',
  },
  // ---------------------------------------------------------------- sessions
  {
    key: 'ACCESS_TOKEN_TTL',
    section: 'auth.sessions',
    label: 'Access token lifetime (JWT expiry)',
    type: 'int',
    min: 60,
    max: 86_400,
    unit: MIN,
    restart: true,
  },
  {
    key: 'REFRESH_TOKEN_TTL',
    section: 'auth.sessions',
    label: 'Refresh token lifetime',
    help: 'How long an unused refresh token stays valid.',
    type: 'int',
    min: 300,
    unit: MIN,
  },
  {
    key: 'AUTH_SESSION_TIMEBOX',
    section: 'auth.sessions',
    label: 'Time-box user sessions',
    help: 'A session ends this long after sign-in, however active. 0: never.',
    type: 'int',
    min: 0,
    unit: MIN,
  },
  {
    key: 'AUTH_SESSION_INACTIVITY_TIMEOUT',
    section: 'auth.sessions',
    label: 'Inactivity timeout',
    help: 'A session ends when its token has not been refreshed for this long. 0: never.',
    type: 'int',
    min: 0,
    unit: MIN,
  },
  {
    key: 'AUTH_SINGLE_SESSION_PER_USER',
    section: 'auth.sessions',
    label: 'Single session per user',
    help: "Signing in ends the user's other sessions (on other devices).",
    type: 'bool',
  },
  // ---------------------------------------------------------------- audit trail (under sessions)
  {
    key: 'AUTH_AUDIT_LOG',
    section: 'auth.sessions',
    label: 'Keep an audit trail',
    help: 'Sign-ins, sign-outs, token refreshes and account changes are written to auth.audit_log_entries (Authentication → Audit logs).',
    type: 'bool',
  },
  {
    key: 'AUTH_AUDIT_LOG_RETENTION_DAYS',
    section: 'auth.sessions',
    label: 'Audit trail retention',
    help: '0 keeps entries forever.',
    type: 'int',
    min: 0,
    max: 3650,
    unit: 'days',
  },
  // ---------------------------------------------------------------- rate limits
  ...(
    [
      ['AUTH_RATE_LIMIT_TOKEN_REFRESH', 'Token refreshes', 'per 5 minutes'],
      ['AUTH_RATE_LIMIT_VERIFY', 'Token verifications (codes and links)', 'per 5 minutes'],
      ['AUTH_RATE_LIMIT_SIGN_IN', 'Sign-ups and sign-ins', 'per 5 minutes'],
      ['AUTH_RATE_LIMIT_ANONYMOUS', 'Anonymous sign-ins', 'per hour'],
      ['AUTH_RATE_LIMIT_WEB3', 'Web3 sign-ins', 'per 5 minutes'],
    ] as const
  ).map(([key, label, unit]) => ({
    key,
    section: 'auth.ratelimits',
    label,
    type: 'int' as const,
    min: 0,
    max: 1_000_000,
    unit: `requests ${unit}`,
  })),
  // ---------------------------------------------------------------- attack protection
  {
    key: 'AUTH_PASSWORD_MIN_LENGTH',
    section: 'auth.protection',
    label: 'Minimum password length',
    type: 'int',
    min: 6,
    max: 72,
    unit: 'characters',
  },
  {
    key: 'AUTH_PASSWORD_REQUIRED_CHARACTERS',
    section: 'auth.protection',
    label: 'Password requirements',
    type: 'enum',
    options: ['none', 'letters_digits', 'lower_upper_digits', 'lower_upper_digits_symbols'],
  },
  {
    key: 'AUTH_PASSWORD_LEAKED_CHECK',
    section: 'auth.protection',
    label: 'Prevent use of leaked passwords',
    help: 'Checked against Have I Been Pwned: only the first 5 characters of the SHA-1 hash leave the server.',
    type: 'bool',
  },
  {
    key: 'AUTH_CAPTCHA_PROVIDER',
    section: 'auth.protection',
    label: 'CAPTCHA provider',
    help: 'Sign-up, sign-in and recovery need a captcha_token from your page.',
    type: 'enum',
    options: ['', 'hcaptcha', 'turnstile'],
  },
  { key: 'AUTH_CAPTCHA_SECRET', section: 'auth.protection', label: 'CAPTCHA secret', type: 'secret' },
  // ---------------------------------------------------------------- MFA
  {
    key: 'AUTH_MFA_TOTP_ENABLED',
    section: 'auth.mfa',
    label: 'Authenticator apps (TOTP)',
    help: 'Off: no new enrolments. Factors already verified keep working.',
    type: 'bool',
  },
  {
    key: 'AUTH_MFA_MAX_FACTORS',
    section: 'auth.mfa',
    label: 'Maximum factors per user',
    type: 'int',
    min: 1,
    max: 50,
  },
  {
    key: 'AUTH_MFA_PHONE_ENABLED',
    section: 'auth.mfa',
    label: 'SMS codes (phone MFA)',
    help: 'Needs an SMS provider or a send-SMS hook. Codes by SMS are weaker than an authenticator app.',
    type: 'bool',
  },
  // ---------------------------------------------------------------- notices
  {
    key: 'AUTH_SECURITY_NOTIFICATIONS',
    section: 'auth.notices',
    label: 'Email the user when',
    help: 'password_changed, email_changed, phone_changed, identity_linked, identity_unlinked, mfa_factor_enrolled, mfa_factor_unenrolled, mfa_recovery_code_used. One per line.',
    type: 'list',
  },
  {
    key: 'AUTH_SECURE_PASSWORD_CHANGE',
    section: 'auth.notices',
    label: 'Secure password change',
    help: 'Users who signed in more than 24 hours ago confirm a code (reauthenticate) before changing their password.',
    type: 'bool',
  },
  // ---------------------------------------------------------------- devices and sign-in risk
  {
    key: 'AUTH_DEVICE_TRACKING',
    section: 'auth.devices',
    label: 'Record devices',
    help: 'Each sign-in records the device it came from (by the X-Device-Id header the app sends, or its user agent). Users and admins can list devices and sign them out.',
    type: 'bool',
  },
  {
    key: 'AUTH_SIGNIN_RISK_SIGNALS',
    section: 'auth.devices',
    label: 'Risky when',
    help: 'new_device, new_network (an IP network the user has not signed in from), recent_failures. One per line.',
    type: 'list',
  },
  {
    key: 'AUTH_SIGNIN_RISK_ACTION',
    section: 'auth.devices',
    label: 'On a risky sign-in',
    help: 'none records it in Sentinel only; notify emails the user (the new sign-in template); mfa makes users with a verified factor pass MFA (aal2) before the session works, and emails the others.',
    type: 'enum',
    options: ['none', 'notify', 'mfa'],
  },
  {
    key: 'AUTH_SIGNIN_RISK_FAILURES',
    section: 'auth.devices',
    label: 'Failed attempts that count',
    help: 'Failed sign-ins for the account in the last hour that make the recent_failures signal.',
    type: 'int',
    min: 1,
  },
  // ---------------------------------------------------------------- user risk
  {
    key: 'AUTH_RISK_MODE',
    section: 'auth.risk',
    label: 'Mode',
    help: 'off: nothing is scored. monitor: users and sessions are scored and what would have happened is recorded, with no effect on requests. enforce: step-up, refusals and containment apply.',
    type: 'enum',
    options: ['off', 'monitor', 'enforce'],
  },
  {
    key: 'AUTH_RISK_HALF_LIFE',
    section: 'auth.risk',
    label: 'Half-life of a factor',
    help: 'Each factor counts half as much after this long, a quarter after twice as long, and so on.',
    type: 'int',
    min: 60,
    unit: 'seconds',
  },
  {
    key: 'AUTH_RISK_WEIGHTS',
    section: 'auth.risk',
    label: 'Factor weights',
    help: 'A JSON object overriding weights (0 to 100), e.g. {"new_device": 25}. Factors: failed_sign_in, new_device, new_network, session_network_change, network_velocity, session_ua_change, session_device_change, token_reuse, mfa_removed, password_reset, reset_new_device, sentinel_event (per severity point).',
    type: 'json',
  },
  {
    key: 'AUTH_RISK_VELOCITY_WINDOW',
    section: 'auth.risk',
    label: 'Network velocity window',
    help: 'A session that changes IP network within this long of its last use counts as network_velocity instead of a plain network change.',
    type: 'int',
    min: 0,
    unit: 'seconds',
  },
  {
    key: 'AUTH_RISK_MFA_THRESHOLD',
    section: 'auth.risk',
    label: 'Require MFA from risk',
    help: 'Sessions at or above this risk must pass MFA (aal2) before their tokens work. 0 never requires it.',
    type: 'int',
    min: 0,
    max: 100,
  },
  {
    key: 'AUTH_RISK_SENSITIVE_THRESHOLD',
    section: 'auth.risk',
    label: 'MFA for sensitive actions from risk',
    help: 'Sessions at or above this risk need aal2 for the sensitive actions below. 0 always requires it.',
    type: 'int',
    min: 0,
    max: 100,
  },
  {
    key: 'AUTH_RISK_SENSITIVE_ACTIONS',
    section: 'auth.risk',
    label: 'Sensitive actions',
    help: 'email_change, password_change, mfa_enroll (a further factor or passkey), oauth_consent (granting an app tokens), identity_unlink, data_export. One per line.',
    type: 'list',
  },
  {
    key: 'AUTH_RISK_NO_FACTOR_ACTION',
    section: 'auth.risk',
    label: 'Users without a factor',
    help: 'When MFA would be required but the user has none. allow: let it through and record it. block: refuse. email_otp: sensitive actions need a reauthentication code (nonce) and a risky sign-in must use an email or SMS code.',
    type: 'enum',
    options: ['allow', 'block', 'email_otp'],
  },
  {
    key: 'AUTH_RISK_REVOKE_THRESHOLD',
    section: 'auth.risk',
    label: 'End sessions from risk',
    help: 'A session at or above this risk ends on its next refresh. 0 never ends one.',
    type: 'int',
    min: 0,
    max: 100,
  },
  {
    key: 'AUTH_RISK_CONTAINMENT',
    section: 'auth.risk',
    label: 'Automatic containment',
    help: 'revoke_sessions, lock (sign-ins and refreshes refused until released or expired), password_reset (sign-ins refused until the password is reset). One per line; none by default. Never applied to Studio owners and admins, service_role users or OPALAVA_PROTECTED_USERS.',
    type: 'list',
  },
  {
    key: 'AUTH_RISK_CONTAINMENT_THRESHOLD',
    section: 'auth.risk',
    label: 'Containment from risk',
    help: 'User risk at or above this applies the automatic containment chosen above.',
    type: 'int',
    min: 1,
    max: 100,
  },
  {
    key: 'AUTH_RISK_CONTAINMENT_MAX_PER_HOUR',
    section: 'auth.risk',
    label: 'Containments per hour',
    help: 'Automatic containments for the whole project in an hour, at most. Beyond it they are recorded as rate-capped, not applied.',
    type: 'int',
    min: 1,
  },
  {
    key: 'AUTH_RISK_LOCK_DURATION',
    section: 'auth.risk',
    label: 'Lock duration',
    help: 'How long an automatic lock lasts. 0 keeps it until an administrator releases it (Authentication → User risk).',
    type: 'int',
    min: 0,
    unit: 'seconds',
  },
  // ---------------------------------------------------------------- OAuth server
  {
    key: 'AUTH_OAUTH_SERVER_ENABLED',
    section: 'auth.oauthserver',
    label: 'Enable the OAuth server',
    help: 'Apps registered under OAuth apps can then sign users in here.',
    type: 'bool',
  },
  {
    key: 'AUTH_OAUTH_SERVER_AUTHORIZATION_PATH',
    section: 'auth.oauthserver',
    label: 'Consent page path',
    help: 'Where on your site users approve an app; it receives ?authorization_id=…',
    type: 'string',
    placeholder: '/oauth/consent',
  },
  {
    key: 'AUTH_OAUTH_SERVER_DYNAMIC_REGISTRATION',
    section: 'auth.oauthserver',
    label: 'Dynamic client registration',
    help: 'Anyone may register an app (RFC 7591), e.g. for MCP clients. Off: only you add apps.',
    type: 'bool',
  },
  // ---------------------------------------------------------------- SSO, Web3
  {
    key: 'AUTH_SAML_ENABLED',
    section: 'auth.sso',
    label: 'Enable SAML 2.0',
    help: 'Then add identity providers under Authentication → SSO.',
    type: 'bool',
  },
  { key: 'AUTH_WEB3_ETHEREUM_ENABLED', section: 'auth.web3', label: 'Ethereum (Sign in with Ethereum)', type: 'bool' },
  { key: 'AUTH_WEB3_SOLANA_ENABLED', section: 'auth.web3', label: 'Solana (Sign in with Solana)', type: 'bool' },
  // ---------------------------------------------------------------- passkeys
  {
    key: 'AUTH_PASSKEY_RP_ID',
    section: 'auth.passkeys',
    label: 'Relying party id',
    help: "Your site's domain. Passkeys made for one domain don't work on another.",
    type: 'string',
    placeholder: 'example.com',
  },
  { key: 'AUTH_PASSKEY_RP_NAME', section: 'auth.passkeys', label: 'Relying party name', type: 'string' },
  {
    key: 'AUTH_PASSKEY_ORIGINS',
    section: 'auth.passkeys',
    label: 'Allowed origins',
    help: 'One per line, on the relying party domain.',
    type: 'list',
  },
  // ---------------------------------------------------------------- hooks
  {
    key: 'AUTH_HOOK_CUSTOM_ACCESS_TOKEN',
    section: 'auth.hooks',
    label: 'Custom access token',
    help: 'schema.function or https:// URL: add or change claims in every access token.',
    type: 'string',
    placeholder: 'public.custom_access_token_hook',
  },
  {
    key: 'AUTH_HOOK_BEFORE_USER_CREATED',
    section: 'auth.hooks',
    label: 'Before user created',
    help: 'schema.function or https:// URL: allow or refuse a new user.',
    type: 'string',
  },
  {
    key: 'AUTH_HOOK_BEFORE_USER_LOGIN',
    section: 'auth.hooks',
    label: 'Before user login',
    help: 'schema.function or https:// URL: allow or refuse a sign-in.',
    type: 'string',
  },
  {
    key: 'AUTH_HOOK_SEND_EMAIL',
    section: 'auth.hooks',
    label: 'Send email',
    help: 'schema.function or https:// URL: send auth emails yourself.',
    type: 'string',
  },
  {
    key: 'AUTH_HOOK_SEND_SMS',
    section: 'auth.hooks',
    label: 'Send SMS',
    help: 'schema.function or https:// URL: send one-time codes by SMS (or WhatsApp) yourself.',
    type: 'string',
  },
  {
    key: 'AUTH_HOOK_PASSWORD_VERIFICATION_ATTEMPT',
    section: 'auth.hooks',
    label: 'Password verification attempt',
    help: 'schema.function or https:// URL: told of every password check; can refuse and sign the user out.',
    type: 'string',
  },
  {
    key: 'AUTH_HOOK_MFA_VERIFICATION_ATTEMPT',
    section: 'auth.hooks',
    label: 'MFA verification attempt',
    help: 'schema.function or https:// URL: told of every MFA code check; can refuse.',
    type: 'string',
  },
  {
    key: 'AUTH_HOOK_SECRET',
    section: 'auth.hooks',
    label: 'HTTP hook signing secret',
    help: 'At least 24 characters; requests to HTTP hooks are signed with it.',
    type: 'secret',
  },
  // ---------------------------------------------------------------- third-party auth
  {
    key: 'AUTH_THIRD_PARTY_ISSUERS',
    section: 'auth.thirdparty',
    label: 'Trusted issuers',
    help: 'A JSON array of {"issuer", "jwks_url", "audience"?}.',
    type: 'json',
    placeholder:
      '[{"issuer": "https://clerk.example.com", "jwks_url": "https://clerk.example.com/.well-known/jwks.json"}]',
  },
  // ---------------------------------------------------------------- general
  {
    key: 'MAINTENANCE_MODE',
    section: 'general',
    label: 'Pause the project (maintenance mode)',
    help: 'On: the Data API, Auth, Storage, Realtime, Edge Functions and GraphQL answer 503 to apps and signed-in users. Studio, the service key, secret keys and admin tokens keep working, and nothing is deleted.',
    type: 'bool',
  },
  {
    key: 'CONNECT_API_URL',
    section: 'general',
    label: 'Public API address',
    help: 'The https:// address apps use for this project, such as your custom domain. Shown on Connect and in the snippets. Empty: the address Studio is opened at.',
    type: 'string',
    placeholder: 'https://api.example.com',
  },
  {
    key: 'SUPPORT_URL',
    section: 'general',
    label: 'Support contact',
    help: 'Where your team gets help with this project: an https:// page or a mailto: address. Shown on the Licence page.',
    type: 'string',
    placeholder: 'mailto:ops@example.com',
  },
  {
    key: 'PROJECT_NAME',
    section: 'general',
    label: 'Project name',
    help: 'Shown in the Studio sidebar and browser tab. Empty: the server address.',
    type: 'string',
    placeholder: 'My app',
  },
  // ---------------------------------------------------------------- database
  {
    key: 'DATABASE_REQUIRE_TLS',
    section: 'database',
    label: 'Require TLS',
    help: 'BautaBase refuses to start over an unencrypted database connection. Turning it on needs an encrypted connection now (sslmode=require or verify-full in DATABASE_URL).',
    type: 'bool',
  },
  {
    key: 'DB_POOL_MAX',
    section: 'database',
    label: 'API connection pool size',
    help: 'Database connections each BautaBase server opens for the API, Auth, Storage and Realtime. All servers together, plus the pooler, must fit in max_connections (the advisor checks). A larger pool applies at once; a smaller one as busy connections are returned.',
    type: 'int',
    min: 1,
    max: 1000,
    unit: 'connections',
  },
  {
    key: 'AUTH_DB_POOL_MAX',
    section: 'database',
    label: 'Auth connection pool size',
    help: 'Give Auth (/auth/v1) its own connections on each server, so a busy API cannot hold up sign-ins (and the other way round). 0: Auth shares the API pool. Counted in the connection budget.',
    type: 'int',
    min: 0,
    max: 1000,
    unit: 'connections',
  },
  // ---------------------------------------------------------------- backups
  {
    key: 'BACKUP_SCHEDULE',
    section: 'backups',
    label: 'Backup schedule (UTC)',
    help: 'A cron expression (minute hour day month weekday) or @hourly, @daily, @weekly; off for manual backups only.',
    type: 'string',
    placeholder: '@daily',
  },
  {
    key: 'BACKUP_RETENTION_COUNT',
    section: 'backups',
    label: 'Backups to keep',
    help: 'The newest backups kept; the newest tested backup is always kept as well.',
    type: 'int',
    min: 1,
    max: 10_000,
  },
  {
    key: 'BACKUP_RETENTION_DAYS',
    section: 'backups',
    label: 'Keep backups for',
    type: 'int',
    min: 1,
    max: 36_500,
    unit: 'days',
  },
  {
    key: 'PITR_BASE_SCHEDULE',
    section: 'backups',
    label: 'Point-in-time base backup schedule (UTC)',
    help: 'How often a new base backup is taken while point-in-time recovery is on; recovery replays WAL from the newest one.',
    type: 'string',
    placeholder: '@weekly',
  },
  {
    key: 'PITR_RETENTION_DAYS',
    section: 'backups',
    label: 'Point-in-time recovery window',
    help: 'How far back you can recover; older WAL and base backups are removed.',
    type: 'int',
    min: 1,
    max: 3650,
    unit: 'days',
  },
  // ---------------------------------------------------------------- connection pooling
  {
    key: 'POOLER_DEFAULT_POOL_SIZE',
    section: 'database.pooler',
    label: 'Pool size',
    help: 'Database connections the pooler opens per role and database, on each BautaBase server. Clients beyond this wait for one.',
    type: 'int',
    min: 1,
    max: 1000,
    unit: 'connections',
  },
  {
    key: 'POOLER_MAX_CLIENT_CONN',
    section: 'database.pooler',
    label: 'Max client connections',
    help: 'Clients the pooler accepts at once, on each server; more are refused with "too many clients".',
    type: 'int',
    min: 1,
    max: 100000,
    unit: 'clients',
  },
  {
    key: 'POOLER_QUERY_WAIT_TIMEOUT',
    section: 'database.pooler',
    label: 'Wait timeout',
    help: 'How long a client waits for a free database connection before it gets an error.',
    type: 'int',
    min: 1,
    max: 3600,
    unit: MIN,
  },
  {
    key: 'POOLER_SERVER_IDLE_TIMEOUT',
    section: 'database.pooler',
    label: 'Idle connection timeout',
    help: 'Database connections unused this long are closed.',
    type: 'int',
    min: 10,
    max: 86400,
    unit: MIN,
  },
  {
    key: 'POOLER_SERVER_LIFETIME',
    section: 'database.pooler',
    label: 'Connection lifetime',
    help: 'Database connections older than this are closed once free, and replaced when needed.',
    type: 'int',
    min: 60,
    max: 604800,
    unit: MIN,
  },
  {
    key: 'POOLER_PORT',
    section: 'database.pooler',
    label: 'Transaction mode port',
    help: 'Each transaction gets a database connection, given back when it ends. Empty: off.',
    type: 'int',
    min: 1,
    max: 65535,
    restart: true,
  },
  {
    key: 'POOLER_SESSION_PORT',
    section: 'database.pooler',
    label: 'Session mode port',
    help: 'Each client keeps one database connection while connected (for LISTEN, SET, temporary tables). Empty: off.',
    type: 'int',
    min: 1,
    max: 65535,
    restart: true,
  },
  {
    key: 'POOLER_REQUIRE_TLS',
    section: 'database.pooler',
    label: 'Require TLS',
    help: 'Refuse clients that do not encrypt (needs POOLER_TLS_CERT and POOLER_TLS_KEY).',
    type: 'bool',
    restart: true,
  },
  // ---------------------------------------------------------------- team access
  {
    key: 'ADMIN_REQUIRE_MFA',
    section: 'team',
    label: 'Require two-factor authentication',
    help: 'Owners and admins must set up an authenticator app at their next sign-in and can do nothing else until they do. The enterprise and high-risk security profiles keep it on.',
    type: 'bool',
  },
  {
    key: 'ADMIN_SESSION_HOURS',
    section: 'team',
    label: 'Session length',
    help: 'A member signs in again this long after signing in, however active. Applies to new sign-ins.',
    type: 'int',
    min: 1,
    max: 720,
    unit: 'hours',
  },
  {
    key: 'ADMIN_SESSION_IDLE_MINUTES',
    section: 'team',
    label: 'Idle timeout',
    help: 'A session ends after this long without use. Applies to every session at once.',
    type: 'int',
    min: 5,
    max: 1440,
    unit: 'minutes',
  },
  {
    key: 'ADMIN_SSO_ISSUER',
    section: 'team',
    label: 'Single sign-on: issuer URL',
    help: 'Your OpenID Connect provider (Okta, Entra ID, Google Workspace, Keycloak...). Setting it turns member single sign-on on. Register <API URL>/admin/v1/session/sso/callback as the redirect URL there.',
    type: 'url',
    placeholder: 'https://login.example.com',
  },
  {
    key: 'ADMIN_SSO_SAML_METADATA',
    section: 'team',
    label: 'Single sign-on: SAML metadata',
    help: 'Instead of an issuer URL: paste your SAML identity provider’s metadata XML (Okta, Entra ID, OneLogin, JumpCloud, ADFS...). Give it <API URL>/admin/v1/session/saml/metadata, BautaBase’s own metadata. Needs the email domains below.',
    type: 'text',
    // Federation metadata (Entra ID, ADFS) runs to tens of kilobytes.
    maxLength: 512 * 1024,
  },
  { key: 'ADMIN_SSO_CLIENT_ID', section: 'team', label: 'Single sign-on: client id', type: 'string' },
  { key: 'ADMIN_SSO_SECRET', section: 'team', label: 'Single sign-on: client secret', type: 'secret' },
  {
    key: 'ADMIN_SSO_DOMAINS',
    section: 'team',
    label: 'Single sign-on: email domains',
    help: 'Only people whose verified email is at one of these domains may sign in this way. * allows every email the provider vouches for: use it only when the provider is your BautaBase organisation.',
    type: 'list',
    placeholder: 'example.com',
  },
  {
    key: 'ADMIN_SSO_DEFAULT_ROLE',
    section: 'team',
    label: 'Single sign-on: role for new people',
    help: 'Someone from those domains who is not a member yet joins with this role. Empty: invited members only.',
    type: 'enum',
    options: ['', 'admin', 'developer', 'security', 'read_only', 'billing'],
  },
  {
    key: 'ADMIN_SSO_LABEL',
    section: 'team',
    label: 'Single sign-on: button text',
    type: 'string',
    placeholder: 'Single sign-on',
  },
  // ---------------------------------------------------------------- API
  {
    key: 'API_ENABLED',
    section: 'api',
    label: 'Data API',
    help: 'Off: /rest/v1 answers 503 to publishable and anon keys and to signed-in users. Secret keys and Studio keep working.',
    type: 'bool',
  },
  {
    key: 'API_MAX_ROWS',
    section: 'api',
    label: 'Max rows',
    help: 'The most rows one Data API read returns; a larger limit= is capped to it.',
    type: 'int',
    min: 1,
    max: 1_000_000,
    unit: 'rows',
  },
  {
    key: 'API_EXTRA_SEARCH_PATH',
    section: 'api',
    label: 'Extra search path',
    help: 'Schemas added after the requested one to search_path, so unqualified names in functions and views resolve (for example extensions).',
    type: 'list',
    placeholder: 'extensions',
  },
  {
    key: 'CORS_ORIGINS',
    section: 'api',
    label: 'Allowed origins (CORS)',
    help: 'Sites whose pages may call the API from a browser. One per line; * allows any.',
    type: 'list',
  },
  {
    key: 'API_SCHEMAS',
    section: 'api',
    label: 'Exposed schemas',
    help: 'Schemas the Data API serves; the first is the default, others are chosen with Accept-Profile.',
    type: 'list',
    restart: true,
  },
  {
    key: 'API_AGGREGATES',
    section: 'api',
    label: 'Aggregate functions',
    help: 'count(), sum(), avg(), min() and max() in select=.',
    type: 'bool',
    restart: true,
  },
  {
    key: 'API_LEGACY_KEYS_ENABLED',
    section: 'api',
    label: 'Legacy JWT API keys',
    help: 'The anon and service_role JWT keys. Turn off once every app and server uses publishable and secret keys.',
    type: 'bool',
  },
  {
    key: 'SECRET_SCANNING_SECRET',
    section: 'api',
    label: 'Secret scanner signing secret',
    help: 'At least 32 characters. A secret scanner (gitleaks, trufflehog, a CI job) posts what it finds to /secret-scanning/v1/report, signed with this secret; BautaBase marks the secret keys it names as leaked. Empty turns the endpoint off.',
    type: 'secret',
  },
  {
    key: 'API_KEYS_REVOKE_LEAKED',
    section: 'api',
    label: 'Revoke secret keys a scanner reports',
    help: 'On: a secret key reported by the secret scanner stops working at once. Off: it is marked leaked, an incident can be raised, and you rotate it.',
    type: 'bool',
  },
  {
    key: 'AUTH_LEGACY_SECRET_USER_TOKENS',
    section: 'api',
    label: 'Accept user tokens signed with the legacy JWT secret',
    help: 'Off once an asymmetric signing key signs every new token (Authentication → Signing keys): tokens signed with BAUTA_JWT_SECRET are refused and their users sign in again.',
    type: 'bool',
  },
  { key: 'GRAPHQL_ENABLED', section: 'api', label: 'GraphQL', type: 'bool' },
  { key: 'GRAPHQL_INTROSPECTION', section: 'api', label: 'GraphQL introspection', type: 'bool' },
  {
    key: 'MCP_ENABLED',
    section: 'api',
    label: 'MCP server',
    help: 'For AI tools connected to BautaBase.',
    type: 'bool',
  },
  {
    key: 'MCP_ALLOW_WRITES',
    section: 'api',
    label: 'MCP may change data',
    help: 'Off: MCP tools are read-only.',
    type: 'bool',
  },
  // ---------------------------------------------------------------- network
  {
    key: 'NETWORK_ALLOWLIST',
    section: 'network',
    label: 'Allowed client addresses',
    help: 'IP addresses or CIDR ranges (203.0.113.0/24, 2001:db8::/32), one per line. Requests from anywhere else get 403. Empty: everyone may connect.',
    type: 'list',
    placeholder: '203.0.113.0/24',
  },
  // ---------------------------------------------------------------- storage
  {
    key: 'MAX_UPLOAD_BYTES',
    section: 'storage',
    label: 'Upload size limit',
    help: 'Largest standard upload. Resumable uploads have their own limit.',
    type: 'int',
    min: 1,
    unit: 'bytes',
    restart: true,
  },
  {
    key: 'STORAGE_MAX_RESUMABLE_BYTES',
    section: 'storage',
    label: 'Resumable upload size limit',
    type: 'int',
    min: 1,
    unit: 'bytes',
  },
  {
    key: 'STORAGE_S3_API',
    section: 'storage',
    label: 'S3 protocol',
    help: 'Serve buckets over the S3 API at /storage/v1/s3.',
    type: 'bool',
    restart: true,
  },
  {
    key: 'IMAGE_TRANSFORMS_ENABLED',
    section: 'storage',
    label: 'Image transformations',
    type: 'bool',
    restart: true,
  },
  { key: 'STORAGE_ACCESS_LOG', section: 'storage', label: 'Access log', type: 'bool' },
  {
    key: 'STORAGE_LOG_RETENTION_DAYS',
    section: 'storage',
    label: 'Access log retention',
    type: 'int',
    min: 1,
    max: 3650,
    unit: 'days',
  },
  {
    key: 'STORAGE_DOWNLOAD_RETENTION_DAYS',
    section: 'storage',
    label: 'Download record retention',
    help: 'How long downloads from buckets with download records are kept.',
    type: 'int',
    min: 1,
    max: 3650,
    unit: 'days',
  },
  // ---------------------------------------------------------------- realtime
  {
    key: 'REALTIME_MAX_CONNECTIONS',
    section: 'realtime',
    label: 'Concurrent connections (per server)',
    type: 'int',
    min: 1,
  },
  { key: 'REALTIME_MAX_CONNECTIONS_PER_IP', section: 'realtime', label: 'Connections per IP', type: 'int', min: 1 },
  {
    key: 'REALTIME_MAX_CONNECTIONS_PER_USER',
    section: 'realtime',
    label: 'Connections per user',
    type: 'int',
    min: 1,
  },
  {
    key: 'REALTIME_MAX_CHANNELS_PER_CONNECTION',
    section: 'realtime',
    label: 'Channels per connection',
    type: 'int',
    min: 1,
  },
  {
    key: 'REALTIME_MAX_SUBSCRIPTIONS_PER_CONNECTION',
    section: 'realtime',
    label: 'Database subscriptions per connection',
    type: 'int',
    min: 1,
  },
  {
    key: 'REALTIME_MAX_BUFFER_BYTES',
    section: 'realtime',
    label: 'Send buffer per connection',
    help: 'A client that falls this far behind is disconnected.',
    type: 'int',
    min: 65_536,
    unit: 'bytes',
    restart: true,
  },
  {
    key: 'REALTIME_PRIVATE_ONLY',
    section: 'realtime',
    label: 'Private channels only',
    help: 'Clients can join only private channels, which are checked against your realtime.messages policies. The service role and server-side broadcasts are not affected.',
    type: 'bool',
  },
  {
    key: 'REALTIME_MAX_EVENTS_PER_SECOND',
    section: 'realtime',
    label: 'Broadcast messages per client per second',
    help: 'Bursts of up to twice this are allowed; beyond it a client gets a 429 error.',
    type: 'int',
    min: 1,
    max: 10_000,
  },
  {
    key: 'REALTIME_MAX_PRESENCE_EVENTS_PER_SECOND',
    section: 'realtime',
    label: 'Presence updates per client per second',
    help: 'Bursts of up to twice this are allowed.',
    type: 'int',
    min: 1,
    max: 1_000,
  },
  {
    key: 'REALTIME_MAX_PAYLOAD_BYTES',
    section: 'realtime',
    label: 'Largest broadcast payload',
    type: 'int',
    min: 256,
    max: 3 * 1024 * 1024,
    unit: 'bytes',
  },
  // ---------------------------------------------------------------- logs
  { key: 'LOG_REQUESTS', section: 'logs', label: 'Log every API request', type: 'bool' },
  { key: 'LOG_IPS', section: 'logs', label: 'Keep client IP addresses in logs', type: 'bool' },
  {
    key: 'LOG_COUNTRY_HEADER',
    section: 'logs',
    label: 'Country header',
    help: 'The request header your CDN or proxy sets to the client’s country, such as cf-ipcountry (Cloudflare), cloudfront-viewer-country (CloudFront) or x-vercel-ip-country. Each logged request then records it, for Requests by geography. Only set it when every request comes through that proxy: clients can send any header.',
    type: 'string',
    placeholder: 'cf-ipcountry',
  },
  { key: 'LOG_RETENTION_DAYS', section: 'logs', label: 'Log retention', type: 'int', min: 1, unit: 'days' },
  {
    key: 'METRICS_RETENTION_DAYS',
    section: 'logs',
    label: 'Metrics retention',
    type: 'int',
    min: 1,
    unit: 'days',
  },
  {
    key: 'TRACE_SAMPLE_RATE',
    section: 'logs',
    label: 'Trace sample rate',
    help: 'Share of requests traced, 0 to 1. Slow requests are always traced.',
    type: 'number',
    min: 0,
    max: 1,
  },
  {
    key: 'TRACE_SLOW_MS',
    section: 'logs',
    label: 'Slow request threshold',
    type: 'int',
    min: 1,
    unit: 'ms',
  },
  // ---------------------------------------------------------------- AI
  { key: 'AI_API_KEY', section: 'ai', label: 'Anthropic API key', type: 'secret', restart: true },
  { key: 'AI_MODEL', section: 'ai', label: 'Model', type: 'string' },
  {
    key: 'AI_EFFORT',
    section: 'ai',
    label: 'Effort',
    type: 'enum',
    options: ['low', 'medium', 'high', 'xhigh', 'max'],
  },
  {
    key: 'AI_ALLOW_DATA',
    section: 'ai',
    label: 'Let the assistant read table rows',
    help: 'Off: it sees the schema only.',
    type: 'bool',
  },
];

const PROVIDER_NAMES: Record<string, string> = {
  github: 'GitHub',
  google: 'Google',
  apple: 'Apple',
  azure: 'Microsoft (Azure)',
  gitlab: 'GitLab',
  discord: 'Discord',
  slack: 'Slack',
  linkedin: 'LinkedIn',
  bitbucket: 'Bitbucket',
  facebook: 'Facebook',
  figma: 'Figma',
  kakao: 'Kakao',
  keycloak: 'Keycloak',
  notion: 'Notion',
  spotify: 'Spotify',
  twitch: 'Twitch',
  twitter: 'X / Twitter (OAuth 2.0)',
  twitter_legacy: 'Twitter (OAuth 1.0a, deprecated)',
  slack_legacy: 'Slack (legacy, deprecated)',
  workos: 'WorkOS',
  zoom: 'Zoom',
};

function providerDefs(): SettingDef[] {
  const out: SettingDef[] = [];
  for (const p of BUILTIN_PROVIDERS) {
    const P = p.toUpperCase();
    const name = PROVIDER_NAMES[p] ?? p;
    const section = `auth.providers.${p}`;
    out.push(
      {
        key: `AUTH_${P}_ENABLED`,
        section,
        label: `Enable ${name}`,
        help: 'Off keeps the keys but hides the provider.',
        type: 'bool',
      },
      { key: `AUTH_${P}_CLIENT_ID`, section, label: 'Client ID', type: 'string' },
      { key: `AUTH_${P}_SECRET`, section, label: 'Client secret', type: 'secret' },
      {
        key: `AUTH_${P}_EXTRA_CLIENT_IDS`,
        section,
        label: 'Other client IDs',
        help: 'Mobile or desktop apps whose ID tokens are accepted too. One per line.',
        type: 'list',
      },
    );
    if (p === 'azure')
      out.push({
        key: 'AUTH_AZURE_TENANT',
        section,
        label: 'Tenant',
        help: 'common, organizations, consumers or a tenant id.',
        type: 'string',
      });
    if (p === 'gitlab')
      out.push({
        key: 'AUTH_GITLAB_ISSUER',
        section,
        label: 'GitLab URL',
        help: 'For self-managed GitLab.',
        type: 'url',
        placeholder: 'https://gitlab.com',
      });
    if (p === 'keycloak')
      out.push({
        key: 'AUTH_KEYCLOAK_ISSUER',
        section,
        label: 'Realm URL',
        help: 'The issuer, e.g. https://id.example.com/realms/main.',
        type: 'url',
      });
    if (p === 'workos')
      out.push(
        {
          key: 'AUTH_WORKOS_CONNECTION',
          section,
          label: 'Connection',
          help: 'A connection id; or let apps pass connection or organization to /authorize.',
          type: 'string',
        },
        { key: 'AUTH_WORKOS_ORGANIZATION', section, label: 'Organization', type: 'string' },
        { key: 'AUTH_WORKOS_PROVIDER', section, label: 'Provider', help: 'e.g. GoogleOAuth.', type: 'string' },
      );
    if (p === 'apple')
      out.push(
        { key: 'AUTH_APPLE_TEAM_ID', section, label: 'Team ID', type: 'string' },
        { key: 'AUTH_APPLE_KEY_ID', section, label: 'Key ID', type: 'string' },
        {
          key: 'AUTH_APPLE_PRIVATE_KEY',
          section,
          label: 'Private key (.p8)',
          help: 'BautaBase makes the client secret from it and renews it.',
          type: 'secret',
        },
      );
  }
  return out;
}

/** Sign-ins their provider has deprecated: what to use instead. */
const DEPRECATED: Record<string, string> = {
  twitter_legacy:
    'Deprecated — prefer X / Twitter (OAuth 2.0). OAuth 1.0a: the client ID is the API key (consumer key), the secret its secret.',
  slack_legacy: 'Deprecated — prefer Slack (OpenID Connect).',
};

export const PROVIDER_SECTIONS: SettingSection[] = BUILTIN_PROVIDERS.map((p) => ({
  id: `auth.providers.${p}`,
  title: PROVIDER_NAMES[p] ?? p,
  description: `${DEPRECATED[p] ? `${DEPRECATED[p]} ` : ''}Sign in with ${PROVIDER_NAMES[p] ?? p}. Callback URL: <API URL>/auth/v1/callback`,
}));

export const SETTINGS: SettingDef[] = [...base, ...providerDefs()];
export const SETTING_BY_KEY = new Map(SETTINGS.map((s) => [s.key, s]));
export const ALL_SECTIONS = [...SECTIONS, ...PROVIDER_SECTIONS];

/** Turn a value from the API into the environment-variable string stored for it. */
export function encodeSetting(def: SettingDef, value: unknown): string {
  switch (def.type) {
    case 'bool':
      if (typeof value !== 'boolean') throw new Error(`${def.key} must be true or false`);
      return String(value);
    case 'int':
    case 'number': {
      const n = typeof value === 'string' ? Number(value) : value;
      if (typeof n !== 'number' || !Number.isFinite(n) || (def.type === 'int' && !Number.isInteger(n)))
        throw new Error(`${def.key} must be ${def.type === 'int' ? 'a whole number' : 'a number'}`);
      if (def.min !== undefined && n < def.min) throw new Error(`${def.key} must be at least ${def.min}`);
      if (def.max !== undefined && n > def.max) throw new Error(`${def.key} must be at most ${def.max}`);
      return String(n);
    }
    case 'list': {
      const items = Array.isArray(value) ? value : typeof value === 'string' ? value.split(/[\n,]/) : null;
      if (!items) throw new Error(`${def.key} must be a list`);
      return items
        .map((v) => String(v).trim())
        .filter(Boolean)
        .join(',');
    }
    case 'json': {
      const text = typeof value === 'string' ? value : JSON.stringify(value);
      try {
        JSON.parse(text);
      } catch {
        throw new Error(`${def.key} must be valid JSON`);
      }
      return text;
    }
    case 'enum':
      if (typeof value !== 'string' || !def.options!.includes(value))
        throw new Error(`${def.key} must be one of ${def.options!.filter(Boolean).join(', ')}`);
      return value;
    default:
      if (typeof value !== 'string') throw new Error(`${def.key} must be text`);
      if (value.length > (def.maxLength ?? 20_000)) throw new Error(`${def.key} is too long`);
      return value;
  }
}

/** The value shown in Studio for an environment-variable string. */
export function decodeSetting(def: SettingDef, raw: string | undefined): unknown {
  if (raw === undefined) return null;
  switch (def.type) {
    case 'bool':
      return raw === 'true';
    case 'int':
    case 'number':
      return Number(raw);
    case 'list':
      return raw
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean);
    default:
      return raw;
  }
}

/** Where each setting lands in the loaded configuration, to show the value in effect (defaults included). */
const PATHS: Record<string, string> = {
  AUTH_SIGNUP_ENABLED: 'auth.signupEnabled',
  AUTH_ANONYMOUS_ENABLED: 'auth.anonymousEnabled',
  AUTH_EMAIL_CONFIRM: 'auth.emailConfirm',
  DB_POOL_MAX: 'dbPoolMax',
  AUTH_DB_POOL_MAX: 'authDbPoolMax',
  BACKUP_RETENTION_COUNT: 'backups.retentionCount',
  BACKUP_RETENTION_DAYS: 'backups.retentionDays',
  PITR_BASE_SCHEDULE: 'backups.pitr.baseSchedule',
  PITR_RETENTION_DAYS: 'backups.pitr.retentionDays',
  AUTH_EMAIL_ENABLED: 'auth.emailEnabled',
  AUTH_SECURE_EMAIL_CHANGE: 'auth.secureEmailChange',
  AUTH_PHONE_CONFIRM: 'auth.phoneConfirm',
  SITE_URL: 'auth.siteUrl',
  AUTH_REDIRECT_URLS: 'auth.redirectUrls',
  MAIL_FROM: 'auth.mailFrom',
  AUTH_EMAIL_RATE_LIMIT: 'auth.emailRateLimitSec',
  AUTH_RATE_LIMIT_TOKEN_REFRESH: 'auth.rateLimits.tokenRefresh',
  AUTH_RATE_LIMIT_VERIFY: 'auth.rateLimits.verify',
  AUTH_RATE_LIMIT_SIGN_IN: 'auth.rateLimits.signIn',
  AUTH_RATE_LIMIT_ANONYMOUS: 'auth.rateLimits.anonymous',
  AUTH_RATE_LIMIT_WEB3: 'auth.rateLimits.web3',
  AUTH_AUDIT_LOG: 'auth.auditLog',
  AUTH_AUDIT_LOG_RETENTION_DAYS: 'auth.auditLogRetentionDays',
  AUTH_OTP_TTL: 'auth.otpTtlSec',
  AUTH_OTP_LENGTH: 'auth.otpLength',
  SMS_PROVIDER: 'auth.sms.provider',
  SMS_TWILIO_ACCOUNT_SID: 'auth.sms.twilio.accountSid',
  SMS_TWILIO_FROM: 'auth.sms.twilio.from',
  SMS_TWILIO_MESSAGING_SERVICE_SID: 'auth.sms.twilio.messagingServiceSid',
  SMS_VONAGE_API_KEY: 'auth.sms.vonage.apiKey',
  SMS_VONAGE_FROM: 'auth.sms.vonage.from',
  SMS_WEBHOOK_URL: 'auth.sms.webhook.url',
  SMS_TEMPLATE: 'auth.sms.template',
  AUTH_SMS_OTP_TTL: 'auth.sms.otpTtlSec',
  AUTH_SMS_RATE_LIMIT: 'auth.sms.rateLimitSec',
  AUTH_SMS_MAX_PER_HOUR: 'auth.sms.maxPerHour',
  AUTH_SMS_MAX_PER_IP_HOUR: 'auth.sms.maxPerIpPerHour',
  AUTH_SMS_ALLOWED_COUNTRIES: 'auth.sms.allowedCountries',
  AUTH_SMS_TEST_OTP: 'auth.sms.testOtp',
  AUTH_SMS_TEST_OTP_VALID_UNTIL: 'auth.sms.testOtpValidUntil',
  ACCESS_TOKEN_TTL: 'accessTokenTtlSec',
  REFRESH_TOKEN_TTL: 'refreshTokenTtlSec',
  AUTH_SESSION_TIMEBOX: 'auth.sessions.timeboxSec',
  AUTH_SESSION_INACTIVITY_TIMEOUT: 'auth.sessions.inactivitySec',
  AUTH_SINGLE_SESSION_PER_USER: 'auth.sessions.singlePerUser',
  AUTH_PASSWORD_MIN_LENGTH: 'auth.password.minLength',
  AUTH_PASSWORD_REQUIRED_CHARACTERS: 'auth.password.required',
  AUTH_PASSWORD_LEAKED_CHECK: 'auth.password.leakedCheck',
  AUTH_CAPTCHA_PROVIDER: 'auth.captcha.provider',
  AUTH_MFA_TOTP_ENABLED: 'auth.mfa.totpEnabled',
  AUTH_MFA_MAX_FACTORS: 'auth.mfa.maxFactors',
  AUTH_MFA_PHONE_ENABLED: 'auth.mfa.phoneEnabled',
  AUTH_SECURITY_NOTIFICATIONS: 'auth.notifications',
  AUTH_SECURE_PASSWORD_CHANGE: 'auth.securePasswordChange',
  AUTH_DEVICE_TRACKING: 'auth.devices.tracking',
  AUTH_SIGNIN_RISK_SIGNALS: 'auth.devices.riskSignals',
  AUTH_SIGNIN_RISK_ACTION: 'auth.devices.riskAction',
  AUTH_SIGNIN_RISK_FAILURES: 'auth.devices.riskFailures',
  AUTH_RISK_MODE: 'auth.risk.mode',
  AUTH_RISK_HALF_LIFE: 'auth.risk.halfLifeSec',
  AUTH_RISK_WEIGHTS: 'auth.risk.weights',
  AUTH_RISK_VELOCITY_WINDOW: 'auth.risk.velocityWindowSec',
  AUTH_RISK_MFA_THRESHOLD: 'auth.risk.mfaThreshold',
  AUTH_RISK_SENSITIVE_THRESHOLD: 'auth.risk.sensitiveThreshold',
  AUTH_RISK_SENSITIVE_ACTIONS: 'auth.risk.sensitiveActions',
  AUTH_RISK_NO_FACTOR_ACTION: 'auth.risk.noFactorAction',
  AUTH_RISK_REVOKE_THRESHOLD: 'auth.risk.revokeThreshold',
  AUTH_RISK_CONTAINMENT: 'auth.risk.containment',
  AUTH_RISK_CONTAINMENT_THRESHOLD: 'auth.risk.containmentThreshold',
  AUTH_RISK_CONTAINMENT_MAX_PER_HOUR: 'auth.risk.containmentMaxPerHour',
  AUTH_RISK_LOCK_DURATION: 'auth.risk.lockSec',
  AUTH_OAUTH_SERVER_ENABLED: 'auth.oauthServer.enabled',
  AUTH_OAUTH_SERVER_AUTHORIZATION_PATH: 'auth.oauthServer.authorizationPath',
  AUTH_OAUTH_SERVER_DYNAMIC_REGISTRATION: 'auth.oauthServer.dynamicRegistration',
  AUTH_SAML_ENABLED: 'auth.saml.enabled',
  AUTH_WEB3_ETHEREUM_ENABLED: 'auth.web3.ethereum',
  AUTH_WEB3_SOLANA_ENABLED: 'auth.web3.solana',
  AUTH_PASSKEY_RP_ID: 'auth.passkeys.rpId',
  AUTH_PASSKEY_RP_NAME: 'auth.passkeys.rpName',
  AUTH_PASSKEY_ORIGINS: 'auth.passkeys.origins',
  AUTH_HOOK_CUSTOM_ACCESS_TOKEN: 'auth.accessTokenHook',
  AUTH_HOOK_BEFORE_USER_CREATED: 'auth.hooks.beforeUserCreated',
  AUTH_HOOK_BEFORE_USER_LOGIN: 'auth.hooks.beforeUserLogin',
  AUTH_HOOK_SEND_EMAIL: 'auth.hooks.sendEmail',
  AUTH_HOOK_SEND_SMS: 'auth.hooks.sendSms',
  AUTH_HOOK_PASSWORD_VERIFICATION_ATTEMPT: 'auth.hooks.passwordVerification',
  AUTH_HOOK_MFA_VERIFICATION_ATTEMPT: 'auth.hooks.mfaVerification',
  AUTH_THIRD_PARTY_ISSUERS: 'auth.thirdPartyIssuers',
  MAINTENANCE_MODE: 'maintenance',
  SUPPORT_URL: 'supportUrl',
  CONNECT_API_URL: 'connect.apiUrl',
  PROJECT_NAME: 'projectName',
  ADMIN_REQUIRE_MFA: 'adminRequireMfa',
  ADMIN_SESSION_HOURS: 'adminSessionHours',
  ADMIN_SESSION_IDLE_MINUTES: 'adminSessionIdleMinutes',
  ADMIN_SSO_ISSUER: 'adminSso.issuer',
  ADMIN_SSO_SAML_METADATA: 'adminSso.samlMetadata',
  ADMIN_SSO_CLIENT_ID: 'adminSso.clientId',
  ADMIN_SSO_DOMAINS: 'adminSso.domains',
  ADMIN_SSO_DEFAULT_ROLE: 'adminSso.defaultRole',
  ADMIN_SSO_LABEL: 'adminSso.label',
  DATABASE_REQUIRE_TLS: 'databaseRequireTls',
  CORS_ORIGINS: 'corsOrigins',
  NETWORK_ALLOWLIST: 'networkAllowlist',
  API_SCHEMAS: 'apiSchemas',
  API_AGGREGATES: 'apiAggregates',
  API_ENABLED: 'dataApi.enabled',
  API_MAX_ROWS: 'dataApi.maxRows',
  API_EXTRA_SEARCH_PATH: 'dataApi.extraSearchPath',
  API_LEGACY_KEYS_ENABLED: 'apiKeys.legacyEnabled',
  AUTH_LEGACY_SECRET_USER_TOKENS: 'apiKeys.legacySecretUserTokens',
  SECRET_SCANNING_SECRET: 'apiKeys.scanningSecret',
  API_KEYS_REVOKE_LEAKED: 'apiKeys.revokeLeaked',
  GRAPHQL_ENABLED: 'graphql.enabled',
  GRAPHQL_INTROSPECTION: 'graphql.introspection',
  MCP_ENABLED: 'mcp.enabled',
  MCP_ALLOW_WRITES: 'mcp.allowWrites',
  MAX_UPLOAD_BYTES: 'maxUploadBytes',
  STORAGE_MAX_RESUMABLE_BYTES: 'storage.maxResumableBytes',
  STORAGE_S3_API: 'storage.s3Api',
  IMAGE_TRANSFORMS_ENABLED: 'images.enabled',
  STORAGE_ACCESS_LOG: 'storage.accessLog',
  STORAGE_LOG_RETENTION_DAYS: 'storage.logRetentionDays',
  STORAGE_DOWNLOAD_RETENTION_DAYS: 'storage.downloadRetentionDays',
  REALTIME_MAX_CONNECTIONS: 'realtime.maxConnections',
  REALTIME_MAX_CONNECTIONS_PER_IP: 'realtime.maxConnectionsPerIp',
  REALTIME_MAX_CONNECTIONS_PER_USER: 'realtime.maxConnectionsPerUser',
  REALTIME_MAX_CHANNELS_PER_CONNECTION: 'realtime.maxChannelsPerConnection',
  REALTIME_MAX_SUBSCRIPTIONS_PER_CONNECTION: 'realtime.maxSubscriptionsPerConnection',
  REALTIME_MAX_BUFFER_BYTES: 'realtime.maxBufferBytes',
  REALTIME_PRIVATE_ONLY: 'realtime.privateOnly',
  REALTIME_MAX_EVENTS_PER_SECOND: 'realtime.maxEventsPerSecond',
  REALTIME_MAX_PRESENCE_EVENTS_PER_SECOND: 'realtime.maxPresenceEventsPerSecond',
  REALTIME_MAX_PAYLOAD_BYTES: 'realtime.maxPayloadBytes',
  LOG_REQUESTS: 'observability.logRequests',
  LOG_IPS: 'observability.logIps',
  LOG_COUNTRY_HEADER: 'observability.logCountryHeader',
  LOG_RETENTION_DAYS: 'observability.logRetentionDays',
  METRICS_RETENTION_DAYS: 'observability.metricsRetentionDays',
  TRACE_SAMPLE_RATE: 'observability.traceSampleRate',
  TRACE_SLOW_MS: 'observability.traceSlowMs',
  AI_MODEL: 'ai.model',
  AI_EFFORT: 'ai.effort',
  AI_ALLOW_DATA: 'ai.allowData',
  POOLER_DEFAULT_POOL_SIZE: 'pooler.poolSize',
  POOLER_MAX_CLIENT_CONN: 'pooler.maxClients',
  POOLER_QUERY_WAIT_TIMEOUT: 'pooler.queryWaitTimeoutSec',
  POOLER_SERVER_IDLE_TIMEOUT: 'pooler.serverIdleTimeoutSec',
  POOLER_SERVER_LIFETIME: 'pooler.serverLifetimeSec',
  POOLER_PORT: 'pooler.port',
  POOLER_SESSION_PORT: 'pooler.sessionPort',
  POOLER_REQUIRE_TLS: 'pooler.requireTls',
};

/** The value in effect for a setting, read from the loaded configuration (undefined when unknown). */
export function effectiveValue(def: SettingDef, cfg: object): unknown {
  const m = /^AUTH_([A-Z_]+?)_(ENABLED|CLIENT_ID|EXTRA_CLIENT_IDS)$/.exec(def.key);
  if (m && def.section.startsWith('auth.providers.')) {
    const conf = (cfg as { auth: { oauth: Record<string, { clientId: string; extraClientIds: string[] }> } }).auth
      .oauth[m[1].toLowerCase()];
    if (m[2] === 'ENABLED') return Boolean(conf);
    return conf ? (m[2] === 'CLIENT_ID' ? conf.clientId : conf.extraClientIds) : undefined;
  }
  const path = PATHS[def.key];
  if (!path) return undefined;
  let v: unknown = cfg;
  for (const part of path.split('.')) v = v && typeof v === 'object' ? (v as Record<string, unknown>)[part] : undefined;
  return v;
}
