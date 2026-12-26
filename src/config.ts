import { createHmac, randomBytes } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { X509Certificate, createPrivateKey } from 'node:crypto';
import { isIP } from 'node:net';
import { parseCron } from './functions/cron.js';
import { cidrProblem } from './net/allowlist.js';
import { adoptLegacyEnv } from './legacy-name.js';
import { parseGroupLimits } from './sentinel/identity-limits.js';
import { parseIdpMetadata } from './auth/saml-metadata.js';

/** Built-in sign-in providers (names as in Supabase where it has them). */
export const BUILTIN_PROVIDERS = [
  'github',
  'google',
  'apple',
  'azure',
  'gitlab',
  'discord',
  'slack',
  'linkedin',
  'bitbucket',
  'facebook',
  'figma',
  'kakao',
  'keycloak',
  'notion',
  'spotify',
  'twitch',
  'twitter',
  // Deprecated sign-ins, kept for apps that still use them (off unless configured).
  'twitter_legacy',
  'slack_legacy',
  'workos',
  'zoom',
] as const;
/** Other names accepted for providers (Supabase's names and common synonyms). */
export const PROVIDER_ALIASES: Record<string, string> = {
  microsoft: 'azure',
  slack_oidc: 'slack',
  linkedin_oidc: 'linkedin',
  x: 'twitter',
};

export type SecurityProfile = 'standard' | 'public' | 'internal' | 'enterprise' | 'high-risk';

export interface Config {
  env: 'development' | 'production' | 'test';
  /** Settings still set under their pre-Bauta names (STOPALAVA_*), to be renamed. */
  legacyEnv: string[];
  /** Hardened defaults for the kind of project (design 11). */
  securityProfile: SecurityProfile;
  /** Retention for security events and webhook history (design 11). */
  retention: import('./ops/retention.js').RetentionConfig;
  port: number;
  host: string;
  /**
   * Where Studio's "Check for updates" reads the latest signed release manifest (release.json and
   * .sig), only when an admin asks; null when UPDATE_CHECK_URL=off.
   */
  updateCheckUrl: string | null;
  logLevel: 'fatal' | 'error' | 'warn' | 'info' | 'debug' | 'trace' | 'silent';
  databaseUrl: string;
  /**
   * DATABASE_API_URL: the login role anon and authenticated requests connect as. It owns nothing
   * and can only become anon or authenticated, so SQL that escapes a request's role gains nothing.
   */
  databaseApiUrl?: string;
  /**
   * DATABASE_SQL_URL: the login role SQL from members without sql:owner runs as (developers,
   * custom roles, scoped tokens). BautaBase grants it rights on the app schemas only: no bauta.*, no
   * auth internals, no sentinel (M1.13, D-4).
   */
  databaseSqlUrl?: string;
  dbPoolMax: number;
  /** Auth's own pool on each server (AUTH_DB_POOL_MAX); 0 shares the API pool. */
  authDbPoolMax: number;
  /** Run SQL cron jobs (bauta.cron_jobs) on this server. */
  sqlCronEnabled: boolean;
  /** Run pipelines (change data capture to other databases and endpoints) on this server. */
  pipelinesEnabled: boolean;
  /** Check registered read replicas and send API reads to the healthy ones. */
  readReplicasEnabled: boolean;
  /**
   * Database failover (docs/database.md#failover): standbys of DATABASE_URL's database, as
   * host:port with the same user, password and database. BautaBase connects to the newest primary
   * among them and can promote a standby when the primary is lost.
   */
  failover: {
    hosts: string[];
    /** Promote a standby on its own when the primary is down and the standby has lost it too. */
    auto: boolean;
    /** How long the primary must be unreachable before an automatic failover. */
    afterSeconds: number;
    /** An automatic failover only promotes a standby that was at most this far behind (bytes). */
    maxLagBytes: number;
    intervalSeconds: number;
    /** The newest primary this server has used, so it never goes back to an older one. */
    stateFile: string;
    /** DATABASE_URL's own server (set at start-up: DATABASE_URL is then moved to the primary). */
    primaryHost?: string;
  };
  /** PostgreSQL's server log in the logs explorer: off, auto, sql (through PostgreSQL) or dir. */
  postgresLogs: { source: 'off' | 'auto' | 'sql' | 'dir'; dir?: string };
  /** Directory of the project's own SQL migrations, applied after BautaBase's core migrations. */
  migrationsDir?: string;
  jwtSecret: string;
  /** Require TOTP for owners and admins signing in to Studio (default: on in production). */
  adminRequireMfa: boolean;
  /** How long a Studio member session lasts at most, in hours (ADMIN_SESSION_HOURS). */
  adminSessionHours: number;
  /** A Studio member session ends after this many minutes without use (ADMIN_SESSION_IDLE_MINUTES). */
  adminSessionIdleMinutes: number;
  /**
   * Members sign in to Studio through the company's identity provider: OpenID Connect (gap batch 7)
   * or SAML 2.0 (M6.15), when `samlMetadata` holds the provider's metadata.
   */
  adminSso: {
    /** OpenID Connect issuer; for SAML, the provider's entity id from its metadata. */
    issuer: string;
    /** The SAML identity provider's metadata XML (ADMIN_SSO_SAML_METADATA); null: OpenID Connect. */
    samlMetadata: string | null;
    clientId: string;
    secret: string;
    /** Email domains whose people may sign in this way. */
    domains: string[];
    /** Role for someone from those domains who isn't a member yet; null: only existing members. */
    defaultRole: string | null;
    label: string;
  } | null;
  jwtSecretIsEphemeral: boolean;
  /** The JWT secret being rotated out (BAUTA_JWT_SECRET_PREVIOUS): it still verifies and opens sealed values. */
  jwtSecretPrevious?: string;
  /** FUNCTION_SECRETS_KEY: Edge Function secrets' own key (M1.15); unset, they use the JWT secret. */
  functionSecretsKey?: string;
  /** FUNCTION_SECRETS_KEY_PREVIOUS: the key being replaced; values sealed with it are re-sealed at start. */
  functionSecretsKeyPrevious?: string;
  accessTokenTtlSec: number;
  /** SCHEMA_CHECK_INTERVAL: seconds between checks for schema changes made outside BautaBase. */
  schemaCheckIntervalSec: number;
  refreshTokenTtlSec: number;
  storageDir: string;
  /** Where object contents are stored (design 05): the local disk (STORAGE_DIR) or an S3-compatible bucket. */
  storage: {
    backend: 'fs' | 's3';
    s3: {
      endpoint: string;
      region: string;
      bucket: string;
      accessKeyId: string;
      secretAccessKey: string;
      forcePathStyle: boolean;
      /** Key prefix inside the bucket, e.g. "bauta/" (empty: the bucket root). */
      prefix: string;
      /** Server-side encryption requested from the bucket (S3_SSE). */
      sse?: 'AES256' | 'aws:kms';
      sseKmsKeyId?: string;
    };
    /** Largest file accepted through resumable (TUS) and multipart (S3) uploads. */
    maxResumableBytes: number;
    /** Encryption of file contents by BautaBase (design 06). */
    encryption: {
      /** STORAGE_ENCRYPTION_KEYS: "id:base64key,…" (first = active). */
      localKeys?: string;
      kms?: { keyId: string; region: string; endpoint?: string; accessKeyId: string; secretAccessKey: string };
      /** Encrypt every new file, not only those in buckets marked encrypted. */
      all: boolean;
    };
    /** Storage request log and analytics. */
    accessLog: boolean;
    logRetentionDays: number;
    /** How long download records (buckets with download_log) are kept. */
    downloadRetentionDays: number;
    /** A second object store every change is copied to (buckets with replicate = true). */
    replica: S3Target | { backend: 'fs'; dir: string } | null;
    cdn: {
      /** Public URL of the CDN in front of /storage/v1 (e.g. https://cdn.example.com). */
      url?: string;
      provider: 'none' | 'cloudflare' | 'fastly' | 'bunny' | 'webhook';
      /** Cloudflare zone id or Fastly service id. */
      zone?: string;
      token?: string;
      /** Override the provider's API base URL, or the webhook URL. */
      apiUrl?: string;
    };
    /** The S3-compatible API at /storage/v1/s3. */
    s3Api: boolean;
    lifecycleIntervalSec: number;
    ffmpegPath: string;
  };
  maxUploadBytes: number;
  /** Allowed browser origins; `*` allows any (safe because credentials are bearer tokens, not cookies). */
  corsOrigins: string[];
  /** Client IPs or CIDR ranges allowed to reach the HTTP API; empty allows everyone. */
  networkAllowlist: string[];
  shutdownTimeoutSec: number;
  auth: AuthConfig;
  webhooks: {
    /** Allow webhook URLs on private/internal networks (development and tests only). */
    allowPrivateNetworks: boolean;
  };
  /** The OPALAVA connector (docs/security.md#opalava-connector): off until an owner connects. */
  opalava: OpalavaConfig;
  /** PROJECT_NAME: what Studio calls this project (empty: the server address). */
  projectName: string;
  /** Maintenance mode (MAINTENANCE_MODE): app traffic answers 503; Studio and admin credentials keep working. */
  maintenance: boolean;
  /** Where this project's team gets help (SUPPORT_URL): a URL or a mailto: link, shown in Studio. */
  supportUrl?: string;
  /** STRIPE_API_URL: where the Stripe Sync Engine calls Stripe (a test server in development). */
  stripeApiUrl: string;
  /** GITHUB_API_URL: where the GitHub connection calls GitHub (GitHub Enterprise, or a test server). */
  githubApiUrl: string;
  /** BigQuery's API and Google's OAuth token endpoint (pipelines to BigQuery). */
  bigqueryApiUrl: string;
  googleTokenUrl: string;
  /**
   * SERVER_RESTART_ENABLED: Studio may restart the servers. Each drains its requests and exits with
   * code 75, so only turn this on under a supervisor that starts it again (Docker restart policy,
   * systemd Restart=on-failure, Kubernetes).
   */
  restartEnabled: boolean;
  /**
   * BAUTA_PROJECTS_REGISTRY: the deployment's project list (`bauta deploy add-project` writes it and
   * mounts it read-only), for Studio's project switcher. Names and public addresses only.
   */
  projectsRegistry: string;
  /** Serve the Studio admin dashboard at /studio. Off by default in production. */
  studioEnabled: boolean;
  homepageEnabled: boolean;
  /** REST API: the schemas it exposes (the first is the default; others via Accept-Profile/Content-Profile). */
  apiSchemas: string[];
  /** REST API: aggregate functions in select (count(), sum(), avg(), min(), max()). */
  apiAggregates: boolean;
  /** The Data API (REST): on/off for API keys, the row cap and extra schemas on the search path. */
  dataApi: { enabled: boolean; maxRows: number; extraSearchPath: string[] };
  /** What Studio's Connect page shows (design 09); each defaults to what BautaBase itself uses. */
  connect: {
    apiUrl?: string;
    databaseHost?: string;
    databasePort?: string;
    poolerUrl?: string;
    poolerMode: 'transaction' | 'session';
    /** A second pooler address in session mode, when the pooler serves both (e.g. PgBouncer on two ports). */
    sessionPoolerUrl?: string;
  };
  /** AI assistants (design 10): off unless an API key is configured. */
  ai: {
    apiKey?: string;
    baseUrl?: string;
    model: string;
    effort: 'low' | 'medium' | 'high' | 'xhigh' | 'max';
    /** Whether the assistant may see row values (query results); otherwise schema, plans and counts only. */
    allowData: boolean;
    /** Server-side refusal fallbacks (on supported models). */
    fallbacks: boolean;
    maxToolRounds: number;
  };
  /** The vault's encryption key (design 10): VAULT_KEY, or derived from the JWT secret. */
  vaultKey: string;
  /** The vault key being rotated out, during a JWT secret (or VAULT_KEY) rotation. */
  vaultKeyPrevious?: string;
  /** The built-in connection pooler (items 78, 603, 604). */
  pooler: {
    /** Transaction-mode port (POOLER_PORT); unset: off. */
    port?: number;
    /** Session-mode port (POOLER_SESSION_PORT); unset: off. */
    sessionPort?: number;
    host: string;
    /** Address apps use to reach it (Connect page); default: the database's public host. */
    publicHost?: string;
    poolSize: number;
    maxClients: number;
    queryWaitTimeoutSec: number;
    serverIdleTimeoutSec: number;
    serverLifetimeSec: number;
    tlsCert?: string;
    tlsKey?: string;
    requireTls: boolean;
  };
  /** Database branches (design 10). */
  branches: { max: number; defaultHours: number };
  /** The GraphQL API (design 10). */
  graphql: { enabled: boolean; introspection: boolean };
  /**
   * Semantic search (M6.16): a local embedding service with the OpenAI-style `/v1/embeddings` route
   * (Text Embeddings Inference with multilingual-e5-small by default). Off unless a URL is set.
   */
  embeddings: {
    url?: string;
    model: string;
    dimensions: number;
    batch: number;
    intervalMs: number;
    timeoutMs: number;
    minSimilarity: number;
  };
  /** Publishable and secret API keys (gap batch 7); the JWT anon and service_role keys are legacy. */
  /**
   * legacyEnabled: the JWT anon and service_role keys work. legacySecretUserTokens: user tokens
   * signed with BAUTA_JWT_SECRET (HS256) are accepted while an asymmetric signing key is in use.
   */
  /**
   * scanningSecret: signs reports from a secret scanner (POST /secret-scanning/v1/report); empty
   * turns the endpoint off. revokeLeaked: a secret key a scanner reports is revoked at once.
   */
  apiKeys: { legacyEnabled: boolean; legacySecretUserTokens: boolean; scanningSecret: string; revokeLeaked: boolean };
  /** The MCP server for AI agents (design 10). */
  mcp: { enabled: boolean; allowWrites: boolean };
  /** The database advisor's autopilot (design 09). */
  advisor: { intervalMinutes: number; autoAnalyze: boolean };
  images: {
    enabled: boolean;
    /** Separate worker processes doing image decoding. */
    workers: number;
    /** Decompression-bomb guard: largest input in pixels (width x height). */
    maxPixels: number;
    maxInputBytes: number;
    /** Largest total size of the rendered-variant cache; the least recently used variants go first. */
    cacheMaxBytes: number;
  };
  backups: BackupConfig;
  /** Audit chain heads anchored in a locked bucket (M2.9, src/sentinel/audit-anchor.ts). */
  auditAnchors: import('./sentinel/audit-anchor.js').AnchorConfig;
  /** Logs, metrics, traces and alerts (design 07). */
  observability: {
    logRequests: boolean;
    logIps: boolean;
    /** Request header with the client's country (ISO 3166 alpha-2), set by a CDN or proxy; '' for none. */
    logCountryHeader: string;
    logRetentionDays: number;
    metricsRetentionDays: number;
    traceSampleRate: number;
    traceSlowMs: number;
    /** Serve the public status page at /status. */
    statusPage: boolean;
    pagerDutyUrl: string;
    /** Log drains only send entries at least this old (commit ordering). */
    drainSettleSeconds: number;
    /** OTLP/HTTP trace export (M3.4): the standard OpenTelemetry variables; '' for off. */
    otlpTraces: { endpoint: string; headers: Record<string, string>; serviceName: string };
  };
  /** Refuse to start when the database connection isn't encrypted (design 12). */
  databaseRequireTls: boolean;
  /** Where a password rotated from Studio is kept (it replaces the one in DATABASE_URL). */
  databasePasswordFile?: string;
  /** Realtime quotas and backpressure (design 12). */
  realtime: {
    maxConnections: number;
    maxConnectionsPerIp: number;
    maxConnectionsPerUser: number;
    maxSubscriptionsPerConnection: number;
    maxChannelsPerConnection: number;
    /** Bytes queued for one client before messages to it are dropped; at twice this it is disconnected. */
    maxBufferBytes: number;
    /** Refuse public (non-private) channel joins from clients; private channels are checked by RLS. */
    privateOnly: boolean;
    /** Broadcast messages one client may send per second (bursts up to twice this). */
    maxEventsPerSecond: number;
    /** Presence updates one client may send per second (bursts up to twice this). */
    maxPresenceEventsPerSecond: number;
    /** Largest broadcast payload, as JSON bytes. */
    maxPayloadBytes: number;
  };
  functions: {
    /** Where function code and the Deno module cache live. */
    dir: string;
    maxConcurrency: number;
    /** Hosts functions may import modules from at deploy time (npm: is always allowed). */
    importHosts: string[];
    /** Pre-started function processes kept ready across all functions. */
    maxWarm: number;
    /** Stop keeping a function warm after this long without calls. */
    warmIdleMs: number;
    /** Run scheduled functions on this server (one server runs each due job). */
    schedulerEnabled: boolean;
    /** Outbound access for functions without allowed_hosts: any public host, or none (design 11). */
    defaultOutbound: 'any' | 'none';
    /** CPU time one invocation may use, for functions without their own cpu_ms. */
    cpuMs: number;
    /** CPU time a function's invocations may use per minute on this server (0 = no budget). */
    cpuMsPerMinute: number;
    /** The OS sandbox around function processes (M2.8): bubblewrap, a separate user, rlimits. */
    sandbox: import('./functions/sandbox.js').SandboxConfig;
  };
  sentinel: {
    enabled: boolean;
    /** Anomaly score at which a single request is rejected. */
    blockScore: number;
    /** Requests per IP per minute before throttling. */
    rateLimitPerMin: number;
    /** Limits by caller (M6.8): per API key, per signed-in user, per route group; 0 is off. */
    identityLimits: import('./sentinel/identity-limits.js').IdentityLimits;
    /** Failed logins per account within 15 minutes before lockout (3x per IP). */
    bruteForceThreshold: number;
    /** Seconds an IP stays blocked after automatic blocking. */
    blockSeconds: number;
    /** URL of a signed JSON rule feed, checked periodically for new attack signatures. */
    ruleFeedUrl?: string;
    /** Ed25519 public key (PEM) the feed must be signed with. Required when a feed URL is set. */
    ruleFeedPublicKey?: string;
    ruleFeedIntervalSec: number;
    auditIntervalSec: number;
    /**
     * Which proxies in front of BautaBase to believe about the client's address (X-Forwarded-For):
     * false (none), true (all: only when every connection comes through your own proxy), a
     * number of hops, or a list of proxy addresses and CIDR ranges.
     */
    trustProxy: boolean | number | string[];
    /**
     * TRUST_PROXY_SECRET: when set, forwarded addresses (X-Forwarded-For and the like) are believed
     * only on requests carrying this value in X-Bauta-Proxy-Secret, which the generated Caddy adds.
     * Other containers on a shared network can then reach BautaBase without being able to pick their
     * client address. Unset: TRUST_PROXY alone decides.
     */
    proxySecret: string | null;
    /** Largest part of a request body the WAF inspects, in bytes. */
    inspectBytes: number;
    /** Bodies longer than inspectBytes: inspect the start and end and log it, or refuse them (413). */
    largeBodies: 'inspect' | 'reject';
    /** Checks on stored files: content that doesn't match its type, and an optional ClamAV scan. */
    uploads: {
      checks: 'block' | 'detect' | 'off';
      clamav: string;
      clamavTimeoutMs: number;
      clamavMaxBytes: number;
      clamavOnError: 'allow' | 'reject';
      /** Keep refused files (malware, disguised content) in quarantine for review instead of discarding them. */
      quarantine: boolean;
    };
    /** A user who downloads this many objects within massDownloadWindowSec raises mass_download (0: off). */
    massDownloadThreshold: number;
    massDownloadWindowSec: number;
    /** IPs never rate-limited or blocked (e.g. your monitoring). */
    allowlist: string[];
    /** Where counters are shared between servers: postgres (default), redis, or memory (one server). */
    store: 'postgres' | 'redis' | 'memory';
    /** Refuse to start when other servers of the project are running and counters are not shared (store memory). */
    requireSharedStore: boolean;
    redisUrl?: string;
    /** How often each server sends its counts to the shared store, in milliseconds. */
    syncMs: number;
  };
}

export interface OpalavaConfig {
  /** Events kept while OPALAVA can't be reached; beyond it the oldest are dropped and counted. */
  spoolMaxRows: number;
  /** How often events are sent and decisions fetched, in seconds. */
  sendSec: number;
  pollSec: number;
  /** block_ip and rate_limit decisions applied per hour, at most. */
  maxBlocksPerHour: number;
  /** Decisions of each other class applied per hour, at most. */
  maxActionsPerHour: number;
  /** The lowest requests-per-minute a rate_limit decision can set. */
  rateLimitFloor: number;
  /** Addresses and ranges no decision may block or limit, besides the built-in ones. */
  protectedRanges: string[];
  /** Refuse decisions about loopback, private, link-local and unique-local addresses. */
  protectPrivate: boolean;
  /** Users (ids) no decision may act on, besides Studio owners and admins. */
  protectedUsers: string[];
  /** Hours between posture.gates events (0: none). */
  postureHours: number;
}

export interface OAuthProviderConfig {
  clientId: string;
  /** Client secret. For Apple it can be generated from the signing key (appleKey) instead. */
  secret?: string;
  /** Endpoint overrides (self-hosted GitLab, testing). */
  authorizeUrl?: string;
  tokenUrl?: string;
  userinfoUrl?: string;
  /** OAuth 1.0a request token endpoint override (the deprecated Twitter sign-in, testing). */
  requestTokenUrl?: string;
  emailsUrl?: string;
  /** OpenID Connect issuer override (self-hosted GitLab, a custom provider). */
  issuer?: string;
  /** More client ids accepted in ID tokens for native sign-in (e.g. iOS and Android app ids). */
  extraClientIds: string[];
  /** Microsoft: tenant id, or common / organizations / consumers. */
  tenant?: string;
  /** Apple: generate the client secret JWT from a signing key. */
  appleKey?: { teamId: string; keyId: string; privateKey: string };
  /** Custom OpenID Connect providers. */
  custom?: { name: string; scopes: string };
  /** Fixed extra parameters for the provider's authorization request (a WorkOS connection or organization). */
  authorizeExtra?: Record<string, string>;
}

export interface AuthConfig {
  /** Your app's URL: default redirect target after email links and OAuth. */
  siteUrl: string;
  /** Public URL of this BautaBase server, used in email links and OAuth callbacks. */
  externalUrl: string;
  /** Additional allowed redirect targets. Entries ending in * match by prefix. */
  redirectUrls: string[];
  /** Require users to confirm their email before signing in with a password. */
  emailConfirm: boolean;
  /** The email provider: off refuses email sign-ups, sign-ins, codes and links (AUTH_EMAIL_ENABLED). */
  emailEnabled: boolean;
  /** An email change is confirmed from both the current and the new address (AUTH_SECURE_EMAIL_CHANGE). */
  secureEmailChange: boolean;
  anonymousEnabled: boolean;
  /** Signed-in users may link another OAuth identity to their account (GET /auth/v1/user/identities/authorize). */
  manualLinking: boolean;
  /** smtp(s)://user:pass@host:port, "log" or "memory". */
  mailTransport: string;
  mailFrom: string;
  otpTtlSec: number;
  /** Minimum seconds between emails of the same kind to the same user. */
  emailRateLimitSec: number;
  /**
   * Requests per client IP per window (0 = off): token refreshes, OTP and link verifications,
   * sign-ups and sign-ins, and Web3 sign-ins per 5 minutes; anonymous sign-ins per hour.
   */
  rateLimits: { tokenRefresh: number; verify: number; signIn: number; anonymous: number; web3: number };
  /** Write sign-ins, sign-outs, refreshes and account changes to auth.audit_log_entries. */
  auditLog: boolean;
  /** Days auth.audit_log_entries rows are kept (0 = forever). */
  auditLogRetentionDays: number;
  /** Signed-in users may download their own data (GET /auth/v1/user/export). */
  selfExport: boolean;
  /** Hours between a user's self-service exports. */
  selfExportIntervalHours: number;
  /** Optional SQL function (schema.name) that can rewrite access token claims. */
  accessTokenHook?: string;
  oauth: Record<string, OAuthProviderConfig>;
  sms: SmsConfig;
  /** Require phone sign-ups (phone + password) to confirm the number with a code. */
  phoneConfirm: boolean;
  passkeys: PasskeyConfig;
  /** External identity providers whose user tokens are trusted (design 11). */
  thirdPartyIssuers: { issuer: string; jwks_url: string; audience?: string }[];
  /** Auth hooks: a SQL function (schema.name) or an https:// endpoint each. */
  hooks: {
    beforeUserCreated?: string;
    beforeUserLogin?: string;
    sendEmail?: string;
    sendSms?: string;
    passwordVerification?: string;
    mfaVerification?: string;
    secret?: string;
  };
  captcha?: { provider: 'hcaptcha' | 'turnstile'; secret: string; verifyUrl: string };
  /** Whether new people may create accounts (sign-up, first one-time-code or OAuth sign-in). Admins always can. */
  signupEnabled: boolean;
  /** What a password must satisfy (design: gap batch 2). */
  password: PasswordPolicy;
  /** Digits in one-time codes sent by email or SMS. */
  otpLength: number;
  /** Limits on how long a session lasts (0: no limit). */
  sessions: { timeboxSec: number; inactivitySec: number; singlePerUser: boolean };
  mfa: { totpEnabled: boolean; maxFactors: number; phoneEnabled: boolean };
  /** Changing the password needs a code sent to the user (reauthentication) unless they signed in in the last 24 hours. */
  securePasswordChange: boolean;
  /** Security notices emailed to users when their account changes (see SECURITY_NOTICES). */
  notifications: string[];
  /** Devices users sign in from, and how a risky sign-in is handled (see SIGNIN_RISK_SIGNALS). */
  devices: {
    /** Record each user's devices (Authentication → user → Devices). */
    tracking: boolean;
    /** Which signals make a sign-in risky. */
    riskSignals: string[];
    /** none: record it only; notify: email the user; mfa: users with a factor must pass MFA (else notify). */
    riskAction: 'none' | 'notify' | 'mfa';
    /** Failed sign-ins in the last hour that make the `recent_failures` signal. */
    riskFailures: number;
  };
  /** User and session risk, adaptive MFA and automated containment (see RISK_FACTORS). */
  risk: RiskConfig;
  /** BautaBase as an OAuth 2.1 / OpenID Connect provider for other apps. */
  oauthServer: { enabled: boolean; authorizationPath: string; dynamicRegistration: boolean };
  /**
   * SAML 2.0 single sign-on with organizations' identity providers. With the service provider's
   * key and certificate (M6.15), assertions can be encrypted to BautaBase and requests are signed.
   */
  saml: { enabled: boolean; spPrivateKey?: string; spCertificate?: string };
  /** Sign-in with a crypto wallet (Sign in with Ethereum / Solana). */
  web3: { ethereum: boolean; solana: boolean };
}

/** What raises a user's risk score, with the default weight of each (AUTH_RISK_WEIGHTS changes them). */
export const RISK_FACTORS = {
  failed_sign_in: 8,
  new_device: 20,
  new_network: 10,
  session_network_change: 10,
  network_velocity: 30,
  session_ua_change: 25,
  session_device_change: 30,
  token_reuse: 50,
  mfa_removed: 20,
  password_reset: 0,
  reset_new_device: 30,
  sentinel_event: 5,
} as const;
export type RiskFactor = keyof typeof RISK_FACTORS;

/** Actions that need an MFA-verified session (aal2) once the session's risk reaches AUTH_RISK_SENSITIVE_THRESHOLD. */
export const RISK_SENSITIVE_ACTIONS = [
  'email_change',
  'password_change',
  'mfa_enroll',
  'oauth_consent',
  'identity_unlink',
  'data_export',
] as const;

/** Automatic responses to a user whose score reaches AUTH_RISK_CONTAINMENT_THRESHOLD (each opted into). */
export const RISK_CONTAINMENT = ['revoke_sessions', 'lock', 'password_reset'] as const;

export interface RiskConfig {
  /** off: nothing is scored; monitor: scores and would-be actions are recorded only; enforce: they apply. */
  mode: 'off' | 'monitor' | 'enforce';
  /** Seconds after which a factor's weight has halved. */
  halfLifeSec: number;
  /** Factor weights (defaults in RISK_FACTORS). */
  weights: Record<RiskFactor, number>;
  /** A network change within this many seconds of the session's last use counts as network_velocity. */
  velocityWindowSec: number;
  /** Session risk at or above this: the session must pass MFA (aal2) before its tokens work. 0: never. */
  mfaThreshold: number;
  /** Session risk at or above this: sensitive actions need aal2. 0: always. */
  sensitiveThreshold: number;
  sensitiveActions: string[];
  /** When MFA would be required but the user has no verified factor. */
  noFactorAction: 'allow' | 'block' | 'email_otp';
  /** Session risk at or above this ends the session on its next refresh. 0: never. */
  revokeThreshold: number;
  /** Automatic responses that are turned on (none by default). */
  containment: string[];
  containmentThreshold: number;
  /** Automatic containments per hour for the whole project, at most. */
  containmentMaxPerHour: number;
  /** How long an automatic lock lasts, in seconds (0: until an administrator releases it). */
  lockSec: number;
}

/** What can make a sign-in risky (AUTH_SIGNIN_RISK_SIGNALS). */
export const SIGNIN_RISK_SIGNALS = ['new_device', 'new_network', 'recent_failures'] as const;

/** Account changes that can be emailed to the user as a security notice. */
export const SECURITY_NOTICES = [
  'password_changed',
  'email_changed',
  'phone_changed',
  'identity_linked',
  'identity_unlinked',
  'mfa_factor_enrolled',
  'mfa_factor_unenrolled',
  'mfa_recovery_code_used',
] as const;

export interface PasswordPolicy {
  minLength: number;
  /** Character classes a password must contain. */
  required: 'none' | 'letters_digits' | 'lower_upper_digits' | 'lower_upper_digits_symbols';
  /** Refuse passwords found in known breaches (Have I Been Pwned, k-anonymity: only 5 hash characters leave). */
  leakedCheck: boolean;
}

export interface BackupConfig {
  enabled: boolean;
  /** Where backups are written: ideally another disk or a mounted network volume (shared by all servers). */
  dir: string;
  /** Cron (UTC) for scheduled backups, or null for manual backups only. */
  schedule: string | null;
  retentionCount: number;
  retentionDays: number;
  /** Test-restore every backup into a temporary database. */
  verify: boolean;
  /** Passphrase for AES-256-GCM encryption of backup files. */
  encryptionKey?: string;
  /** Directory with pg_dump and pg_restore (default: found on PATH). */
  pgBinDir?: string;
  /** Copy each completed backup to an S3-compatible bucket (off-site). */
  s3: S3Target | null;
  /** Cron (UTC) for reading every off-site copy back and checking it (M2.3), or null for never. */
  offsiteVerifySchedule: string | null;
  pitr: PitrConfig;
}

/** Point-in-time recovery: continuous WAL streaming plus physical base backups. */
export interface PitrConfig {
  enabled: boolean;
  /** Connection for pg_receivewal and pg_basebackup; the role needs REPLICATION. Defaults to DATABASE_URL. */
  replicationUrl: string;
  /** Replication slot on the database server (keeps WAL until it has been received). */
  slot: string;
  /** Cron (UTC) for physical base backups. */
  baseSchedule: string;
  /** Cron (UTC) for recovery drills (M2.2), or null for manual drills only. */
  drillSchedule: string | null;
  /** How far back recovery must be possible. */
  retentionDays: number;
}

export interface SmsConfig {
  /** none (phone sign-in off), twilio, vonage, webhook, log (development) or memory (tests). */
  provider: 'none' | 'twilio' | 'vonage' | 'webhook' | 'log' | 'memory';
  twilio: { accountSid?: string; authToken?: string; from?: string; messagingServiceSid?: string; apiUrl: string };
  vonage: { apiKey?: string; apiSecret?: string; from?: string; apiUrl: string };
  webhook: { url?: string; secret?: string };
  /** Message text; {code} is replaced with the code. */
  template: string;
  otpTtlSec: number;
  /** Minimum seconds between codes to the same number. */
  rateLimitSec: number;
  /** Country calling codes allowed (e.g. ["1", "44"]). Empty: any country. */
  allowedCountries: string[];
  maxPerIpPerHour: number;
  maxPerHour: number;
  /** Test numbers with fixed codes (AUTH_SMS_TEST_OTP): no SMS is sent to them. */
  testOtp: Record<string, string>;
  /** After this time the test numbers stop working (AUTH_SMS_TEST_OTP_VALID_UNTIL); unset: always. */
  testOtpValidUntil?: number;
}

export interface PasskeyConfig {
  /** WebAuthn relying party id: your site's domain (passkeys are bound to it). */
  rpId: string;
  rpName: string;
  /** Origins allowed to use passkeys (your app's origins). */
  origins: string[];
}

/** The vault key derived from a JWT secret when VAULT_KEY is not set. */
export function vaultKeyFrom(jwtSecret: string) {
  return createHmac('sha256', jwtSecret).update('stopalava-vault').digest('hex');
}

export class ConfigError extends Error {
  constructor(public problems: string[]) {
    super(`Invalid configuration:\n  - ${problems.join('\n  - ')}`);
  }
}

/** An S3-compatible bucket somewhere (files, replica, backups). */
export interface S3Target {
  backend: 's3';
  endpoint: string;
  region: string;
  bucket: string;
  accessKeyId: string;
  secretAccessKey: string;
  forcePathStyle: boolean;
  prefix: string;
}

/**
 * Settings that hold a secret, and so may be given as NAME_FILE: a path whose contents are the value.
 * Matched by name, so provider secrets (AUTH_<PROVIDER>_SECRET) and storage keys are included.
 */
export const SECRET_SETTING =
  /(^|_)(SECRET|SECRETS|PASSWORD|PASS|TOKEN|AUTH_TOKEN|API_KEY|API_SECRET|PRIVATE_KEY|ENCRYPTION_KEY|ENCRYPTION_KEYS|SECRET_ACCESS_KEY)(_PREVIOUS)?$|^(VAULT_KEY|FUNCTION_SECRETS_KEY|POOLER_TLS_KEY)(_PREVIOUS)?$|^(DATABASE|DATABASE_API|DATABASE_SQL|DATABASE_POOLER|DATABASE_POOLER_SESSION|REDIS|SMTP|PITR_REPLICATION)_URL$/;
/** *_FILE settings with a meaning of their own: not "read NAME from this file". */
const OWN_FILE_SETTINGS = new Set(['DATABASE_PASSWORD_FILE', 'DATABASE_FAILOVER_STATE_FILE', 'SSL_CERT_FILE']);

/** Reads NAME from NAME_FILE for every secret setting given that way; the rest is passed through. */
export function secretsFromFiles(source: NodeJS.ProcessEnv, problems: string[]): NodeJS.ProcessEnv {
  let out = source;
  for (const [fileVar, file] of Object.entries(source)) {
    if (!fileVar.endsWith('_FILE') || !file || OWN_FILE_SETTINGS.has(fileVar)) continue;
    const name = fileVar.slice(0, -'_FILE'.length);
    if (!SECRET_SETTING.test(name)) continue;
    if (source[name]) {
      problems.push(`${name} and ${fileVar} are both set: use one`);
      continue;
    }
    let value: string;
    try {
      value = readFileSync(file, 'utf8').replace(/\r?\n$/, '');
    } catch (e) {
      problems.push(`${fileVar}: can't read ${file} (${(e as NodeJS.ErrnoException).code ?? (e as Error).message})`);
      continue;
    }
    if (!value) {
      problems.push(`${fileVar}: ${file} is empty`);
      continue;
    }
    if (out === source) out = { ...source };
    out[name] = value;
    // Read once: a reload (settings changed in Studio) sees the value, not both.
    delete out[fileVar];
  }
  return out;
}

/** The SAML service provider's key pair: both or neither, PEM (literal \n allowed), matching. */
function samlKeys(key: string | undefined, cert: string | undefined, enabled: boolean, problems: string[]) {
  const pem = (v: string | undefined) => v?.replace(/\\n/g, '\n').trim() || undefined;
  const spPrivateKey = pem(key);
  const spCertificate = pem(cert);
  if (!spPrivateKey && !spCertificate) return { enabled };
  if (!spPrivateKey || !spCertificate) {
    problems.push('AUTH_SAML_SP_PRIVATE_KEY and AUTH_SAML_SP_CERTIFICATE go together: set both or neither');
    return { enabled };
  }
  try {
    const x509 = new X509Certificate(spCertificate);
    if (!x509.checkPrivateKey(createPrivateKey(spPrivateKey)))
      problems.push('AUTH_SAML_SP_CERTIFICATE is not the certificate of AUTH_SAML_SP_PRIVATE_KEY');
  } catch (e) {
    problems.push(`AUTH_SAML_SP_PRIVATE_KEY / AUTH_SAML_SP_CERTIFICATE: ${(e as Error).message}`);
  }
  return { enabled, spPrivateKey, spCertificate };
}

/**
 * Load configuration from environment variables. Every problem is collected
 * and reported together so a misconfigured deployment fails once, clearly.
 */
export function loadConfig(source: NodeJS.ProcessEnv = process.env): Config {
  const problems: string[] = [];
  // Settings named before the rename from Stopalava (STOPALAVA_*) still work, with a warning.
  const legacyEnv = adoptLegacyEnv(source);
  // NAME_FILE (M1.15): any secret setting can come from a file, e.g. a Docker or Kubernetes secret.
  source = secretsFromFiles(source, problems);
  const str = (name: string, fallback: string) => {
    const v = source[name];
    return v === undefined || v === '' ? fallback : v;
  };
  const opt = (name: string) => source[name] || undefined;
  const int = (name: string, fallback: number, min: number, max = Number.MAX_SAFE_INTEGER) => {
    const raw = source[name];
    if (raw === undefined || raw === '') return fallback;
    const n = Number(raw);
    if (!Number.isInteger(n) || n < min || n > max) {
      problems.push(`${name} must be an integer between ${min} and ${max} (got "${raw}")`);
      return fallback;
    }
    return n;
  };
  const num = (name: string, fallback: number, min: number, max: number) => {
    const raw = source[name];
    if (raw === undefined || raw === '') return fallback;
    const n = Number(raw);
    if (!Number.isFinite(n) || n < min || n > max) {
      problems.push(`${name} must be a number between ${min} and ${max} (got "${raw}")`);
      return fallback;
    }
    return n;
  };
  const bool = (name: string, fallback: boolean) => {
    const raw = source[name];
    if (raw === undefined || raw === '') return fallback;
    if (raw !== 'true' && raw !== 'false') {
      problems.push(`${name} must be "true" or "false" (got "${raw}")`);
      return fallback;
    }
    return raw === 'true';
  };
  const list = (name: string, fallback: string[]) => {
    const raw = source[name];
    if (raw === undefined || raw === '') return fallback;
    return raw
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);
  };
  const oneOf = <T extends string>(name: string, fallback: T, allowed: readonly T[]): T => {
    const raw = str(name, fallback);
    if (!allowed.includes(raw as T)) {
      problems.push(`${name} must be one of ${allowed.join(', ')} (got "${raw}")`);
      return fallback;
    }
    return raw as T;
  };
  /** Member single sign-on: OpenID Connect (ADMIN_SSO_ISSUER) or SAML (ADMIN_SSO_SAML_METADATA), not both. */
  const adminSsoFrom = (): NonNullable<Config['adminSso']> => {
    const saml = opt('ADMIN_SSO_SAML_METADATA')?.trim() || null;
    const domains = list('ADMIN_SSO_DOMAINS', []).map((d) => d.toLowerCase());
    let issuer = (opt('ADMIN_SSO_ISSUER') ?? '').replace(/\/$/, '');
    if (saml) {
      if (issuer) problems.push('Set ADMIN_SSO_ISSUER (OpenID Connect) or ADMIN_SSO_SAML_METADATA (SAML), not both');
      // Checked whole here, so broken metadata is refused when saved, not at someone's sign-in.
      try {
        issuer = parseIdpMetadata(saml).entityId;
      } catch (e) {
        problems.push(`ADMIN_SSO_SAML_METADATA: ${(e as Error).message}`);
      }
      // SAML has no "email verified" claim: addresses are trusted only within domains named here.
      if (!domains.length || domains.includes('*'))
        problems.push('SAML single sign-on needs ADMIN_SSO_DOMAINS to list your email domains (not *)');
    }
    return {
      issuer,
      samlMetadata: saml,
      clientId: opt('ADMIN_SSO_CLIENT_ID') ?? '',
      secret: opt('ADMIN_SSO_SECRET') ?? '',
      domains,
      defaultRole: opt('ADMIN_SSO_DEFAULT_ROLE') ?? null,
      label: str('ADMIN_SSO_LABEL', 'Single sign-on'),
    };
  };

  const env = oneOf('NODE_ENV', 'development', ['development', 'production', 'test'] as const);
  // Security profiles (design 11): hardened defaults by kind of project. Explicit settings still win,
  // except that the strict profiles refuse the weakest ones in production.
  const securityProfile = oneOf('SECURITY_PROFILE', 'standard', [
    'standard',
    'public',
    'internal',
    'enterprise',
    'high-risk',
  ] as const);
  const strictProfile = securityProfile === 'enterprise' || securityProfile === 'high-risk';
  const byProfile = <T>(fallback: T, values: Partial<Record<SecurityProfile, T>>): T =>
    securityProfile in values ? (values[securityProfile] as T) : fallback;

  let databaseUrl = str('DATABASE_URL', 'postgres://postgres@127.0.0.1:5432/postgres');
  // DATABASE_PASSWORD_FILE (gap batch 9): the password Studio rotated, kept on a persistent volume;
  // it replaces the one in DATABASE_URL. Not there yet (never rotated): DATABASE_URL's is used.
  const databasePasswordFile = opt('DATABASE_PASSWORD_FILE');
  if (databasePasswordFile && existsSync(databasePasswordFile)) {
    try {
      const pw = readFileSync(databasePasswordFile, 'utf8').trim();
      if (pw) {
        const u = new URL(databaseUrl);
        u.password = encodeURIComponent(pw);
        databaseUrl = u.toString();
      }
    } catch (e) {
      problems.push(`DATABASE_PASSWORD_FILE: ${(e as Error).message}`);
    }
  }
  try {
    const u = new URL(databaseUrl);
    if (u.protocol !== 'postgres:' && u.protocol !== 'postgresql:') {
      problems.push('DATABASE_URL must be a postgres:// URL');
    }
  } catch {
    problems.push('DATABASE_URL is not a valid URL');
  }
  const databaseApiUrl = opt('DATABASE_API_URL');
  if (databaseApiUrl) {
    try {
      const u = new URL(databaseApiUrl);
      if (u.protocol !== 'postgres:' && u.protocol !== 'postgresql:')
        problems.push('DATABASE_API_URL must be a postgres:// URL');
      else if (!u.username || u.username === new URL(databaseUrl).username)
        problems.push('DATABASE_API_URL must log in as its own role, not DATABASE_URL’s');
    } catch {
      problems.push('DATABASE_API_URL is not a valid URL');
    }
  }

  const databaseSqlUrl = opt('DATABASE_SQL_URL');
  if (databaseSqlUrl) {
    try {
      const u = new URL(databaseSqlUrl);
      if (u.protocol !== 'postgres:' && u.protocol !== 'postgresql:')
        problems.push('DATABASE_SQL_URL must be a postgres:// URL');
      else if (
        !u.username ||
        u.username === new URL(databaseUrl).username ||
        (databaseApiUrl && u.username === new URL(databaseApiUrl).username)
      )
        problems.push('DATABASE_SQL_URL must log in as its own role, not DATABASE_URL’s or DATABASE_API_URL’s');
    } catch {
      problems.push('DATABASE_SQL_URL is not a valid URL');
    }
  }

  const jwtSecretRaw = opt('BAUTA_JWT_SECRET');
  const jwtSecret = jwtSecretRaw ?? randomBytes(48).toString('base64url');
  if (jwtSecretRaw && jwtSecretRaw.length < 32) problems.push('BAUTA_JWT_SECRET must be at least 32 characters');
  const jwtSecretPrevious = opt('BAUTA_JWT_SECRET_PREVIOUS');
  if (jwtSecretPrevious && jwtSecretPrevious.length < 32)
    problems.push('BAUTA_JWT_SECRET_PREVIOUS must be at least 32 characters');
  if (jwtSecretPrevious && !jwtSecretRaw)
    problems.push('BAUTA_JWT_SECRET_PREVIOUS needs BAUTA_JWT_SECRET (the new secret)');
  if (jwtSecretPrevious && jwtSecretPrevious === jwtSecretRaw)
    problems.push('BAUTA_JWT_SECRET_PREVIOUS is the same as BAUTA_JWT_SECRET');
  const functionSecretsKey = opt('FUNCTION_SECRETS_KEY');
  const functionSecretsKeyPrevious = opt('FUNCTION_SECRETS_KEY_PREVIOUS');
  for (const [name, v] of [
    ['FUNCTION_SECRETS_KEY', functionSecretsKey],
    ['FUNCTION_SECRETS_KEY_PREVIOUS', functionSecretsKeyPrevious],
  ] as const) {
    if (v && v.length < 32) problems.push(`${name} must be at least 32 characters`);
    if (v && (v === jwtSecretRaw || v === jwtSecretPrevious))
      problems.push(`${name} must not be the JWT secret: it is there to be a different key`);
  }
  if (functionSecretsKeyPrevious && !functionSecretsKey)
    problems.push('FUNCTION_SECRETS_KEY_PREVIOUS needs FUNCTION_SECRETS_KEY (the new key)');
  if (functionSecretsKeyPrevious && functionSecretsKeyPrevious === functionSecretsKey)
    problems.push('FUNCTION_SECRETS_KEY_PREVIOUS is the same as FUNCTION_SECRETS_KEY');
  if (!jwtSecretRaw && env === 'production') {
    problems.push('BAUTA_JWT_SECRET is required when NODE_ENV=production (generate one: openssl rand -base64 48)');
  }

  const updateCheckUrl = str(
    'UPDATE_CHECK_URL',
    'https://github.com/icofcucam/bauta/releases/latest/download/release.json',
  );
  if (updateCheckUrl !== 'off' && !/^https:\/\//.test(updateCheckUrl))
    problems.push('UPDATE_CHECK_URL must be an https:// URL of a release.json, or off');
  const ruleFeedUrl = opt('SENTINEL_RULE_FEED_URL');
  const ruleFeedPublicKey = opt('SENTINEL_RULE_FEED_PUBLIC_KEY');
  if (ruleFeedUrl && !ruleFeedPublicKey) {
    problems.push('SENTINEL_RULE_FEED_PUBLIC_KEY is required when SENTINEL_RULE_FEED_URL is set');
  }

  const allowlist = list('SENTINEL_ALLOWLIST', []);
  const trustProxy = parseTrustProxy(source.TRUST_PROXY, problems);
  for (const ip of allowlist) if (!isIP(ip)) problems.push(`SENTINEL_ALLOWLIST contains an invalid IP: "${ip}"`);

  const networkAllowlist = list('NETWORK_ALLOWLIST', []);
  const securityNotices = list('AUTH_SECURITY_NOTIFICATIONS', []);
  for (const n of securityNotices)
    if (!SECURITY_NOTICES.includes(n as never))
      problems.push(`AUTH_SECURITY_NOTIFICATIONS: "${n}" is not one of ${SECURITY_NOTICES.join(', ')}`);
  const riskSignals = list('AUTH_SIGNIN_RISK_SIGNALS', [...SIGNIN_RISK_SIGNALS]);
  for (const n of riskSignals)
    if (!SIGNIN_RISK_SIGNALS.includes(n as never))
      problems.push(`AUTH_SIGNIN_RISK_SIGNALS: "${n}" is not one of ${SIGNIN_RISK_SIGNALS.join(', ')}`);
  const riskSensitive = list('AUTH_RISK_SENSITIVE_ACTIONS', [...RISK_SENSITIVE_ACTIONS]);
  for (const n of riskSensitive)
    if (!RISK_SENSITIVE_ACTIONS.includes(n as never))
      problems.push(`AUTH_RISK_SENSITIVE_ACTIONS: "${n}" is not one of ${RISK_SENSITIVE_ACTIONS.join(', ')}`);
  const riskContainment = list('AUTH_RISK_CONTAINMENT', []);
  for (const n of riskContainment)
    if (!RISK_CONTAINMENT.includes(n as never))
      problems.push(`AUTH_RISK_CONTAINMENT: "${n}" is not one of ${RISK_CONTAINMENT.join(', ')}`);
  const riskWeights: Record<RiskFactor, number> = { ...RISK_FACTORS };
  const weightsRaw = opt('AUTH_RISK_WEIGHTS');
  if (weightsRaw) {
    try {
      const w = JSON.parse(weightsRaw) as unknown;
      if (!w || typeof w !== 'object' || Array.isArray(w)) throw new Error('not an object');
      for (const [k, v] of Object.entries(w)) {
        if (!(k in RISK_FACTORS)) throw new Error(`"${k}" is not one of ${Object.keys(RISK_FACTORS).join(', ')}`);
        if (!Number.isInteger(v) || (v as number) < 0 || (v as number) > 100)
          throw new Error(`"${k}" must be a whole number from 0 to 100`);
        riskWeights[k as RiskFactor] = v as number;
      }
    } catch (e) {
      problems.push(`AUTH_RISK_WEIGHTS must be a JSON object of factor weights: ${(e as Error).message}`);
    }
  }
  const oauthAuthorizationPath = str('AUTH_OAUTH_SERVER_AUTHORIZATION_PATH', '/oauth/consent');
  if (!/^\/[\w\-./]*$/.test(oauthAuthorizationPath))
    problems.push('AUTH_OAUTH_SERVER_AUTHORIZATION_PATH must be a path on your site, e.g. /oauth/consent');
  for (const e of networkAllowlist) {
    const p = cidrProblem(e);
    if (p) problems.push(`NETWORK_ALLOWLIST: ${p}`);
  }

  const corsOrigins = list('CORS_ORIGINS', ['*']);
  for (const o of corsOrigins) {
    if (o !== '*' && !/^https?:\/\/[^/\s]+$/.test(o)) {
      problems.push(`CORS_ORIGINS entry "${o}" must be * or an origin like https://app.example.com`);
    }
  }
  if (
    env === 'production' &&
    corsOrigins.includes('*') &&
    ['public', 'enterprise', 'high-risk'].includes(securityProfile)
  )
    problems.push(
      `CORS_ORIGINS must list your app's origins (e.g. https://app.example.com) with SECURITY_PROFILE=${securityProfile}; * lets any website call the API from a visitor's browser`,
    );

  const port = int('PORT', 8000, 1, 65535);
  const siteUrl = str('SITE_URL', 'http://localhost:3000');
  const externalUrl = str('API_EXTERNAL_URL', `http://localhost:${port}`);
  for (const [name, u] of [
    ['SITE_URL', siteUrl],
    ['API_EXTERNAL_URL', externalUrl],
  ]) {
    if (!/^https?:\/\/[^\s]+$/.test(u)) problems.push(`${name} must be an http(s) URL`);
  }
  const mailTransport = str('SMTP_URL', str('MAIL_TRANSPORT', 'log'));
  if (!/^(smtps?:\/\/.+|log|memory)$/.test(mailTransport)) {
    problems.push('SMTP_URL must look like smtp(s)://user:pass@host:port');
  }
  const emailConfirm = bool('AUTH_EMAIL_CONFIRM', false);
  if (env === 'production' && emailConfirm && !mailTransport.startsWith('smtp')) {
    problems.push('AUTH_EMAIL_CONFIRM=true needs SMTP_URL in production (emails would only be logged)');
  }
  const apiSchemas = list('API_SCHEMAS', ['public']);
  const PLATFORM = [
    'auth',
    'storage',
    'realtime',
    'bauta',
    'sentinel',
    'vault',
    'pgmq',
    'pg_catalog',
    'information_schema',
  ];
  for (const s of apiSchemas) {
    if (!/^[a-z_][a-z0-9_]*$/.test(s)) problems.push(`API_SCHEMAS: "${s}" is not a valid schema name (lowercase)`);
    if (PLATFORM.includes(s) || s.startsWith('pg_'))
      problems.push(`API_SCHEMAS: "${s}" is managed by BautaBase or PostgreSQL and can't be exposed`);
  }
  if (new Set(apiSchemas).size !== apiSchemas.length) problems.push('API_SCHEMAS lists a schema twice');
  const extraSearchPath = list('API_EXTRA_SEARCH_PATH', []);
  for (const s of extraSearchPath)
    if (!/^[a-z_][a-z0-9_]*$/.test(s))
      problems.push(`API_EXTRA_SEARCH_PATH: "${s}" is not a valid schema name (lowercase)`);
  // Auth hooks: schema.function or an https:// endpoint (http:// only outside production).
  const hookTarget = (name: string) => {
    const v = opt(name);
    if (!v) return undefined;
    const sqlOk = /^[a-z_][a-z0-9_]*\.[a-z_][a-z0-9_]*$/.test(v);
    const httpOk = /^https:\/\//.test(v) || (env !== 'production' && /^http:\/\//.test(v));
    if (!sqlOk && !httpOk) problems.push(`${name} must be schema.function_name or an https:// URL`);
    return v;
  };
  const accessTokenHook = hookTarget('AUTH_HOOK_CUSTOM_ACCESS_TOKEN');
  const hooks = {
    beforeUserCreated: hookTarget('AUTH_HOOK_BEFORE_USER_CREATED'),
    beforeUserLogin: hookTarget('AUTH_HOOK_BEFORE_USER_LOGIN'),
    sendEmail: hookTarget('AUTH_HOOK_SEND_EMAIL'),
    sendSms: hookTarget('AUTH_HOOK_SEND_SMS'),
    passwordVerification: hookTarget('AUTH_HOOK_PASSWORD_VERIFICATION_ATTEMPT'),
    mfaVerification: hookTarget('AUTH_HOOK_MFA_VERIFICATION_ATTEMPT'),
    secret: opt('AUTH_HOOK_SECRET'),
  };
  if (
    [
      accessTokenHook,
      hooks.beforeUserCreated,
      hooks.beforeUserLogin,
      hooks.sendEmail,
      hooks.sendSms,
      hooks.passwordVerification,
      hooks.mfaVerification,
    ].some((h) => h && /^https?:/.test(h)) &&
    (!hooks.secret || hooks.secret.length < 24)
  )
    problems.push(
      'AUTH_HOOK_SECRET (24+ characters) is required for HTTP auth hooks; requests to them are signed with it',
    );
  let thirdPartyIssuers: { issuer: string; jwks_url: string; audience?: string }[] = [];
  const tpRaw = opt('AUTH_THIRD_PARTY_ISSUERS');
  if (tpRaw) {
    try {
      const parsed = JSON.parse(tpRaw);
      if (!Array.isArray(parsed)) throw new Error('not an array');
      thirdPartyIssuers = parsed.map((i: Record<string, unknown>) => {
        if (typeof i.issuer !== 'string' || typeof i.jwks_url !== 'string' || !/^https?:\/\//.test(i.jwks_url))
          throw new Error('each entry needs "issuer" and an http(s) "jwks_url"');
        if (env === 'production' && !i.jwks_url.startsWith('https://')) throw new Error('jwks_url must be https://');
        return {
          issuer: i.issuer,
          jwks_url: i.jwks_url,
          ...(typeof i.audience === 'string' && { audience: i.audience }),
        };
      });
    } catch (e) {
      problems.push(
        `AUTH_THIRD_PARTY_ISSUERS must be a JSON array of {"issuer", "jwks_url", "audience"?}: ${(e as Error).message}`,
      );
    }
  }
  const captchaProvider = opt('AUTH_CAPTCHA_PROVIDER');
  let captcha: AuthConfig['captcha'];
  if (captchaProvider) {
    if (captchaProvider !== 'hcaptcha' && captchaProvider !== 'turnstile')
      problems.push('AUTH_CAPTCHA_PROVIDER must be hcaptcha or turnstile');
    const secret = opt('AUTH_CAPTCHA_SECRET');
    if (!secret) problems.push('AUTH_CAPTCHA_SECRET is required with AUTH_CAPTCHA_PROVIDER');
    captcha = {
      provider: captchaProvider as 'hcaptcha' | 'turnstile',
      secret: secret ?? '',
      verifyUrl:
        opt('AUTH_CAPTCHA_VERIFY_URL') ??
        (captchaProvider === 'turnstile'
          ? 'https://challenges.cloudflare.com/turnstile/v0/siteverify'
          : 'https://api.hcaptcha.com/siteverify'),
    };
  }
  // Members' single sign-on (gap batch 7): a complete OpenID Connect client, limited to domains.
  if (opt('ADMIN_SSO_ISSUER')) {
    const issuer = opt('ADMIN_SSO_ISSUER')!;
    if (
      !/^https:\/\//.test(issuer) &&
      !(env !== 'production' && /^http:\/\/(localhost|127\.0\.0\.1)(:|\/|$)/.test(issuer))
    )
      problems.push('ADMIN_SSO_ISSUER must be an https URL');
    if (!opt('ADMIN_SSO_CLIENT_ID') || !opt('ADMIN_SSO_SECRET'))
      problems.push('ADMIN_SSO_CLIENT_ID and ADMIN_SSO_SECRET are required with ADMIN_SSO_ISSUER');
    if (!list('ADMIN_SSO_DOMAINS', []).length)
      problems.push('ADMIN_SSO_DOMAINS is required with ADMIN_SSO_ISSUER: the email domains that may sign in');
  }
  if (opt('ADMIN_SSO_ISSUER') || opt('ADMIN_SSO_SAML_METADATA')) {
    const role = opt('ADMIN_SSO_DEFAULT_ROLE');
    if (role && !['admin', 'developer', 'security', 'read_only', 'billing'].includes(role))
      problems.push('ADMIN_SSO_DEFAULT_ROLE must be admin, developer, security, read_only or billing (never owner)');
  }
  // Functions without allowed_hosts: no outbound calls in production unless chosen otherwise.
  const functionsOutbound = oneOf(
    'FUNCTIONS_DEFAULT_OUTBOUND',
    env === 'production' || securityProfile !== 'standard' ? 'none' : 'any',
    ['any', 'none'] as const,
  );
  if (env === 'production' && strictProfile) {
    if (functionsOutbound === 'any')
      problems.push(
        `FUNCTIONS_DEFAULT_OUTBOUND=any is not allowed with SECURITY_PROFILE=${securityProfile}: list allowed_hosts per function`,
      );
    if (source.ADMIN_REQUIRE_MFA === 'false')
      problems.push(`ADMIN_REQUIRE_MFA=false is not allowed with SECURITY_PROFILE=${securityProfile}`);
    if (securityProfile === 'high-risk' && Number(source.ACCESS_TOKEN_TTL ?? 900) > 900)
      problems.push('ACCESS_TOKEN_TTL can be at most 900 seconds with SECURITY_PROFILE=high-risk');
  }
  const oauth: Record<string, OAuthProviderConfig> = {};
  const providerConf = (P: string, clientId: string, secret: string | undefined): OAuthProviderConfig => ({
    clientId,
    secret,
    authorizeUrl: opt(`AUTH_${P}_AUTHORIZE_URL`),
    tokenUrl: opt(`AUTH_${P}_TOKEN_URL`),
    userinfoUrl: opt(`AUTH_${P}_USERINFO_URL`),
    requestTokenUrl: opt(`AUTH_${P}_REQUEST_TOKEN_URL`),
    emailsUrl: opt(`AUTH_${P}_EMAILS_URL`),
    issuer: opt(`AUTH_${P}_ISSUER`)?.replace(/\/+$/, ''),
    extraClientIds: list(`AUTH_${P}_EXTRA_CLIENT_IDS`, []),
  });
  for (const provider of BUILTIN_PROVIDERS) {
    const P = provider.toUpperCase();
    const clientId = opt(`AUTH_${P}_CLIENT_ID`);
    const secret = opt(`AUTH_${P}_SECRET`);
    const appleKey =
      provider === 'apple' && opt('AUTH_APPLE_PRIVATE_KEY')
        ? {
            teamId: opt('AUTH_APPLE_TEAM_ID') ?? '',
            keyId: opt('AUTH_APPLE_KEY_ID') ?? '',
            privateKey: (opt('AUTH_APPLE_PRIVATE_KEY') ?? '').replace(/\\n/g, '\n'),
          }
        : undefined;
    if (!clientId && !secret && !appleKey) continue;
    // A configured provider can be switched off (e.g. from Studio) without removing its keys.
    if (!bool(`AUTH_${P}_ENABLED`, true)) continue;
    if (!clientId || (!secret && !appleKey)) {
      problems.push(
        provider === 'apple'
          ? 'Apple sign-in needs AUTH_APPLE_CLIENT_ID and either AUTH_APPLE_SECRET or AUTH_APPLE_TEAM_ID, AUTH_APPLE_KEY_ID and AUTH_APPLE_PRIVATE_KEY'
          : `AUTH_${P}_CLIENT_ID and AUTH_${P}_SECRET must be set together`,
      );
      continue;
    }
    if (appleKey && (!appleKey.teamId || !appleKey.keyId || !appleKey.privateKey.includes('PRIVATE KEY'))) {
      problems.push('AUTH_APPLE_PRIVATE_KEY needs AUTH_APPLE_TEAM_ID, AUTH_APPLE_KEY_ID and a PEM (.p8) key');
      continue;
    }
    if (provider === 'keycloak' && !opt('AUTH_KEYCLOAK_ISSUER')) {
      problems.push(
        'Keycloak sign-in needs AUTH_KEYCLOAK_ISSUER (the realm URL, e.g. https://id.example.com/realms/main)',
      );
      continue;
    }
    oauth[provider] = { ...providerConf(P, clientId, secret), appleKey };
    if (provider === 'azure') oauth[provider].tenant = str('AUTH_AZURE_TENANT', 'common');
    if (provider === 'workos') {
      const fixed = {
        connection: opt('AUTH_WORKOS_CONNECTION'),
        organization: opt('AUTH_WORKOS_ORGANIZATION'),
        provider: opt('AUTH_WORKOS_PROVIDER'),
      };
      oauth[provider].authorizeExtra = Object.fromEntries(
        Object.entries(fixed).filter((e): e is [string, string] => !!e[1]),
      );
    }
  }
  // Any OpenID Connect provider (Keycloak, Okta, Auth0, Zitadel, Authentik, ...).
  for (const name of list('AUTH_OIDC_PROVIDERS', [])) {
    const P = `OIDC_${name.toUpperCase()}`;
    if (!/^[a-z][a-z0-9_]{1,30}$/.test(name)) {
      problems.push(`AUTH_OIDC_PROVIDERS: "${name}" must be lowercase letters, digits and _`);
      continue;
    }
    if (BUILTIN_PROVIDERS.includes(name as never) || name in PROVIDER_ALIASES) {
      problems.push(`AUTH_OIDC_PROVIDERS: "${name}" is a built-in provider name; pick another`);
      continue;
    }
    if (!bool(`AUTH_${P}_ENABLED`, true)) continue;
    const clientId = opt(`AUTH_${P}_CLIENT_ID`);
    const issuer = opt(`AUTH_${P}_ISSUER`);
    if (!clientId || !issuer || !/^https?:\/\//.test(issuer)) {
      problems.push(`Custom OIDC provider "${name}" needs AUTH_${P}_ISSUER (a URL) and AUTH_${P}_CLIENT_ID`);
      continue;
    }
    oauth[name] = {
      ...providerConf(P, clientId, opt(`AUTH_${P}_SECRET`)),
      custom: { name: str(`AUTH_${P}_NAME`, name), scopes: str(`AUTH_${P}_SCOPES`, 'openid email profile') },
    };
  }

  const smsProvider = oneOf('SMS_PROVIDER', 'none', ['none', 'twilio', 'vonage', 'webhook', 'log', 'memory'] as const);
  const sms: SmsConfig = {
    provider: smsProvider,
    twilio: {
      accountSid: opt('SMS_TWILIO_ACCOUNT_SID'),
      authToken: opt('SMS_TWILIO_AUTH_TOKEN'),
      from: opt('SMS_TWILIO_FROM'),
      messagingServiceSid: opt('SMS_TWILIO_MESSAGING_SERVICE_SID'),
      apiUrl: str('SMS_TWILIO_API_URL', 'https://api.twilio.com'),
    },
    vonage: {
      apiKey: opt('SMS_VONAGE_API_KEY'),
      apiSecret: opt('SMS_VONAGE_API_SECRET'),
      from: opt('SMS_VONAGE_FROM'),
      apiUrl: str('SMS_VONAGE_API_URL', 'https://rest.nexmo.com'),
    },
    webhook: { url: opt('SMS_WEBHOOK_URL'), secret: opt('SMS_WEBHOOK_SECRET') },
    template: str('SMS_TEMPLATE', 'Your code is {code}'),
    otpTtlSec: int('AUTH_SMS_OTP_TTL', 300, 60, 3600),
    rateLimitSec: int('AUTH_SMS_RATE_LIMIT', 60, 0, 3600),
    allowedCountries: list('AUTH_SMS_ALLOWED_COUNTRIES', []).map((c) => c.replace(/^\+/, '')),
    maxPerIpPerHour: int('AUTH_SMS_MAX_PER_IP_HOUR', 10, 1, 100_000),
    maxPerHour: int('AUTH_SMS_MAX_PER_HOUR', 200, 1, 10_000_000),
    testOtp: {},
  };
  // Test phone numbers: "+15550001111=123456,+15550002222=654321" (like Supabase's test OTPs).
  for (const entry of list('AUTH_SMS_TEST_OTP', [])) {
    const [rawPhone, code] = entry.split('=').map((x) => x?.trim() ?? '');
    const phone = `+${rawPhone.replace(/[\s\-.()]/g, '').replace(/^(\+|00)/, '')}`;
    if (!/^\+[1-9][0-9]{6,14}$/.test(phone) || !/^\d{6,10}$/.test(code ?? ''))
      problems.push(`AUTH_SMS_TEST_OTP: "${entry}" must be phone=code, e.g. +15550001111=123456 (6 to 10 digits)`);
    else sms.testOtp[phone] = code;
  }
  const testUntil = opt('AUTH_SMS_TEST_OTP_VALID_UNTIL');
  if (testUntil) {
    const t = Date.parse(testUntil);
    if (Number.isNaN(t))
      problems.push('AUTH_SMS_TEST_OTP_VALID_UNTIL must be a date and time, e.g. 2027-01-31T00:00:00Z');
    else sms.testOtpValidUntil = t;
  }
  if (smsProvider === 'twilio') {
    if (!sms.twilio.accountSid || !sms.twilio.authToken || !(sms.twilio.from || sms.twilio.messagingServiceSid)) {
      problems.push(
        'SMS_PROVIDER=twilio needs SMS_TWILIO_ACCOUNT_SID, SMS_TWILIO_AUTH_TOKEN and SMS_TWILIO_FROM (or SMS_TWILIO_MESSAGING_SERVICE_SID)',
      );
    }
  } else if (smsProvider === 'vonage') {
    if (!sms.vonage.apiKey || !sms.vonage.apiSecret || !sms.vonage.from) {
      problems.push('SMS_PROVIDER=vonage needs SMS_VONAGE_API_KEY, SMS_VONAGE_API_SECRET and SMS_VONAGE_FROM');
    }
  } else if (smsProvider === 'webhook') {
    if (!sms.webhook.url || !/^https?:\/\//.test(sms.webhook.url) || (sms.webhook.secret ?? '').length < 32) {
      problems.push('SMS_PROVIDER=webhook needs SMS_WEBHOOK_URL (http/https) and SMS_WEBHOOK_SECRET (32+ characters)');
    }
  }
  if (!sms.template.includes('{code}')) problems.push('SMS_TEMPLATE must contain {code}');
  if (sms.allowedCountries.some((c) => !/^[1-9][0-9]{0,2}$/.test(c))) {
    problems.push('AUTH_SMS_ALLOWED_COUNTRIES must be country calling codes, e.g. 1,44,49');
  }
  // An invalid SITE_URL is already reported above; carry on with a placeholder so every problem is listed.
  const site = URL.canParse(siteUrl) ? new URL(siteUrl) : new URL('http://localhost:3000');
  const passkeys: PasskeyConfig = {
    rpId: str('AUTH_PASSKEY_RP_ID', site.hostname),
    rpName: str('AUTH_PASSKEY_RP_NAME', site.hostname),
    origins: list('AUTH_PASSKEY_ORIGINS', [site.origin]).map((o) => o.replace(/\/+$/, '')),
  };
  for (const o of passkeys.origins) {
    let u: URL | undefined;
    try {
      u = new URL(o);
    } catch {
      problems.push(`AUTH_PASSKEY_ORIGINS: "${o}" is not a URL`);
      continue;
    }
    const h = u.hostname;
    if (h !== passkeys.rpId && !h.endsWith(`.${passkeys.rpId}`)) {
      problems.push(`AUTH_PASSKEY_ORIGINS: ${o} is not on the passkey domain ${passkeys.rpId} (AUTH_PASSKEY_RP_ID)`);
    }
    if (u.protocol !== 'https:' && h !== 'localhost') {
      problems.push(`AUTH_PASSKEY_ORIGINS: ${o} must use https (browsers only allow passkeys on https or localhost)`);
    }
  }

  const backupSchedule = str('BACKUP_SCHEDULE', '@daily').trim();
  /** An S3 target from <P>ENDPOINT, <P>REGION, <P>BUCKET, <P>ACCESS_KEY_ID, <P>SECRET_ACCESS_KEY, ... */
  const s3Target = (p: string, what: string): S3Target | null => {
    if (!source[`${p}BUCKET`]) return null;
    const region = str(`${p}REGION`, 'us-east-1');
    const t: S3Target = {
      backend: 's3',
      endpoint: str(`${p}ENDPOINT`, `https://s3.${region}.amazonaws.com`),
      region,
      bucket: str(`${p}BUCKET`, ''),
      accessKeyId: str(`${p}ACCESS_KEY_ID`, ''),
      secretAccessKey: str(`${p}SECRET_ACCESS_KEY`, ''),
      forcePathStyle: bool(`${p}FORCE_PATH_STYLE`, !!source[`${p}ENDPOINT`]),
      prefix: str(`${p}PREFIX`, '')
        .replace(/^\/+/, '')
        .replace(/([^/])$/, '$1/'),
    };
    if (!t.accessKeyId || !t.secretAccessKey)
      problems.push(`${what} needs ${p}ACCESS_KEY_ID and ${p}SECRET_ACCESS_KEY`);
    if (!/^https?:\/\/[^\s/]+/.test(t.endpoint)) problems.push(`${p}ENDPOINT must be an http(s) URL`);
    else if (env === 'production' && t.endpoint.startsWith('http://'))
      problems.push(`${p}ENDPOINT must use https in production`);
    return t;
  };

  const backups: BackupConfig = {
    enabled: bool('BACKUP_ENABLED', true),
    dir: str('BACKUP_DIR', './backups'),
    schedule: ['off', 'none', ''].includes(backupSchedule.toLowerCase()) ? null : backupSchedule,
    retentionCount: int('BACKUP_RETENTION_COUNT', 7, 1, 10_000),
    retentionDays: int('BACKUP_RETENTION_DAYS', 30, 1, 36_500),
    verify: bool('BACKUP_VERIFY', true),
    offsiteVerifySchedule: (() => {
      const v = str('BACKUP_OFFSITE_VERIFY_SCHEDULE', '@weekly').trim();
      return ['off', 'none', ''].includes(v.toLowerCase()) ? null : v;
    })(),
    encryptionKey: opt('BACKUP_ENCRYPTION_KEY'),
    pgBinDir: opt('PG_BIN_DIR'),
    s3: s3Target('BACKUP_S3_', 'Off-site backups (BACKUP_S3_BUCKET)'),
    pitr: {
      enabled: bool('PITR_ENABLED', false),
      replicationUrl: opt('PITR_REPLICATION_URL') ?? databaseUrl,
      slot: str('PITR_SLOT', 'bauta_pitr'),
      baseSchedule: str('PITR_BASE_SCHEDULE', '@weekly').trim(),
      drillSchedule: (() => {
        const v = str('PITR_DRILL_SCHEDULE', '@weekly').trim();
        return ['off', 'none', ''].includes(v.toLowerCase()) ? null : v;
      })(),
      retentionDays: int('PITR_RETENTION_DAYS', 7, 1, 3650),
    },
  };
  if (!/^[a-z0-9_]{1,63}$/.test(backups.pitr.slot)) {
    problems.push('PITR_SLOT must be 1-63 lowercase letters, digits or _');
  }
  if (backups.pitr.drillSchedule) {
    try {
      parseCron(backups.pitr.drillSchedule);
    } catch (e) {
      problems.push(`PITR_DRILL_SCHEDULE: ${(e as Error).message}`);
    }
  }
  try {
    parseCron(backups.pitr.baseSchedule);
  } catch (e) {
    problems.push(`PITR_BASE_SCHEDULE: ${(e as Error).message}`);
  }
  if (backups.schedule) {
    try {
      parseCron(backups.schedule);
    } catch (e) {
      problems.push(`BACKUP_SCHEDULE: ${(e as Error).message}`);
    }
  }
  const anchorSched = (name: string, def: string) => {
    const v = str(name, def).trim();
    if (['off', 'none', ''].includes(v.toLowerCase())) return null;
    try {
      parseCron(v);
    } catch (e) {
      problems.push(`${name}: ${(e as Error).message}`);
    }
    return v;
  };
  const auditAnchors = {
    target: s3Target('AUDIT_ANCHOR_S3_', 'Audit anchors (AUDIT_ANCHOR_S3_BUCKET)'),
    schedule: anchorSched('AUDIT_ANCHOR_SCHEDULE', '@hourly'),
    checkSchedule: anchorSched('AUDIT_ANCHOR_CHECK_SCHEDULE', '@daily'),
    lockMode: (() => {
      const m = str('AUDIT_ANCHOR_LOCK_MODE', 'COMPLIANCE').toUpperCase();
      if (m !== 'COMPLIANCE' && m !== 'GOVERNANCE')
        problems.push('AUDIT_ANCHOR_LOCK_MODE must be COMPLIANCE or GOVERNANCE');
      return (m === 'GOVERNANCE' ? 'GOVERNANCE' : 'COMPLIANCE') as 'COMPLIANCE' | 'GOVERNANCE';
    })(),
    retainDays: int('AUDIT_ANCHOR_RETAIN_DAYS', 400, 1, 36_500),
  };
  if (backups.offsiteVerifySchedule) {
    try {
      parseCron(backups.offsiteVerifySchedule);
    } catch (e) {
      problems.push(`BACKUP_OFFSITE_VERIFY_SCHEDULE: ${(e as Error).message}`);
    }
  }
  if (backups.encryptionKey !== undefined && backups.encryptionKey.length < 16) {
    problems.push('BACKUP_ENCRYPTION_KEY must be at least 16 characters (use a long random passphrase)');
  }

  const sentinelStore = str('SENTINEL_STORE', 'postgres').toLowerCase();
  const storageBackend = str('STORAGE_BACKEND', 'fs').toLowerCase();
  if (storageBackend !== 'fs' && storageBackend !== 's3') problems.push('STORAGE_BACKEND must be fs or s3');
  const s3Endpoint = str('S3_ENDPOINT', `https://s3.${str('S3_REGION', 'us-east-1')}.amazonaws.com`);
  const s3: Config['storage']['s3'] = {
    endpoint: s3Endpoint,
    region: str('S3_REGION', 'us-east-1'),
    bucket: str('S3_BUCKET', ''),
    accessKeyId: str('S3_ACCESS_KEY_ID', ''),
    secretAccessKey: str('S3_SECRET_ACCESS_KEY', ''),
    // Custom endpoints (R2, B2, Garage, SeaweedFS…) usually need path-style URLs.
    forcePathStyle: bool('S3_FORCE_PATH_STYLE', source.S3_ENDPOINT !== undefined && source.S3_ENDPOINT !== ''),
    prefix: str('S3_PREFIX', '')
      .replace(/^\/+/, '')
      .replace(/([^/])$/, '$1/'),
    sse: opt('S3_SSE') as 'AES256' | 'aws:kms' | undefined,
    sseKmsKeyId: opt('S3_SSE_KMS_KEY_ID'),
  };
  if (s3.sse && s3.sse !== 'AES256' && s3.sse !== 'aws:kms') problems.push('S3_SSE must be AES256 or aws:kms');
  const kmsKeyId = opt('STORAGE_KMS_KEY_ID');
  const encryption: Config['storage']['encryption'] = {
    localKeys: opt('STORAGE_ENCRYPTION_KEYS'),
    kms: kmsKeyId
      ? {
          keyId: kmsKeyId,
          region: str('STORAGE_KMS_REGION', 'us-east-1'),
          endpoint: opt('STORAGE_KMS_ENDPOINT'),
          accessKeyId: str('STORAGE_KMS_ACCESS_KEY_ID', ''),
          secretAccessKey: str('STORAGE_KMS_SECRET_ACCESS_KEY', ''),
        }
      : undefined,
    all: bool('STORAGE_ENCRYPT_ALL', false),
  };
  if (encryption.localKeys) {
    for (const e of encryption.localKeys
      .split(',')
      .map((x) => x.trim())
      .filter(Boolean)) {
      const i = e.indexOf(':');
      if (i <= 0 || !/^[A-Za-z0-9_-]{1,32}$/.test(e.slice(0, i)) || Buffer.from(e.slice(i + 1), 'base64').length !== 32)
        problems.push(
          'STORAGE_ENCRYPTION_KEYS entries must be <id>:<32 random bytes in base64> (openssl rand -base64 32)',
        );
    }
  }
  if (encryption.kms && (!encryption.kms.accessKeyId || !encryption.kms.secretAccessKey))
    problems.push('STORAGE_KMS_KEY_ID needs STORAGE_KMS_ACCESS_KEY_ID and STORAGE_KMS_SECRET_ACCESS_KEY');
  if (encryption.all && !encryption.localKeys && !encryption.kms)
    problems.push('STORAGE_ENCRYPT_ALL needs STORAGE_ENCRYPTION_KEYS or STORAGE_KMS_KEY_ID');
  const failoverHosts = list('DATABASE_FAILOVER_HOSTS', []);
  for (const h of failoverHosts)
    if (!/^[A-Za-z0-9.-]+(:\d{1,5})?$|^\[[0-9a-fA-F:]+\](:\d{1,5})?$/.test(h))
      problems.push(`DATABASE_FAILOVER_HOSTS: "${h}" isn't a host or host:port`);
  if (bool('DATABASE_FAILOVER_AUTO', false) && !failoverHosts.length)
    problems.push('DATABASE_FAILOVER_AUTO needs DATABASE_FAILOVER_HOSTS (the standbys to promote)');
  const replicaBackend = str('STORAGE_REPLICA_BACKEND', '').toLowerCase();
  let replica: Config['storage']['replica'] = null;
  if (replicaBackend === 'fs') replica = { backend: 'fs', dir: str('STORAGE_REPLICA_DIR', '') };
  else if (replicaBackend === 's3') replica = s3Target('STORAGE_REPLICA_S3_', 'STORAGE_REPLICA_BACKEND=s3');
  else if (replicaBackend) problems.push('STORAGE_REPLICA_BACKEND must be fs or s3');
  if (replica?.backend === 'fs' && !replica.dir) problems.push('STORAGE_REPLICA_BACKEND=fs needs STORAGE_REPLICA_DIR');
  if (replicaBackend === 's3' && !replica) problems.push('STORAGE_REPLICA_BACKEND=s3 needs STORAGE_REPLICA_S3_BUCKET');
  const cdn: Config['storage']['cdn'] = {
    url: opt('STORAGE_CDN_URL')?.replace(/\/+$/, ''),
    provider: oneOf('STORAGE_CDN_PROVIDER', 'none', ['none', 'cloudflare', 'fastly', 'bunny', 'webhook'] as const),
    zone: opt('STORAGE_CDN_ZONE'),
    token: opt('STORAGE_CDN_TOKEN'),
    apiUrl: opt('STORAGE_CDN_API_URL'),
  };
  if (cdn.url && !URL.canParse(cdn.url)) problems.push('STORAGE_CDN_URL must be a URL');
  if (cdn.provider !== 'none') {
    if (!cdn.url) problems.push(`STORAGE_CDN_PROVIDER=${cdn.provider} needs STORAGE_CDN_URL (the CDN's public URL)`);
    if (cdn.provider === 'webhook' ? !cdn.apiUrl : !cdn.token)
      problems.push(
        cdn.provider === 'webhook'
          ? 'STORAGE_CDN_PROVIDER=webhook needs STORAGE_CDN_API_URL (where purge requests are sent)'
          : `STORAGE_CDN_PROVIDER=${cdn.provider} needs STORAGE_CDN_TOKEN`,
      );
    if ((cdn.provider === 'cloudflare' || cdn.provider === 'fastly') && !cdn.zone)
      problems.push(`STORAGE_CDN_PROVIDER=${cdn.provider} needs STORAGE_CDN_ZONE (zone or service id)`);
  }
  if (storageBackend === 's3') {
    for (const [name, v] of [
      ['S3_BUCKET', s3.bucket],
      ['S3_ACCESS_KEY_ID', s3.accessKeyId],
      ['S3_SECRET_ACCESS_KEY', s3.secretAccessKey],
    ] as const) {
      if (!v) problems.push(`STORAGE_BACKEND=s3 needs ${name}`);
    }
    if (!/^https?:\/\/[^\s/]+/.test(s3.endpoint)) problems.push('S3_ENDPOINT must be an http(s) URL');
    else if (env === 'production' && s3.endpoint.startsWith('http://'))
      problems.push(
        'S3_ENDPOINT must use https in production (credentials and files would cross the network in clear)',
      );
  }
  const cfg: Config = {
    legacyEnv,
    securityProfile,
    retention: {
      securityEventDays: int(
        'SECURITY_EVENT_RETENTION_DAYS',
        byProfile(90, { enterprise: 365, 'high-risk': 365 }),
        0,
        36_500,
      ),
      archiveSecurityEvents: bool('SECURITY_EVENT_ARCHIVE', strictProfile),
      webhookDeliveryDays: int('WEBHOOK_DELIVERY_RETENTION_DAYS', 30, 0, 36_500),
      auditLogDays: int('AUDIT_LOG_RETENTION_DAYS', 0, 0, 36_500),
      opalavaDecisionDays: int('OPALAVA_DECISION_RETENTION_DAYS', 0, 0, 36_500),
      archiveDir: str('RETENTION_ARCHIVE_DIR', `${str('BACKUP_DIR', './backups').replace(/\/+$/, '')}/archive`),
    },
    env,
    port,
    host: str('HOST', '0.0.0.0'),
    updateCheckUrl: updateCheckUrl === 'off' ? null : updateCheckUrl,
    logLevel: oneOf('LOG_LEVEL', 'info', ['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent'] as const),
    databaseUrl,
    databaseApiUrl,
    databaseSqlUrl,
    dbPoolMax: int('DB_POOL_MAX', 20, 1, 1000),
    authDbPoolMax: int('AUTH_DB_POOL_MAX', 0, 0, 1000),
    sqlCronEnabled: bool('SQL_CRON_ENABLED', true),
    pipelinesEnabled: bool('PIPELINES_ENABLED', true),
    readReplicasEnabled: bool('READ_REPLICAS_ENABLED', true),
    failover: {
      hosts: failoverHosts,
      auto: bool('DATABASE_FAILOVER_AUTO', false),
      afterSeconds: int('DATABASE_FAILOVER_AFTER', 30, 10, 3600),
      maxLagBytes: int('DATABASE_FAILOVER_MAX_LAG', 16 * 1024 * 1024, 0),
      intervalSeconds: int('DATABASE_FAILOVER_INTERVAL', 5, 1, 60),
      stateFile: str(
        'DATABASE_FAILOVER_STATE_FILE',
        `${str('BACKUP_DIR', './backups').replace(/\/+$/, '')}/.bauta-primary.json`,
      ),
    },
    postgresLogs: {
      source: oneOf('POSTGRES_LOG_SOURCE', 'auto', ['off', 'auto', 'sql', 'dir'] as const),
      dir: opt('POSTGRES_LOG_DIR'),
    },
    migrationsDir: opt('MIGRATIONS_DIR'),
    jwtSecret,
    adminRequireMfa: bool('ADMIN_REQUIRE_MFA', env === 'production' || strictProfile),
    adminSessionHours: int('ADMIN_SESSION_HOURS', 12, 1, 24 * 30),
    adminSessionIdleMinutes: int('ADMIN_SESSION_IDLE_MINUTES', 60, 5, 24 * 60),
    adminSso: opt('ADMIN_SSO_ISSUER') || opt('ADMIN_SSO_SAML_METADATA') ? adminSsoFrom() : null,
    jwtSecretIsEphemeral: !jwtSecretRaw,
    jwtSecretPrevious: jwtSecretPrevious && jwtSecretPrevious !== jwtSecretRaw ? jwtSecretPrevious : undefined,
    functionSecretsKey,
    functionSecretsKeyPrevious:
      functionSecretsKeyPrevious !== functionSecretsKey ? functionSecretsKeyPrevious : undefined,
    accessTokenTtlSec: int('ACCESS_TOKEN_TTL', byProfile(3600, { enterprise: 1800, 'high-risk': 900 }), 60, 86_400),
    schemaCheckIntervalSec: int('SCHEMA_CHECK_INTERVAL', 10, 1, 3600),
    refreshTokenTtlSec: int('REFRESH_TOKEN_TTL', 60 * 60 * 24 * 30, 300),
    storageDir: str('STORAGE_DIR', './storage-data'),
    storage: {
      backend: storageBackend === 's3' ? 's3' : 'fs',
      s3,
      maxResumableBytes: int('STORAGE_MAX_RESUMABLE_BYTES', 50 * 1024 ** 3, 1),
      encryption,
      accessLog: bool('STORAGE_ACCESS_LOG', true),
      logRetentionDays: int('STORAGE_LOG_RETENTION_DAYS', 30, 1, 3650),
      downloadRetentionDays: int('STORAGE_DOWNLOAD_RETENTION_DAYS', 90, 1, 3650),
      replica,
      cdn,
      s3Api: bool('STORAGE_S3_API', true),
      lifecycleIntervalSec: int('STORAGE_LIFECYCLE_INTERVAL', 3600, 10, 86_400),
      ffmpegPath: str('FFMPEG_PATH', 'ffmpeg'),
    },
    maxUploadBytes: int('MAX_UPLOAD_BYTES', 50 * 1024 * 1024, 1),
    corsOrigins,
    networkAllowlist,
    shutdownTimeoutSec: int('SHUTDOWN_TIMEOUT', 20, 1, 600),
    auth: {
      siteUrl,
      externalUrl: externalUrl.replace(/\/+$/, ''),
      redirectUrls: list('AUTH_REDIRECT_URLS', []),
      emailConfirm,
      emailEnabled: bool('AUTH_EMAIL_ENABLED', true),
      secureEmailChange: bool('AUTH_SECURE_EMAIL_CHANGE', true),
      anonymousEnabled: bool('AUTH_ANONYMOUS_ENABLED', false),
      manualLinking: bool('AUTH_MANUAL_LINKING', false),
      mailTransport,
      mailFrom: str('MAIL_FROM', 'BautaBase <no-reply@localhost>'),
      otpTtlSec: int('AUTH_OTP_TTL', 3600, 60, 86_400),
      emailRateLimitSec: int('AUTH_EMAIL_RATE_LIMIT', 60, 0, 3600),
      rateLimits: {
        tokenRefresh: int('AUTH_RATE_LIMIT_TOKEN_REFRESH', 150, 0, 1_000_000),
        verify: int('AUTH_RATE_LIMIT_VERIFY', 30, 0, 1_000_000),
        signIn: int('AUTH_RATE_LIMIT_SIGN_IN', 30, 0, 1_000_000),
        anonymous: int('AUTH_RATE_LIMIT_ANONYMOUS', 30, 0, 1_000_000),
        web3: int('AUTH_RATE_LIMIT_WEB3', 30, 0, 1_000_000),
      },
      auditLog: bool('AUTH_AUDIT_LOG', true),
      auditLogRetentionDays: int('AUTH_AUDIT_LOG_RETENTION_DAYS', 90, 0, 3650),
      selfExport: bool('AUTH_SELF_EXPORT', false),
      selfExportIntervalHours: int('AUTH_SELF_EXPORT_INTERVAL_HOURS', 24, 1, 8760),
      accessTokenHook,
      oauth,
      sms,
      phoneConfirm: bool('AUTH_PHONE_CONFIRM', true),
      passkeys,
      thirdPartyIssuers,
      hooks,
      captcha,
      signupEnabled: bool('AUTH_SIGNUP_ENABLED', true),
      password: {
        minLength: int('AUTH_PASSWORD_MIN_LENGTH', 8, 6, 72),
        required: oneOf('AUTH_PASSWORD_REQUIRED_CHARACTERS', 'none', [
          'none',
          'letters_digits',
          'lower_upper_digits',
          'lower_upper_digits_symbols',
        ] as const),
        leakedCheck: bool('AUTH_PASSWORD_LEAKED_CHECK', false),
      },
      otpLength: int('AUTH_OTP_LENGTH', 6, 6, 10),
      sessions: {
        timeboxSec: int('AUTH_SESSION_TIMEBOX', 0, 0, 365 * 86_400),
        inactivitySec: int('AUTH_SESSION_INACTIVITY_TIMEOUT', 0, 0, 365 * 86_400),
        singlePerUser: bool('AUTH_SINGLE_SESSION_PER_USER', false),
      },
      mfa: {
        totpEnabled: bool('AUTH_MFA_TOTP_ENABLED', true),
        maxFactors: int('AUTH_MFA_MAX_FACTORS', 10, 1, 50),
        phoneEnabled: bool('AUTH_MFA_PHONE_ENABLED', false),
      },
      securePasswordChange: bool('AUTH_SECURE_PASSWORD_CHANGE', false),
      notifications: securityNotices,
      devices: {
        tracking: bool('AUTH_DEVICE_TRACKING', true),
        riskSignals,
        riskAction: oneOf('AUTH_SIGNIN_RISK_ACTION', 'none', ['none', 'notify', 'mfa'] as const),
        riskFailures: int('AUTH_SIGNIN_RISK_FAILURES', 3, 1, 1000),
      },
      risk: {
        mode: oneOf('AUTH_RISK_MODE', 'off', ['off', 'monitor', 'enforce'] as const),
        halfLifeSec: int('AUTH_RISK_HALF_LIFE', 86_400, 60, 365 * 86_400),
        weights: riskWeights,
        velocityWindowSec: int('AUTH_RISK_VELOCITY_WINDOW', 600, 0, 86_400),
        mfaThreshold: int('AUTH_RISK_MFA_THRESHOLD', 60, 0, 100),
        sensitiveThreshold: int('AUTH_RISK_SENSITIVE_THRESHOLD', 30, 0, 100),
        sensitiveActions: riskSensitive,
        noFactorAction: oneOf('AUTH_RISK_NO_FACTOR_ACTION', 'allow', ['allow', 'block', 'email_otp'] as const),
        revokeThreshold: int('AUTH_RISK_REVOKE_THRESHOLD', 0, 0, 100),
        containment: riskContainment,
        containmentThreshold: int('AUTH_RISK_CONTAINMENT_THRESHOLD', 80, 1, 100),
        containmentMaxPerHour: int('AUTH_RISK_CONTAINMENT_MAX_PER_HOUR', 10, 1, 10_000),
        lockSec: int('AUTH_RISK_LOCK_DURATION', 86_400, 0, 365 * 86_400),
      },
      oauthServer: {
        enabled: bool('AUTH_OAUTH_SERVER_ENABLED', false),
        authorizationPath: oauthAuthorizationPath,
        dynamicRegistration: bool('AUTH_OAUTH_SERVER_DYNAMIC_REGISTRATION', false),
      },
      saml: samlKeys(
        opt('AUTH_SAML_SP_PRIVATE_KEY'),
        opt('AUTH_SAML_SP_CERTIFICATE'),
        bool('AUTH_SAML_ENABLED', false),
        problems,
      ),
      web3: {
        ethereum: bool('AUTH_WEB3_ETHEREUM_ENABLED', false),
        solana: bool('AUTH_WEB3_SOLANA_ENABLED', false),
      },
    },
    webhooks: {
      allowPrivateNetworks: bool('WEBHOOK_ALLOW_PRIVATE_NETWORKS', false),
    },
    opalava: {
      spoolMaxRows: int('OPALAVA_SPOOL_MAX_ROWS', 50_000, 100, 10_000_000),
      sendSec: int('OPALAVA_SEND_SECONDS', 10, 1, 240),
      pollSec: int('OPALAVA_POLL_SECONDS', 30, 1, 60),
      maxBlocksPerHour: int('OPALAVA_MAX_BLOCKS_PER_HOUR', 20, 0, 100_000),
      maxActionsPerHour: int('OPALAVA_MAX_ACTIONS_PER_HOUR', 20, 0, 100_000),
      rateLimitFloor: int('OPALAVA_RATE_LIMIT_FLOOR', 10, 1, 10_000),
      protectedRanges: list('OPALAVA_PROTECTED_RANGES', []),
      protectPrivate: bool('OPALAVA_PROTECT_PRIVATE_RANGES', true),
      protectedUsers: list('OPALAVA_PROTECTED_USERS', []),
      postureHours: int('OPALAVA_POSTURE_HOURS', 6, 0, 24 * 30),
    },
    studioEnabled: bool(
      'STUDIO_ENABLED',
      env !== 'production' && byProfile(true, { public: false, 'high-risk': false }),
    ),
    databaseRequireTls: bool('DATABASE_REQUIRE_TLS', false),
    databasePasswordFile,
    realtime: {
      maxConnections: int('REALTIME_MAX_CONNECTIONS', 10_000, 1, 1_000_000),
      maxConnectionsPerIp: int('REALTIME_MAX_CONNECTIONS_PER_IP', 50, 1, 100_000),
      maxConnectionsPerUser: int('REALTIME_MAX_CONNECTIONS_PER_USER', 20, 1, 100_000),
      maxSubscriptionsPerConnection: int('REALTIME_MAX_SUBSCRIPTIONS_PER_CONNECTION', 100, 1, 10_000),
      maxChannelsPerConnection: int('REALTIME_MAX_CHANNELS_PER_CONNECTION', 100, 1, 10_000),
      maxBufferBytes: int('REALTIME_MAX_BUFFER_BYTES', 4 * 1024 * 1024, 64 * 1024, 256 * 1024 * 1024),
      privateOnly: bool('REALTIME_PRIVATE_ONLY', false),
      maxEventsPerSecond: int('REALTIME_MAX_EVENTS_PER_SECOND', 25, 1, 10_000),
      maxPresenceEventsPerSecond: int('REALTIME_MAX_PRESENCE_EVENTS_PER_SECOND', 10, 1, 1_000),
      maxPayloadBytes: int('REALTIME_MAX_PAYLOAD_BYTES', 4096, 256, 3 * 1024 * 1024),
    },
    homepageEnabled: bool('HOMEPAGE_ENABLED', true),
    projectName: str('PROJECT_NAME', '').slice(0, 80),
    maintenance: bool('MAINTENANCE_MODE', false),
    supportUrl: (() => {
      const v = str('SUPPORT_URL', '').trim();
      if (!v) return undefined;
      if (!/^(https:\/\/|mailto:)[^\s<>"]+$/.test(v)) problems.push('SUPPORT_URL must be an https:// or mailto: link');
      return v;
    })(),
    stripeApiUrl: str('STRIPE_API_URL', 'https://api.stripe.com').replace(/\/+$/, ''),
    githubApiUrl: str('GITHUB_API_URL', 'https://api.github.com').replace(/\/+$/, ''),
    bigqueryApiUrl: str('BIGQUERY_API_URL', 'https://bigquery.googleapis.com').replace(/\/+$/, ''),
    googleTokenUrl: str('GOOGLE_TOKEN_URL', 'https://oauth2.googleapis.com/token'),
    restartEnabled: bool('SERVER_RESTART_ENABLED', false),
    projectsRegistry: str('BAUTA_PROJECTS_REGISTRY', '/data/deployment/projects.json'),
    apiSchemas,
    apiAggregates: bool('API_AGGREGATES', true),
    dataApi: {
      enabled: bool('API_ENABLED', true),
      maxRows: int('API_MAX_ROWS', 1000, 1, 1_000_000),
      extraSearchPath,
    },
    connect: {
      apiUrl: (() => {
        const v = opt('CONNECT_API_URL')?.trim().replace(/\/+$/, '');
        if (v && !/^https?:\/\/[^\s/<>"]+(\/[^\s<>"]*)?$/.test(v)) {
          problems.push('CONNECT_API_URL must be an http(s) address such as https://api.example.com');
          return undefined;
        }
        return v || undefined;
      })(),
      databaseHost: opt('CONNECT_DATABASE_HOST'),
      databasePort: opt('CONNECT_DATABASE_PORT'),
      poolerUrl: opt('DATABASE_POOLER_URL'),
      poolerMode: oneOf('DATABASE_POOLER_MODE', 'transaction', ['transaction', 'session'] as const),
      sessionPoolerUrl: opt('DATABASE_POOLER_SESSION_URL'),
    },
    ai: {
      apiKey: opt('AI_API_KEY') ?? opt('ANTHROPIC_API_KEY'),
      baseUrl: opt('AI_BASE_URL'),
      model: str('AI_MODEL', 'claude-opus-5-5'),
      effort: oneOf('AI_EFFORT', 'medium', ['low', 'medium', 'high', 'xhigh', 'max'] as const),
      allowData: bool('AI_ALLOW_DATA', false),
      fallbacks: bool('AI_FALLBACKS', true),
      maxToolRounds: int('AI_MAX_TOOL_ROUNDS', 12, 1, 50),
    },
    vaultKey: opt('VAULT_KEY') ?? vaultKeyFrom(jwtSecret),
    pooler: {
      port: opt('POOLER_PORT') ? int('POOLER_PORT', 6543, 0, 65535) : undefined,
      sessionPort: opt('POOLER_SESSION_PORT') ? int('POOLER_SESSION_PORT', 5433, 0, 65535) : undefined,
      host: str('POOLER_HOST', str('HOST', '0.0.0.0')),
      publicHost: opt('POOLER_PUBLIC_HOST'),
      poolSize: int('POOLER_DEFAULT_POOL_SIZE', 15, 1, 1000),
      maxClients: int('POOLER_MAX_CLIENT_CONN', 200, 1, 100_000),
      queryWaitTimeoutSec: int('POOLER_QUERY_WAIT_TIMEOUT', 120, 1, 3600),
      serverIdleTimeoutSec: int('POOLER_SERVER_IDLE_TIMEOUT', 600, 10, 86_400),
      serverLifetimeSec: int('POOLER_SERVER_LIFETIME', 3600, 60, 604_800),
      tlsCert: opt('POOLER_TLS_CERT'),
      tlsKey: opt('POOLER_TLS_KEY'),
      requireTls: bool('POOLER_REQUIRE_TLS', false),
    },
    // The vault key the previous JWT secret gave (only when VAULT_KEY is not set), or VAULT_KEY_PREVIOUS.
    vaultKeyPrevious:
      opt('VAULT_KEY_PREVIOUS') ??
      (!opt('VAULT_KEY') && jwtSecretPrevious && jwtSecretPrevious !== jwtSecretRaw
        ? vaultKeyFrom(jwtSecretPrevious)
        : undefined),
    branches: { max: int('BRANCH_MAX', 10, 0, 100), defaultHours: int('BRANCH_DEFAULT_HOURS', 72, 0, 2160) },
    graphql: { enabled: bool('GRAPHQL_ENABLED', true), introspection: bool('GRAPHQL_INTROSPECTION', true) },
    embeddings: {
      url: opt('EMBEDDINGS_URL'),
      model: str('EMBEDDINGS_MODEL', 'intfloat/multilingual-e5-small'),
      dimensions: int('EMBEDDINGS_DIMENSIONS', 384, 8, 4096),
      batch: int('EMBEDDINGS_BATCH', 32, 1, 256),
      intervalMs: int('EMBEDDINGS_INTERVAL_MS', 2000, 50, 600_000),
      timeoutMs: int('EMBEDDINGS_TIMEOUT_MS', 30_000, 1000, 600_000),
      minSimilarity: num('EMBEDDINGS_MIN_SIMILARITY', 0.8, 0, 1),
    },
    apiKeys: {
      legacyEnabled: bool('API_LEGACY_KEYS_ENABLED', true),
      legacySecretUserTokens: bool('AUTH_LEGACY_SECRET_USER_TOKENS', true),
      scanningSecret: (() => {
        const v = str('SECRET_SCANNING_SECRET', '');
        if (v && v.length < 32) {
          problems.push('SECRET_SCANNING_SECRET must be at least 32 characters');
          return '';
        }
        return v;
      })(),
      revokeLeaked: bool('API_KEYS_REVOKE_LEAKED', false),
    },
    mcp: { enabled: bool('MCP_ENABLED', true), allowWrites: bool('MCP_ALLOW_WRITES', false) },
    advisor: {
      intervalMinutes: int('ADVISOR_INTERVAL_MINUTES', 60, 0, 10_080),
      autoAnalyze: bool('ADVISOR_AUTO_ANALYZE', false),
    },
    images: {
      enabled: bool('IMAGE_TRANSFORMS_ENABLED', true),
      workers: int('IMAGE_WORKERS', 2, 1, 32),
      maxPixels: int('IMAGE_MAX_INPUT_PIXELS', 40_000_000, 1_000_000, 268_402_689),
      maxInputBytes: int('IMAGE_MAX_INPUT_BYTES', 25 * 1024 * 1024, 1024, 200 * 1024 * 1024),
      cacheMaxBytes: int('IMAGE_CACHE_MAX_BYTES', 1024 * 1024 * 1024, 1024 * 1024, 2 ** 50),
    },
    backups,
    auditAnchors,
    observability: {
      logRequests: bool('LOG_REQUESTS', true),
      logIps: bool('LOG_IPS', true),
      logCountryHeader: (() => {
        const v = str('LOG_COUNTRY_HEADER', '').trim().toLowerCase();
        if (v && !/^[a-z0-9-]{1,64}$/.test(v)) {
          problems.push(`LOG_COUNTRY_HEADER must be a header name, such as cf-ipcountry (got "${v}")`);
          return '';
        }
        return v;
      })(),
      logRetentionDays: int('LOG_RETENTION_DAYS', 7, 1, 3650),
      metricsRetentionDays: int('METRICS_RETENTION_DAYS', 90, 1, 3650),
      traceSampleRate: (() => {
        const v = Number(str('TRACE_SAMPLE_RATE', '0.01'));
        if (!(v >= 0 && v <= 1)) problems.push('TRACE_SAMPLE_RATE must be between 0 and 1');
        return v >= 0 && v <= 1 ? v : 0.01;
      })(),
      traceSlowMs: int('TRACE_SLOW_MS', 1000, 1),
      statusPage: bool('STATUS_PAGE', false),
      pagerDutyUrl: str('PAGERDUTY_EVENTS_URL', 'https://events.pagerduty.com/v2/enqueue'),
      drainSettleSeconds: int('LOG_DRAIN_SETTLE_SECONDS', 5, 0, 600),
      otlpTraces: (() => {
        // OTEL_EXPORTER_OTLP_TRACES_ENDPOINT is the full URL; OTEL_EXPORTER_OTLP_ENDPOINT gets /v1/traces.
        const full = str('OTEL_EXPORTER_OTLP_TRACES_ENDPOINT', '').trim();
        const base = str('OTEL_EXPORTER_OTLP_ENDPOINT', '').trim().replace(/\/+$/, '');
        const endpoint = full || (base ? `${base}/v1/traces` : '');
        if (endpoint && !/^https?:\/\/[^\s]+$/.test(endpoint))
          problems.push('OTEL_EXPORTER_OTLP_TRACES_ENDPOINT / OTEL_EXPORTER_OTLP_ENDPOINT must be an http(s) URL');
        const headers: Record<string, string> = {};
        // "key=value,key2=value2", values URL-encoded (the OpenTelemetry format).
        for (const part of (str('OTEL_EXPORTER_OTLP_TRACES_HEADERS', '') || str('OTEL_EXPORTER_OTLP_HEADERS', ''))
          .split(',')
          .map((x) => x.trim())
          .filter(Boolean)) {
          const i = part.indexOf('=');
          const k = part.slice(0, i).trim().toLowerCase();
          if (i < 1 || !/^[a-z0-9-]{1,64}$/.test(k)) {
            problems.push('OTEL_EXPORTER_OTLP_HEADERS must be key=value pairs separated by commas');
            continue;
          }
          try {
            headers[k] = decodeURIComponent(part.slice(i + 1).trim());
          } catch {
            headers[k] = part.slice(i + 1).trim();
          }
        }
        return {
          endpoint: /^https?:\/\//.test(endpoint) ? endpoint : '',
          headers,
          serviceName: str('OTEL_SERVICE_NAME', 'bauta').trim() || 'bauta',
        };
      })(),
    },
    functions: {
      dir: str('FUNCTIONS_DIR', './functions-data'),
      maxConcurrency: int('FUNCTIONS_MAX_CONCURRENCY', 8, 1, 256),
      importHosts: list('FUNCTIONS_IMPORT_HOSTS', ['jsr.io', 'deno.land', 'esm.sh', 'cdn.jsdelivr.net']),
      maxWarm: int('FUNCTIONS_MAX_WARM', 16, 0, 512),
      warmIdleMs: int('FUNCTIONS_WARM_IDLE_SECONDS', 600, 10, 86_400) * 1000,
      schedulerEnabled: bool('FUNCTIONS_SCHEDULER_ENABLED', true),
      defaultOutbound: functionsOutbound,
      cpuMs: int('FUNCTIONS_CPU_MS', 2000, 10, 150_000),
      cpuMsPerMinute: int('FUNCTIONS_CPU_MS_PER_MINUTE', 0, 0, 3_600_000),
      sandbox: {
        mode: (() => {
          const m = str('FUNCTIONS_SANDBOX', 'auto').toLowerCase();
          if (m !== 'auto' && m !== 'bubblewrap' && m !== 'off')
            problems.push('FUNCTIONS_SANDBOX must be auto, bubblewrap or off');
          return (['auto', 'bubblewrap', 'off'].includes(m) ? m : 'auto') as 'auto' | 'bubblewrap' | 'off';
        })(),
        uid: process.env.FUNCTIONS_SANDBOX_UID ? int('FUNCTIONS_SANDBOX_UID', 65534, 1, 4_294_967_294) : null,
        gid: process.env.FUNCTIONS_SANDBOX_GID ? int('FUNCTIONS_SANDBOX_GID', 65534, 1, 4_294_967_294) : null,
        maxOpenFiles: int('FUNCTIONS_MAX_OPEN_FILES', 256, 32, 65_536),
        maxFileSizeMb: int('FUNCTIONS_MAX_FILE_SIZE_MB', 16, 1, 4096),
      },
    },
    sentinel: {
      enabled: bool('SENTINEL_ENABLED', true),
      blockScore: int('SENTINEL_BLOCK_SCORE', 5, 1, 100),
      rateLimitPerMin: int('SENTINEL_RATE_LIMIT_PER_MIN', byProfile(600, { 'high-risk': 300 }), 1),
      identityLimits: {
        perKeyPerMin: int('RATE_LIMIT_PER_KEY', 0, 0, 100_000_000),
        perUserPerMin: int('RATE_LIMIT_PER_USER', 0, 0, 100_000_000),
        groups: (() => {
          try {
            return parseGroupLimits(source.RATE_LIMIT_GROUPS ?? '');
          } catch (e) {
            problems.push((e as Error).message);
            return {};
          }
        })(),
      },
      bruteForceThreshold: int(
        'SENTINEL_BRUTE_FORCE_THRESHOLD',
        byProfile(10, { enterprise: 5, 'high-risk': 5 }),
        1,
        1000,
      ),
      blockSeconds: int('SENTINEL_BLOCK_SECONDS', byProfile(900, { enterprise: 1800, 'high-risk': 3600 }), 1),
      ruleFeedUrl,
      ruleFeedPublicKey,
      ruleFeedIntervalSec: int('SENTINEL_RULE_FEED_INTERVAL', 3600, 60),
      auditIntervalSec: int('SENTINEL_AUDIT_INTERVAL', 900, 30),
      trustProxy,
      proxySecret: (() => {
        const v = (source.TRUST_PROXY_SECRET ?? '').trim();
        if (v && v.length < 24) problems.push('TRUST_PROXY_SECRET must be at least 24 characters');
        return v || null;
      })(),
      inspectBytes: int('SENTINEL_INSPECT_BYTES', 256 * 1024, 4096, 16 * 1024 * 1024),
      largeBodies: str('SENTINEL_LARGE_BODIES', byProfile('inspect', { 'high-risk': 'reject' })) as
        'inspect' | 'reject',
      uploads: {
        checks: str('SENTINEL_UPLOAD_CHECKS', 'block') as 'block' | 'detect' | 'off',
        clamav: str('SENTINEL_CLAMAV', ''),
        clamavTimeoutMs: int('SENTINEL_CLAMAV_TIMEOUT_MS', 30_000, 100, 600_000),
        clamavMaxBytes: int('SENTINEL_CLAMAV_MAX_BYTES', 25 * 1024 * 1024, 1),
        // In production a file is refused while the scan can't run (D-5); elsewhere it is stored as
        // pending, readable only by its owner until a rescan passes.
        clamavOnError: str(
          'SENTINEL_CLAMAV_ON_ERROR',
          env === 'production' ? 'reject' : byProfile('allow', { enterprise: 'reject', 'high-risk': 'reject' }),
        ) as 'allow' | 'reject',
        quarantine: bool('SENTINEL_UPLOAD_QUARANTINE', false),
      },
      massDownloadThreshold: int('SENTINEL_MASS_DOWNLOAD_THRESHOLD', 500, 0),
      massDownloadWindowSec: int('SENTINEL_MASS_DOWNLOAD_WINDOW', 300, 10, 86_400),
      allowlist,
      store: sentinelStore as 'postgres' | 'redis' | 'memory',
      requireSharedStore: bool('SENTINEL_REQUIRE_SHARED_STORE', false),
      redisUrl: opt('REDIS_URL'),
      syncMs: int('SENTINEL_SYNC_MS', 1000, 100, 60_000),
    },
  };

  for (const e of cfg.opalava.protectedRanges) {
    const p = cidrProblem(e);
    if (p) problems.push(`OPALAVA_PROTECTED_RANGES: ${p}`);
  }
  if (!['inspect', 'reject'].includes(cfg.sentinel.largeBodies))
    problems.push('SENTINEL_LARGE_BODIES must be inspect or reject');
  if (!['block', 'detect', 'off'].includes(cfg.sentinel.uploads.checks))
    problems.push('SENTINEL_UPLOAD_CHECKS must be block, detect or off');
  if (!['allow', 'reject'].includes(cfg.sentinel.uploads.clamavOnError))
    problems.push('SENTINEL_CLAMAV_ON_ERROR must be allow or reject');
  const clam = cfg.sentinel.uploads.clamav;
  if (clam && !clam.startsWith('/') && !/^(tcp:\/\/)?(\[[0-9a-f:]+\]|[\w.-]+):\d{1,5}$/i.test(clam))
    problems.push("SENTINEL_CLAMAV must be host:port (e.g. clamav:3310) or the path of clamd's socket");

  if (!['postgres', 'redis', 'memory'].includes(sentinelStore)) {
    problems.push('SENTINEL_STORE must be postgres, redis or memory');
  }
  if (sentinelStore === 'redis' && !cfg.sentinel.redisUrl) {
    problems.push('SENTINEL_STORE=redis needs REDIS_URL (e.g. redis://localhost:6379)');
  }
  if (cfg.sentinel.redisUrl && !/^rediss?:\/\//.test(cfg.sentinel.redisUrl)) {
    problems.push('REDIS_URL must start with redis:// or rediss://');
  }

  if (env === 'production' && !cfg.sentinel.enabled) {
    problems.push('SENTINEL_ENABLED=false is not allowed when NODE_ENV=production');
  }

  if (Boolean(opt('POOLER_TLS_CERT')) !== Boolean(opt('POOLER_TLS_KEY')))
    problems.push('POOLER_TLS_CERT and POOLER_TLS_KEY go together');
  if (opt('POOLER_REQUIRE_TLS') === 'true' && !opt('POOLER_TLS_CERT'))
    problems.push('POOLER_REQUIRE_TLS needs POOLER_TLS_CERT and POOLER_TLS_KEY');
  if (opt('POOLER_PORT') && opt('POOLER_PORT') !== '0' && opt('POOLER_PORT') === opt('POOLER_SESSION_PORT'))
    problems.push('POOLER_PORT and POOLER_SESSION_PORT must differ');
  if (problems.length) throw new ConfigError(problems);
  // Kept so settings changed in Studio can be applied on top of the same environment.
  Object.defineProperty(cfg, 'envSource', { value: source, enumerable: false });
  return cfg;
}

/** The session settings that let BautaBase's database connections read the vault (and, while rotating, its old key). */
export function vaultSettings(cfg: Pick<Config, 'vaultKey' | 'vaultKeyPrevious'>): Record<string, string> {
  return {
    'bauta.vault_key': cfg.vaultKey,
    ...(cfg.vaultKeyPrevious &&
      cfg.vaultKeyPrevious !== cfg.vaultKey && { 'bauta.vault_key_previous': cfg.vaultKeyPrevious }),
  };
}

/**
 * TRUST_PROXY: "false" (default), "true" (every hop), a number of proxy hops, or a comma-separated
 * list of proxy IPs and CIDR ranges ("loopback", "linklocal" and "uniquelocal" are accepted too).
 */
export function parseTrustProxy(raw: string | undefined, problems: string[]): boolean | number | string[] {
  const v = (raw ?? '').trim();
  if (v === '' || v === 'false') return false;
  if (v === 'true') return true;
  if (/^\d+$/.test(v)) {
    const n = Number(v);
    if (n < 1 || n > 10) problems.push(`TRUST_PROXY hops must be between 1 and 10 (got ${v})`);
    return n === 0 ? false : n;
  }
  const items = v
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  for (const it of items) {
    if (['loopback', 'linklocal', 'uniquelocal'].includes(it)) continue;
    const [addr, bits, extra] = it.split('/');
    const fam = isIP(addr);
    const max = fam === 4 ? 32 : 128;
    if (!fam || extra !== undefined || (bits !== undefined && !(/^\d+$/.test(bits) && Number(bits) <= max)))
      problems.push(`TRUST_PROXY: "${it}" is not true, false, a hop count, an IP address or a CIDR range`);
  }
  return items;
}
