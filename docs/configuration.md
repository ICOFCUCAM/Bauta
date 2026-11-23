# Configuration

All configuration is read from environment variables at startup and validated. If anything is invalid, Stopalava prints every problem at once and exits with code 78.

## Core

| Variable           | Default                                       | Description                                                                           |
| ------------------ | --------------------------------------------- | ------------------------------------------------------------------------------------- |
| `NODE_ENV`         | `development`                                 | `development`, `production` or `test`. Production enforces the stricter checks below. |
| `PORT`             | `8000`                                        |                                                                                       |
| `HOST`             | `0.0.0.0`                                     |                                                                                       |
| `LOG_LEVEL`        | `info`                                        | `fatal` `error` `warn` `info` `debug` `trace` `silent`                                |
| `DATABASE_URL`     | `postgres://postgres@127.0.0.1:5432/postgres` | Use a non-superuser owner role in production                                          |
| `DB_POOL_MAX`      | `20`                                          | Maximum database connections per instance                                             |
| `MIGRATIONS_DIR`   | —                                             | Directory of your own `NNNN_name.sql` migrations                                      |
| `CORS_ORIGINS`     | `*`                                           | Comma-separated origins, for example `https://app.example.com`                        |
| `SHUTDOWN_TIMEOUT` | `20`                                          | Seconds to drain before a forced exit                                                 |

## Auth

| Variable               | Default         | Description                                                                      |
| ---------------------- | --------------- | -------------------------------------------------------------------------------- |
| `STOPALAVA_JWT_SECRET` | random per boot | **Required in production.** At least 32 characters; 48 random bytes recommended. |
| `ACCESS_TOKEN_TTL`     | `3600`          | Seconds, 60–86400                                                                |
| `REFRESH_TOKEN_TTL`    | `2592000`       | Seconds                                                                          |

## Storage

| Variable           | Default          | Description                                        |
| ------------------ | ---------------- | -------------------------------------------------- |
| `STORAGE_DIR`      | `./storage-data` | Where object bytes are stored                      |
| `MAX_UPLOAD_BYTES` | `52428800`       | Hard cap per upload. Buckets can set lower limits. |

## Sentinel

| Variable                         | Default | Description                                                                           |
| -------------------------------- | ------- | ------------------------------------------------------------------------------------- |
| `SENTINEL_ENABLED`               | `true`  | Can't be disabled in production                                                       |
| `SENTINEL_BLOCK_SCORE`           | `5`     | Per-request score that rejects. IPs are blocked at 3× this within 10 min.             |
| `SENTINEL_RATE_LIMIT_PER_MIN`    | `600`   | Per IP. `/auth/*` endpoints get a tenth of this (minimum 10).                         |
| `SENTINEL_BRUTE_FORCE_THRESHOLD` | `10`    | Failed logins per account per 15 min before lockout. Per IP the limit is 3×.          |
| `SENTINEL_BLOCK_SECONDS`         | `900`   | Duration of automatic blocks                                                          |
| `SENTINEL_ALLOWLIST`             | —       | Comma-separated IPs that are never limited or blocked                                 |
| `SENTINEL_RULE_FEED_URL`         | —       | HTTPS URL of a signed rule feed                                                       |
| `SENTINEL_RULE_FEED_PUBLIC_KEY`  | —       | Ed25519 public key (PEM; `\n` escapes are accepted). Required when a feed URL is set. |
| `SENTINEL_RULE_FEED_INTERVAL`    | `3600`  | Seconds between feed checks                                                           |
| `SENTINEL_AUDIT_INTERVAL`        | `900`   | Seconds between posture audits                                                        |
| `TRUST_PROXY`                    | `false` | Use `X-Forwarded-For` for client IPs. Enable only behind a proxy you control.         |
