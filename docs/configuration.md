# Configuration

All configuration is read from environment variables at startup and validated. If anything is invalid, Bauta prints every problem at once and exits with code 78.

## Core

| Variable               | Default                                       | Description                                                                                                                                            |
| ---------------------- | --------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `NODE_ENV`             | `development`                                 | `development`, `production` or `test`. Production enforces the stricter checks below.                                                                  |
| `PORT`                 | `8000`                                        |                                                                                                                                                        |
| `HOST`                 | `0.0.0.0`                                     |                                                                                                                                                        |
| `LOG_LEVEL`            | `info`                                        | `fatal` `error` `warn` `info` `debug` `trace` `silent`                                                                                                 |
| `DATABASE_URL`         | `postgres://postgres@127.0.0.1:5432/postgres` | Use a non-superuser owner role in production                                                                                                           |
| `DB_POOL_MAX`          | `20`                                          | Maximum database connections per instance                                                                                                              |
| `SQL_CRON_ENABLED`     | `true`                                        | Run SQL cron jobs (Database → Cron) on this instance                                                                                                   |
| `NETWORK_ALLOWLIST`    | —                                             | Client IPs or CIDR ranges allowed to reach the project (also in Project settings → Network restrictions). Others get 403; `/health` stays open.        |
| `MIGRATIONS_DIR`       | —                                             | Directory of your own `NNNN_name.sql` migrations                                                                                                       |
| `CORS_ORIGINS`         | `*`                                           | Comma-separated origins, for example `https://app.example.com`. `*` is refused in production with the `public`, `enterprise` and `high-risk` profiles. |
| `SECURITY_PROFILE`     | `standard`                                    | `standard`, `public`, `internal`, `enterprise` or `high-risk`: hardened defaults for the kind of project. See [Security profiles](#security-profiles). |
| `DATABASE_REQUIRE_TLS` | `false`                                       | Refuse to start unless the database connection is encrypted. Choose TLS in `DATABASE_URL` (`sslmode=verify-full&sslrootcert=/path/ca.pem`).            |
| `SHUTDOWN_TIMEOUT`     | `20`                                          | Seconds to drain before a forced exit                                                                                                                  |

## Auth

| Variable                                                                      | Default                      | Description                                                                                                                                                                                                         |
| ----------------------------------------------------------------------------- | ---------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `BAUTA_JWT_SECRET`                                                            | random per boot              | **Required in production.** At least 32 characters; 48 random bytes recommended. Also used to derive the key that encrypts MFA secrets.                                                                             |
| `ACCESS_TOKEN_TTL`                                                            | `3600`                       | Seconds, 60–86400                                                                                                                                                                                                   |
| `REFRESH_TOKEN_TTL`                                                           | `2592000`                    | Seconds                                                                                                                                                                                                             |
| `SITE_URL`                                                                    | `http://localhost:3000`      | Your app. The default redirect after email links and OAuth.                                                                                                                                                         |
| `API_EXTERNAL_URL`                                                            | `http://localhost:$PORT`     | Public URL of this server. Used in email links and as the OAuth callback (`$API_EXTERNAL_URL/auth/v1/callback`).                                                                                                    |
| `AUTH_REDIRECT_URLS`                                                          | —                            | Extra allowed redirect targets, comma-separated. A trailing `*` matches by prefix, so end such entries with `/` (e.g. `https://preview.example.com/*`). Deep links like `myapp://callback` are allowed when listed. |
| `AUTH_EMAIL_CONFIRM`                                                          | `false`                      | Require email confirmation before password sign-in. Recommended in production; also makes OAuth account linking by email possible.                                                                                  |
| `AUTH_ANONYMOUS_ENABLED`                                                      | `false`                      | Allow anonymous sign-in                                                                                                                                                                                             |
| `AUTH_SIGNUP_ENABLED`                                                         | `true`                       | Allow new users to sign up. Off: only administrators create users                                                                                                                                                   |
| `AUTH_PASSWORD_MIN_LENGTH`                                                    | `8`                          | Minimum password length (6–72)                                                                                                                                                                                      |
| `AUTH_PASSWORD_REQUIRED_CHARACTERS`                                           | `none`                       | `letters_digits`, `lower_upper_digits` or `lower_upper_digits_symbols`                                                                                                                                              |
| `AUTH_PASSWORD_LEAKED_CHECK`                                                  | `false`                      | Refuse passwords found in known breaches (Have I Been Pwned; only 5 hash characters leave the server; an outage never blocks sign-ups)                                                                              |
| `AUTH_OTP_LENGTH`                                                             | `6`                          | Digits in one-time codes sent by email or SMS (6–10)                                                                                                                                                                |
| `AUTH_SESSION_TIMEBOX`                                                        | `0`                          | Seconds after sign-in when a session ends, however active (0: never)                                                                                                                                                |
| `AUTH_SESSION_INACTIVITY_TIMEOUT`                                             | `0`                          | Seconds without a token refresh after which a session ends (0: never)                                                                                                                                               |
| `AUTH_SINGLE_SESSION_PER_USER`                                                | `false`                      | Signing in ends the user's other sessions                                                                                                                                                                           |
| `AUTH_MFA_TOTP_ENABLED`                                                       | `true`                       | Allow new authenticator-app (TOTP) enrolments; verified factors keep working                                                                                                                                        |
| `AUTH_MFA_MAX_FACTORS`                                                        | `10`                         | Factors per user (1–50)                                                                                                                                                                                             |
| `AUTH_<PROVIDER>_ENABLED`                                                     | `true`                       | Switch a configured sign-in provider off without removing its keys                                                                                                                                                  |
| `SETTINGS_EDITABLE`                                                           | `true`                       | `false`: settings can't be changed from Studio or the admin API; the environment is the only source                                                                                                                 |
| `SMTP_URL`                                                                    | —                            | `smtp(s)://user:pass@host:port`. Without it, emails are written to the log (development). Required in production when `AUTH_EMAIL_CONFIRM=true`.                                                                    |
| `MAIL_FROM`                                                                   | `Bauta <no-reply@localhost>` | Sender address                                                                                                                                                                                                      |
| `AUTH_OTP_TTL`                                                                | `3600`                       | Lifetime of email links and codes, in seconds                                                                                                                                                                       |
| `AUTH_EMAIL_RATE_LIMIT`                                                       | `60`                         | Minimum seconds between emails of the same kind to one user                                                                                                                                                         |
| `SMS_PROVIDER`                                                                | `none`                       | Phone sign-in: `twilio`, `vonage`, `webhook`, `log` (development) or `none`. Provider settings: [phone-and-passkeys.md](phone-and-passkeys.md).                                                                     |
| `SMS_TEMPLATE`                                                                | `Your code is {code}`        | SMS text                                                                                                                                                                                                            |
| `AUTH_PHONE_CONFIRM`                                                          | `true`                       | Confirm phone + password sign-ups by SMS before password sign-in works                                                                                                                                              |
| `AUTH_SMS_OTP_TTL`                                                            | `300`                        | Lifetime of SMS codes, in seconds                                                                                                                                                                                   |
| `AUTH_SMS_RATE_LIMIT`                                                         | `60`                         | Minimum seconds between codes to one number                                                                                                                                                                         |
| `AUTH_SMS_ALLOWED_COUNTRIES`                                                  | any                          | Country calling codes SMS may go to, e.g. `1,44,49`. Recommended against SMS pumping.                                                                                                                               |
| `AUTH_SMS_MAX_PER_IP_HOUR`                                                    | `10`                         | SMS per IP per hour                                                                                                                                                                                                 |
| `AUTH_SMS_MAX_PER_HOUR`                                                       | `200`                        | SMS per hour in total: a ceiling on your SMS bill during an attack                                                                                                                                                  |
| `AUTH_PASSKEY_RP_ID`                                                          | `SITE_URL` host              | Domain passkeys are bound to                                                                                                                                                                                        |
| `AUTH_PASSKEY_RP_NAME`                                                        | `SITE_URL` host              | Name shown in passkey prompts                                                                                                                                                                                       |
| `AUTH_PASSKEY_ORIGINS`                                                        | `SITE_URL` origin            | Comma-separated origins allowed to use passkeys (https, or http://localhost)                                                                                                                                        |
| `AUTH_HOOK_CUSTOM_ACCESS_TOKEN`                                               | —                            | `schema.function` that can add claims to access tokens                                                                                                                                                              |
| `AUTH_HOOK_BEFORE_USER_CREATED`                                               | —                            | `schema.function` or an `https://` URL called before an account is created (sign-up, code sign-up, OAuth). It can reject.                                                                                           |
| `AUTH_HOOK_BEFORE_USER_LOGIN`                                                 | —                            | Called after credentials check out and before a session starts. It can reject.                                                                                                                                      |
| `AUTH_HOOK_SEND_EMAIL`                                                        | —                            | Deliver auth emails yourself instead of over SMTP                                                                                                                                                                   |
| `AUTH_HOOK_SECRET`                                                            | —                            | Required (24+ characters) for HTTP hooks: requests are signed with it like Standard Webhooks                                                                                                                        |
| `AUTH_CAPTCHA_PROVIDER` / `AUTH_CAPTCHA_SECRET`                               | —                            | `hcaptcha` or `turnstile`, and its secret key. Sign-up, password sign-in, recovery and one-time-code requests then need a solved CAPTCHA.                                                                           |
| `AUTH_CAPTCHA_VERIFY_URL`                                                     | the provider's               | Verification endpoint override                                                                                                                                                                                      |
| `AUTH_THIRD_PARTY_ISSUERS`                                                    | —                            | Trust access tokens from Clerk, Auth0, Firebase and others: a JSON array of `{"issuer", "jwks_url", "audience"?}`. Their users are always `authenticated`.                                                          |
| `AUTH_<PROVIDER>_CLIENT_ID` / `AUTH_<PROVIDER>_SECRET`                        | —                            | Enable a login provider: `APPLE`, `AZURE`, `DISCORD`, `GITHUB`, `GITLAB`, `GOOGLE`, `LINKEDIN`, `SLACK`. Apple and Microsoft have extra settings: see [login-providers.md](login-providers.md).                     |
| `AUTH_<PROVIDER>_EXTRA_CLIENT_IDS`                                            | —                            | More client ids accepted in ID tokens for native sign-in (iOS and Android app ids)                                                                                                                                  |
| `AUTH_<PROVIDER>_ISSUER`                                                      | provider default             | OpenID Connect issuer override (e.g. self-hosted GitLab)                                                                                                                                                            |
| `AUTH_OIDC_PROVIDERS`                                                         | —                            | Custom OpenID Connect providers, e.g. `keycloak,okta`, each configured with `AUTH_OIDC_<NAME>_ISSUER`, `_CLIENT_ID`, `_SECRET`, `_NAME`, `_SCOPES`                                                                  |
| `AUTH_<PROVIDER>_AUTHORIZE_URL`, `_TOKEN_URL`, `_USERINFO_URL`, `_EMAILS_URL` | provider defaults            | Endpoint overrides (e.g. GitHub Enterprise)                                                                                                                                                                         |

## Storage

| Variable                                                                                                                         | Default          | Description                                                                                                                                                                 |
| -------------------------------------------------------------------------------------------------------------------------------- | ---------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `STORAGE_BACKEND`                                                                                                                | `fs`             | Where file contents are kept: `fs` (the local disk, `STORAGE_DIR`) or `s3` (an S3-compatible bucket; see [Files in S3](#files-in-an-s3-compatible-bucket))                  |
| `STORAGE_DIR`                                                                                                                    | `./storage-data` | With `fs`: where file contents are stored. With `s3`: only the image-resizing cache                                                                                         |
| `MAX_UPLOAD_BYTES`                                                                                                               | `52428800`       | Hard cap per upload. Buckets can set lower limits.                                                                                                                          |
| `S3_ENDPOINT`                                                                                                                    | —                | Required with `s3`, e.g. `https://s3.eu-west-1.amazonaws.com`. Must be `https` in production                                                                                |
| `S3_REGION`                                                                                                                      | `us-east-1`      | The bucket's region (`auto` for Cloudflare R2)                                                                                                                              |
| `S3_BUCKET`                                                                                                                      | —                | Required with `s3`. The bucket must exist                                                                                                                                   |
| `S3_ACCESS_KEY_ID`                                                                                                               | —                | Required with `s3`                                                                                                                                                          |
| `S3_SECRET_ACCESS_KEY`                                                                                                           | —                | Required with `s3`                                                                                                                                                          |
| `S3_FORCE_PATH_STYLE`                                                                                                            | `false`          | `true` for `https://endpoint/bucket/key` URLs, which most self-hosted services need                                                                                         |
| `S3_PREFIX`                                                                                                                      | —                | A folder inside the bucket, e.g. `bauta/`, to share a bucket                                                                                                                |
| `S3_SSE`, `S3_SSE_KMS_KEY_ID`                                                                                                    | —                | Ask the bucket to encrypt what it stores: `AES256` or `aws:kms` (with a KMS key id or ARN)                                                                                  |
| `STORAGE_MAX_RESUMABLE_BYTES`                                                                                                    | 50 GB            | Largest file accepted through resumable (TUS) and S3 multipart uploads                                                                                                      |
| `STORAGE_ENCRYPTION_KEYS`                                                                                                        | —                | Encryption by Bauta: `id:base64key,…` (32 random bytes each); the first encrypts new files, the others still decrypt. See [storage.md](storage.md#encryption)               |
| `STORAGE_KMS_KEY_ID`, `STORAGE_KMS_REGION`, `STORAGE_KMS_ENDPOINT`, `STORAGE_KMS_ACCESS_KEY_ID`, `STORAGE_KMS_SECRET_ACCESS_KEY` | —                | Wrap file keys with AWS KMS instead of (or as well as) local keys                                                                                                           |
| `STORAGE_ENCRYPT_ALL`                                                                                                            | `false`          | Encrypt new files in every bucket, not only buckets marked `encrypted`                                                                                                      |
| `STORAGE_ACCESS_LOG`                                                                                                             | `true`           | Log every storage request (Storage → Logs, analytics)                                                                                                                       |
| `STORAGE_LOG_RETENTION_DAYS`                                                                                                     | `30`             | How long storage request logs are kept                                                                                                                                      |
| `STORAGE_LIFECYCLE_INTERVAL`                                                                                                     | `3600`           | Seconds between lifecycle rule runs                                                                                                                                         |
| `STORAGE_REPLICA_BACKEND`                                                                                                        | —                | `s3` (with `STORAGE_REPLICA_S3_ENDPOINT`, `_REGION`, `_BUCKET`, `_ACCESS_KEY_ID`, `_SECRET_ACCESS_KEY`, `_PREFIX`) or `fs` (with `STORAGE_REPLICA_DIR`)                     |
| `STORAGE_CDN_URL`                                                                                                                | —                | The CDN's public address in front of `/storage/v1`                                                                                                                          |
| `STORAGE_CDN_PROVIDER`                                                                                                           | `none`           | `cloudflare`, `fastly`, `bunny` or `webhook`, to purge changed files; with `STORAGE_CDN_ZONE`, `STORAGE_CDN_TOKEN`, `STORAGE_CDN_API_URL`. See [storage.md](storage.md#cdn) |
| `STORAGE_S3_API`                                                                                                                 | `true`           | Serve the S3-compatible API at `/storage/v1/s3`                                                                                                                             |
| `FFMPEG_PATH`                                                                                                                    | `ffmpeg`         | ffmpeg for video thumbnails and media metadata (`ffprobe` is expected next to it)                                                                                           |

Everything else about buckets, uploads, versions, retention, quotas, lifecycle rules, the S3 API and imports is in [storage.md](storage.md).

### Files in an S3-compatible bucket

File names, owners, sizes, checksums and access policies always stay in PostgreSQL. Only the contents move to the bucket, stored as `<prefix><bucket>/<file id>`, so nothing a user chooses becomes part of a key.

| Service                                    | Settings                                                                                        |
| ------------------------------------------ | ----------------------------------------------------------------------------------------------- |
| AWS S3                                     | `S3_ENDPOINT=https://s3.<region>.amazonaws.com`, `S3_REGION=<region>`                           |
| Cloudflare R2                              | `S3_ENDPOINT=https://<account id>.r2.cloudflarestorage.com`, `S3_REGION=auto`                   |
| Backblaze B2                               | `S3_ENDPOINT=https://s3.<region>.backblazeb2.com`, `S3_REGION=<region>`                         |
| Wasabi                                     | `S3_ENDPOINT=https://s3.<region>.wasabisys.com`, `S3_REGION=<region>`                           |
| Self-hosted (Garage, SeaweedFS, Ceph RGW…) | Its S3 URL, `S3_FORCE_PATH_STYLE=true`, and the region it is configured with (Garage: `garage`) |

The access key needs to read, write, list and delete objects in the bucket (under the prefix, if you set one); nothing else. The server checks the bucket when it starts, and refuses to start with a clear message when it can't use it. `bauta doctor` and `node dist/index.js check` report it too.

**Moving existing files** from the disk to a bucket (or back):

```bash
node dist/index.js copy-storage fs s3
```

It copies every file listed in the database (current files and previous versions), checks each against the SHA-256 recorded at upload (before and after copying), skips files already copied, and never changes the source. Run it, set `STORAGE_BACKEND=s3`, restart, and run it once more to pick up files uploaded in between. It exits with an error, listing them, if any file is missing or damaged.

**Backups** include the bucket's files, streamed into the backup's `storage.tar`, so a backup is complete even if the bucket is lost. An in-place restore puts the bucket back exactly as it was in the backup: missing files are uploaded and files added since are deleted (the safety backup taken first keeps them). A restore into a new database writes the files to a new local folder; to use them from a bucket, run `copy-storage fs s3` with `STORAGE_DIR` pointing at that folder and a new `S3_PREFIX`.

## REST API

| Variable         | Default  | Meaning                                                                                             |
| ---------------- | -------- | --------------------------------------------------------------------------------------------------- |
| `API_SCHEMAS`    | `public` | Schemas the REST API exposes, comma-separated; the first is the default, others by `Accept-Profile` |
| `API_AGGREGATES` | `true`   | `count()`, `sum()`, `avg()`, `min()`, `max()` in `select`                                           |

## AI, MCP, GraphQL, branches, vault

| Variable                | Default             | Meaning                                                                             |
| ----------------------- | ------------------- | ----------------------------------------------------------------------------------- |
| `AI_API_KEY`            |                     | Anthropic API key for the assistant (or `ANTHROPIC_API_KEY`); without it, AI is off |
| `AI_MODEL`              | `claude-opus-5-5`   | The assistant's model                                                               |
| `AI_EFFORT`             | `medium`            | `low` to `max`                                                                      |
| `AI_ALLOW_DATA`         | `false`             | Let the assistant see row values (otherwise schema, plans and counts only)          |
| `AI_FALLBACKS`          | `true`              | Retry declined requests on a fallback model                                         |
| `AI_MAX_TOOL_ROUNDS`    | `12`                | Tool calls per answer                                                               |
| `AI_BASE_URL`           |                     | Another Messages API endpoint                                                       |
| `MCP_ENABLED`           | `true`              | The MCP server at `/mcp`                                                            |
| `MCP_ALLOW_WRITES`      | `false`             | Let MCP agents change the database (with a `sql:write` token)                       |
| `GRAPHQL_ENABLED`       | `true`              | The GraphQL API at `/graphql/v1`                                                    |
| `GRAPHQL_INTROSPECTION` | `true`              | Allow GraphQL introspection                                                         |
| `BRANCH_MAX`            | `10`                | Branches at once                                                                    |
| `BRANCH_DEFAULT_HOURS`  | `72`                | Branch lifetime (`0`: never expire)                                                 |
| `VAULT_KEY`             | from the JWT secret | The vault's encryption key: set it, and back it up                                  |

## Database advisor and Connect

| Variable                      | Default               | Meaning                                                                                                                                   |
| ----------------------------- | --------------------- | ----------------------------------------------------------------------------------------------------------------------------------------- |
| `ADVISOR_INTERVAL_MINUTES`    | `60`                  | How often the advisor's autopilot checks the database (`0`: only when asked)                                                              |
| `ADVISOR_AUTO_ANALYZE`        | `false`               | Let the autopilot `ANALYZE` tables that have never been analyzed                                                                          |
| `CONNECT_API_URL`             | request's URL         | The API address Studio's Connect page shows                                                                                               |
| `CONNECT_DATABASE_HOST`       | `DATABASE_URL`'s host | The database host apps should use (when Bauta reaches it by an internal name)                                                             |
| `CONNECT_DATABASE_PORT`       | `DATABASE_URL`'s port | Its port                                                                                                                                  |
| `DATABASE_POOLER_URL`         |                       | A connection pooler (PgBouncer...) in front of PostgreSQL, shown on the Connect page                                                      |
| `DATABASE_POOLER_MODE`        | `transaction`         | `transaction` or `session`                                                                                                                |
| `DATABASE_POOLER_SESSION_URL` | —                     | A second pooler address in session mode (e.g. PgBouncer on another port). Connect then offers direct, transaction and session connections |

## Observability

| Variable                   | Default                   | Description                                                             |
| -------------------------- | ------------------------- | ----------------------------------------------------------------------- |
| `LOG_REQUESTS`             | `true`                    | Log every request in the unified log (statistics are kept either way)   |
| `LOG_IPS`                  | `true`                    | Record IP addresses in the log                                          |
| `LOG_RETENTION_DAYS`       | `7`                       | How long log entries and traces are kept                                |
| `METRICS_RETENTION_DAYS`   | `90`                      | How long request statistics and metric samples are kept                 |
| `TRACE_SAMPLE_RATE`        | `0.01`                    | Fraction (0–1) of ordinary requests whose trace is stored               |
| `TRACE_SLOW_MS`            | `1000`                    | Requests at least this slow have their trace stored                     |
| `STATUS_PAGE`              | `false`                   | Serve a public status page at `/status` and `/status.json`              |
| `PAGERDUTY_EVENTS_URL`     | PagerDuty's Events API v2 | Where PagerDuty alert channels send events                              |
| `LOG_DRAIN_SETTLE_SECONDS` | `5`                       | Log drains send entries once they are this old                          |
| `POSTGRES_LOG_SOURCE`      | `auto`                    | Where PostgreSQL's server log is read from: `auto`, `dir`, `sql`, `off` |
| `POSTGRES_LOG_DIR`         |                           | PostgreSQL's log directory, when shared with Bauta                      |

See [observability.md](observability.md).

## Studio

| Variable           | Default                                        | Description                                                                                                                                                           |
| ------------------ | ---------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `STUDIO_ENABLED`   | `true`, but `false` when `NODE_ENV=production` | Serve the admin dashboard at `/studio`. If you enable it in production, put it behind a VPN, SSO proxy or IP allow-list.                                              |
| `HOMEPAGE_ENABLED` | `true`                                         | Serve the product homepage at `/` (static files from `site/`; links to Studio and the status page appear only when those are on). Set `false` to answer `/` with 404. |

## Image transformations

| Variable                   | Default    | Description                                                                |
| -------------------------- | ---------- | -------------------------------------------------------------------------- |
| `IMAGE_TRANSFORMS_ENABLED` | `true`     | Serve `/storage/v1/render/image/...`                                       |
| `IMAGE_WORKERS`            | `2`        | Separate processes that decode images (crash isolation and parallelism)    |
| `IMAGE_MAX_INPUT_PIXELS`   | `40000000` | Largest source image in pixels (width × height). Decompression-bomb guard. |
| `IMAGE_MAX_INPUT_BYTES`    | `26214400` | Largest source file that can be transformed (25 MB)                        |

## Edge Functions

| Variable                                           | Default                                                         | Description                                                                                                                                                           |
| -------------------------------------------------- | --------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `BACKUP_ENABLED`                                   | `true`                                                          | Scheduled backups and the backup API. See [backups.md](backups.md).                                                                                                   |
| `BACKUP_SCHEDULE`                                  | `@daily`                                                        | Cron (UTC) for backups, or `off`                                                                                                                                      |
| `BACKUP_DIR`                                       | `./backups`                                                     | Where backups go: another disk or a network volume, shared by all servers                                                                                             |
| `BACKUP_RETENTION_COUNT` / `BACKUP_RETENTION_DAYS` | `7` / `30`                                                      | How many backups to keep, and for how long                                                                                                                            |
| `BACKUP_VERIFY`                                    | `true`                                                          | Test-restore every backup into a temporary database                                                                                                                   |
| `BACKUP_ENCRYPTION_KEY`                            | —                                                               | Passphrase (16+ characters) for AES-256-GCM encryption of backups. Keep a copy: without it, backups can’t be restored.                                                |
| `PG_BIN_DIR`                                       | on `PATH`                                                       | Folder with `pg_dump` and `pg_restore` (at least your server’s version)                                                                                               |
| `PITR_ENABLED`                                     | `false`                                                         | Point-in-time recovery: stream WAL and take base backups. The role needs `REPLICATION`. See [backups.md](backups.md#point-in-time-recovery).                          |
| `PITR_REPLICATION_URL`                             | `DATABASE_URL`                                                  | Connection for `pg_receivewal` and `pg_basebackup`                                                                                                                    |
| `PITR_SLOT`                                        | `bauta_pitr`                                                    | Replication slot name                                                                                                                                                 |
| `PITR_BASE_SCHEDULE`                               | `@weekly`                                                       | Cron (UTC) for base backups                                                                                                                                           |
| `PITR_RETENTION_DAYS`                              | `7`                                                             | How far back recovery must be possible                                                                                                                                |
| `ADMIN_REQUIRE_MFA`                                | `true` in production                                            | Owners and admins must use two-factor authentication to sign in to Studio. See [access.md](access.md).                                                                |
| `BAUTA_RELEASE`                                    | the version                                                     | The deployed release (image tag), reported by `/health` so upgrades know when it is running. Set by `deploy init`.                                                    |
| `FUNCTIONS_DIR`                                    | `./functions-data`                                              | Function code and the Deno module cache (`/data/functions` in Docker)                                                                                                 |
| `FUNCTIONS_MAX_CONCURRENCY`                        | `8`                                                             | Simultaneous invocations per server. Excess requests queue, up to 4× this, and then get 503.                                                                          |
| `FUNCTIONS_MAX_WARM`                               | `16`                                                            | Pre-started function processes kept ready per server, across all functions (see `warm_instances`)                                                                     |
| `FUNCTIONS_WARM_IDLE_SECONDS`                      | `600`                                                           | Stop keeping a function warm after this long without calls                                                                                                            |
| `FUNCTIONS_SCHEDULER_ENABLED`                      | `true`                                                          | Run scheduled functions on this server. Safe on every server: each run is claimed by exactly one.                                                                     |
| `FUNCTIONS_IMPORT_HOSTS`                           | `jsr.io,deno.land,esm.sh,cdn.jsdelivr.net`                      | Hosts functions may import modules from at deploy time (`npm:` is always allowed)                                                                                     |
| `FUNCTIONS_DEFAULT_OUTBOUND`                       | `none` in production or with a non-standard profile, else `any` | What a function without `allowed_hosts` may call. `none`: only this project's own API. `any` is refused in production with the `enterprise` and `high-risk` profiles. |
| `DENO_PATH`                                        | bundled                                                         | Use a specific Deno binary instead of the one from the `deno` npm package                                                                                             |

`WEBHOOK_ALLOW_PRIVATE_NETWORKS` also applies to functions' outbound requests.

## Realtime

| Variable                                    | Default   | Description                                                                                     |
| ------------------------------------------- | --------- | ----------------------------------------------------------------------------------------------- |
| `REALTIME_MAX_CONNECTIONS`                  | `10000`   | Connections per server                                                                          |
| `REALTIME_MAX_CONNECTIONS_PER_IP`           | `50`      | Per address (allowlisted addresses are exempt)                                                  |
| `REALTIME_MAX_CONNECTIONS_PER_USER`         | `20`      | Per signed-in user                                                                              |
| `REALTIME_MAX_CHANNELS_PER_CONNECTION`      | `100`     | Broadcast and Presence channels one connection may join                                         |
| `REALTIME_MAX_SUBSCRIPTIONS_PER_CONNECTION` | `100`     | Table change subscriptions per connection                                                       |
| `REALTIME_MAX_BUFFER_BYTES`                 | `4194304` | Data waiting for one client before messages to it are dropped; at twice this it is disconnected |

## Retention

| Variable                          | Default                                     | Description                                                                                     |
| --------------------------------- | ------------------------------------------- | ----------------------------------------------------------------------------------------------- |
| `SECURITY_EVENT_RETENTION_DAYS`   | `90` (`365` with `enterprise`, `high-risk`) | Days to keep Sentinel's security events; `0` keeps them forever                                 |
| `SECURITY_EVENT_ARCHIVE`          | `true` with `enterprise`, `high-risk`       | Write security events to a gzip JSON-lines archive before deleting them                         |
| `WEBHOOK_DELIVERY_RETENTION_DAYS` | `30`                                        | Days to keep finished webhook deliveries (pending ones are always kept); `0` keeps them forever |
| `RETENTION_ARCHIVE_DIR`           | `$BACKUP_DIR/archive`                       | Where archives are written                                                                      |

Retention runs a minute after start and then hourly, deleting in batches. The audit log is append-only and is never pruned.

## Webhooks

| Variable                         | Default | Description                                                                                                       |
| -------------------------------- | ------- | ----------------------------------------------------------------------------------------------------------------- |
| `WEBHOOK_ALLOW_PRIVATE_NETWORKS` | `false` | Let webhooks call private and internal addresses. This disables SSRF protection, and the security audit flags it. |

## Sentinel

| Variable                         | Default    | Description                                                                                             |
| -------------------------------- | ---------- | ------------------------------------------------------------------------------------------------------- |
| `SENTINEL_ENABLED`               | `true`     | Can't be disabled in production                                                                         |
| `SENTINEL_BLOCK_SCORE`           | `5`        | Per-request score that rejects. IPs are blocked at 3× this within 10 min.                               |
| `SENTINEL_RATE_LIMIT_PER_MIN`    | `600`      | Per IP. `/auth/*` endpoints get a tenth of this (minimum 10).                                           |
| `SENTINEL_BRUTE_FORCE_THRESHOLD` | `10`       | Failed logins per account per 15 min before lockout. Per IP the limit is 3×.                            |
| `SENTINEL_BLOCK_SECONDS`         | `900`      | Duration of automatic blocks                                                                            |
| `SENTINEL_ALLOWLIST`             | —          | Comma-separated IPs that are never limited or blocked                                                   |
| `SENTINEL_STORE`                 | `postgres` | Where Sentinel’s counters are shared between servers: `postgres`, `redis` or `memory` (one server only) |
| `REDIS_URL`                      | —          | `redis://` or `rediss://` URL, for `SENTINEL_STORE=redis`. The server won’t start if it can’t reach it. |
| `SENTINEL_SYNC_MS`               | `1000`     | How often each server shares its counts (100 to 60,000 ms)                                              |
| `SENTINEL_RULE_FEED_URL`         | —          | HTTPS URL of a signed rule feed                                                                         |
| `SENTINEL_RULE_FEED_PUBLIC_KEY`  | —          | Ed25519 public key (PEM; `\n` escapes are accepted). Required when a feed URL is set.                   |
| `SENTINEL_RULE_FEED_INTERVAL`    | `3600`     | Seconds between feed checks                                                                             |
| `SENTINEL_AUDIT_INTERVAL`        | `900`      | Seconds between posture audits                                                                          |
| `TRUST_PROXY`                    | `false`    | Use `X-Forwarded-For` for client IPs. Enable only behind a proxy you control.                           |

## Security profiles

`SECURITY_PROFILE` picks hardened defaults for the kind of project. A setting you give explicitly always wins, except that in production the `enterprise` and `high-risk` profiles refuse the weakest choices and the server won't start.

| Setting                               | `standard`           | `public`      | `internal`    | `enterprise`            | `high-risk`             |
| ------------------------------------- | -------------------- | ------------- | ------------- | ----------------------- | ----------------------- |
| `CORS_ORIGINS=*` in production        | allowed              | refused       | allowed       | refused                 | refused                 |
| `FUNCTIONS_DEFAULT_OUTBOUND`          | `none` in production | `none`        | `none`        | `none`, `any` refused   | `none`, `any` refused   |
| `ADMIN_REQUIRE_MFA`                   | in production        | in production | in production | always, `false` refused | always, `false` refused |
| `ACCESS_TOKEN_TTL`                    | 3600                 | 3600          | 3600          | 1800                    | 900, at most 900        |
| `STUDIO_ENABLED` (outside production) | on                   | off           | on            | on                      | off                     |
| `SENTINEL_BRUTE_FORCE_THRESHOLD`      | 10                   | 10            | 10            | 5                       | 5                       |
| `SENTINEL_BLOCK_SECONDS`              | 900                  | 900           | 900           | 1800                    | 3600                    |
| `SENTINEL_RATE_LIMIT_PER_MIN`         | 600                  | 600           | 600           | 600                     | 300                     |
| Security event retention, archived    | 90 days, no          | 90 days, no   | 90 days, no   | 365 days, yes           | 365 days, yes           |

Approve the running security settings as a baseline (Studio → Security → Configuration, or `POST /admin/v1/security/configuration/approve`) and the posture audit reports any later change as drift.

## Settings from Studio

Most authentication, API, Storage, Realtime, log and AI settings can be changed while Bauta runs: in Studio under **Authentication → Settings** and **Settings → Project settings**, or with `PATCH /admin/v1/settings` (`security:write`). Each one is an environment variable from this page:

- A value saved there replaces the environment variable on every server within a second; **Reset** (or `null` in the API) returns it to the environment value or the default.
- Changes are checked together with the rest of the configuration before they are stored, so a combination the server would refuse to start with (for example `SMS_PROVIDER=twilio` without Twilio credentials) is refused.
- Secrets (SMTP URL, provider secrets, CAPTCHA and hook secrets, the AI key) are encrypted (AES-256-GCM, a key derived from `VAULT_KEY`) in `bauta.settings` and never returned. Keep `VAULT_KEY` (or `BAUTA_JWT_SECRET`) stable, or stored secrets can't be read and the environment values are used instead.
- A few settings are read once at start-up (`API_SCHEMAS`, `API_AGGREGATES`, `MAX_UPLOAD_BYTES`, `STORAGE_S3_API`, `IMAGE_TRANSFORMS_ENABLED`, `REALTIME_MAX_BUFFER_BYTES`, `ACCESS_TOKEN_TTL`, `AI_API_KEY`): they are stored at once, marked "Restart pending", and take effect when the servers restart.
- Every change is in the audit log (`settings.update`), with values except secrets.
- **Send test email** (`POST /admin/v1/settings/test-email`) checks the SMTP server and credentials in effect.

Set `SETTINGS_EDITABLE=false` where the environment (for example a GitOps repository) must stay the only source of configuration.
