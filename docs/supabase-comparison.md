# Stopalava compared with Supabase

This page compares Stopalava with Supabase's open-source stack, feature by feature. It also lists, plainly, what Stopalava doesn't do yet.

✅ supported · 🟡 partial · ❌ not yet · ➕ Stopalava-only

## Database API (PostgREST equivalent)

| Feature                                                                                                                                          | Stopalava                                                      |
| ------------------------------------------------------------------------------------------------------------------------------------------------ | -------------------------------------------------------------- |
| CRUD, filters, `or`/`and`/`not`, ordering, paging, counts, upsert, single-object responses                                                       | ✅                                                             |
| Resource embedding through foreign keys (many-to-one, one-to-many, many-to-many), nested, with `!inner`, hints, and embedded filters/order/limit | ✅                                                             |
| JSON paths (`col->a->>b`) in select, filters and order; casts                                                                                    | ✅                                                             |
| RPC (SQL functions)                                                                                                                              | ✅                                                             |
| Embedding in mutation responses (`return=representation`)                                                                                        | ✅                                                             |
| Generated TypeScript types                                                                                                                       | ✅ `npm run gen:types`                                         |
| OpenAPI description                                                                                                                              | ✅ platform API at `/openapi.json`, your schema at `/rest/v1/` |
| Aggregate functions in select (`count()`, `sum()`), CSV output, `Range` request header, schema switching (`Accept-Profile`)                      | ❌                                                             |
| Refuses `PATCH`/`DELETE` without a filter                                                                                                        | ➕                                                             |

## Auth (GoTrue equivalent)

| Feature                                                                                                     | Stopalava                                                       |
| ----------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------- |
| Email + password, refresh tokens, sign out (local, global, others)                                          | ✅                                                              |
| Email confirmation, password recovery, magic links and email OTP codes, invites, email change, resend       | ✅                                                              |
| Anonymous sign-in and conversion to a permanent account                                                     | ✅                                                              |
| OAuth: Apple, Microsoft (Azure), Google, GitHub, GitLab, Discord, Slack, LinkedIn (implicit and PKCE flows) | ✅ [docs/login-providers.md](login-providers.md)                |
| Any OpenID Connect provider (Keycloak, Okta, Auth0, Zitadel…) through discovery                             | ✅ (Supabase: Keycloak and WorkOS only)                         |
| Native sign-in with an ID token (`signInWithIdToken`)                                                       | ✅ plus single-use tokens                                       |
| Apple client secret generated and renewed automatically from the signing key                                | ➕                                                              |
| Microsoft "nOAuth" protection (work-account emails trusted only with `xms_edov`)                            | ➕                                                              |
| OAuth: Facebook, X/Twitter, Twitch, Spotify, Zoom, Notion, Figma, Bitbucket, Kakao, WorkOS                  | ❌ (those that support OpenID Connect work as custom providers) |
| MFA with TOTP authenticator apps; `aal`/`amr` claims for RLS                                                | ✅                                                              |
| Passkeys (WebAuthn) as a sign-in method (`aal2`), passwordless sign-up                                      | ✅ [docs/phone-and-passkeys.md](phone-and-passkeys.md)          |
| Phone/SMS sign-in and phone + password (Twilio, Vonage, or your own sender via a signed webhook)            | ✅                                                              |
| SMS-pumping (toll fraud) protection: number-range detection, country allow-list, spend ceiling              | ➕                                                              |
| MFA by phone (SMS as a second factor)                                                                       | ❌ (passkeys and TOTP are the stronger options)                 |
| SAML SSO                                                                                                    | ❌                                                              |
| Custom access token hook                                                                                    | ✅ (SQL function)                                               |
| Other auth hooks (send-email, password-verification)                                                        | ❌                                                              |
| Admin API (users, invite, generate link, ban, delete)                                                       | ✅                                                              |
| List and revoke individual sessions                                                                         | ➕                                                              |
| Refresh-token reuse detection that revokes the whole session                                                | ✅                                                              |
| Account-takeover guard when linking OAuth identities by email                                               | ➕                                                              |
| Brute-force lockout, password-spraying detection, MFA guessing limits                                       | ➕ (Sentinel)                                                   |
| Customizable email templates                                                                                | 🟡 built-in templates; send your own with `admin/generate_link` |

## Realtime

| Feature                                                        | Stopalava                               |
| -------------------------------------------------------------- | --------------------------------------- |
| Postgres changes over WebSocket, with filters                  | ✅                                      |
| RLS applied to every change event                              | ✅ (each row re-read as the subscriber) |
| Broadcast (client-to-client), with self/ack options            | ✅                                      |
| Presence                                                       | ✅                                      |
| Private channels authorized by RLS on `realtime.messages`      | ✅                                      |
| Broadcast from SQL (`realtime.send`) and an HTTP broadcast API | ✅                                      |
| Multi-instance fan-out                                         | ✅ (through Postgres NOTIFY)            |
| Old-record payloads for UPDATE/DELETE                          | 🟡 DELETE carries the primary key only  |

## Storage

| Feature                                                                                                                 | Stopalava                                                      |
| ----------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------- |
| Public and private buckets, size and MIME limits, RLS on objects                                                        | ✅                                                             |
| Upload, download, list, delete, move, copy, object info                                                                 | ✅                                                             |
| Signed download URLs and signed upload URLs                                                                             | ✅                                                             |
| Per-object Cache-Control; download with a custom filename                                                               | ✅                                                             |
| Image transformations (resize, crop, format conversion)                                                                 | ✅ same URL scheme; see [api.md](api.md#image-transformations) |
| Image pipeline hardening: format allow-list by file signature, crash-isolated decoders, EXIF/GPS stripping, bomb limits | ➕                                                             |
| Resumable uploads (TUS), multipart S3-compatible API                                                                    | ❌                                                             |
| S3 or other object-store backends                                                                                       | ❌ local disk only                                             |
| Stored-XSS protection (sandbox CSP, forced download of HTML/SVG)                                                        | ➕                                                             |

## Platform

| Feature                                                                                                                                          | Stopalava                                                                                                                                                                                                                      |
| ------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Database webhooks                                                                                                                                | ✅ signed, retried, dead-lettered, with SSRF protection                                                                                                                                                                        |
| Official JavaScript/TypeScript client                                                                                                            | ✅ `@stopalava/client` (not yet published to npm)                                                                                                                                                                              |
| Clients for Python, Dart/Flutter, Swift, Kotlin                                                                                                  | ✅ in [clients/](../clients), all tested against a real server                                                                                                                                                                 |
| Studio dashboard: table editor, SQL editor, users, storage, webhooks, policies, audit log                                                        | ✅ [docs/studio.md](studio.md)                                                                                                                                                                                                 |
| Studio extras: schema visualizer, logs explorer, usage reports, AI assistant                                                                     | ❌                                                                                                                                                                                                                             |
| Team members with roles (owner, admin, developer, read-only, security, billing) and dashboard 2FA                                                | ✅ per project, self-hosted                                                                                                                                                                                                    |
| Scoped access tokens for administration (per-route permissions, expiry, revocation, named in the audit log)                                      | ➕ Supabase has project API keys and account-level tokens                                                                                                                                                                      |
| Rate limits and brute-force protection that hold across many servers (shared counters, instant block propagation)                                | ➕                                                                                                                                                                                                                             |
| Security center in the dashboard (threat report, posture audit, IP blocks, firewall tester)                                                      | ➕                                                                                                                                                                                                                             |
| Edge Functions (Deno, `Deno.serve`, `/functions/v1/<name>`)                                                                                      | ✅ [docs/functions.md](functions.md)                                                                                                                                                                                           |
| Edge Function sandbox: no files/env/subprocess, egress gateway with SSRF protection and host allow-lists, egress audit trail, opt-in service key | ➕                                                                                                                                                                                                                             |
| Edge Functions: warm instances, streaming responses, scheduled invocations (cron, exactly-once across servers, no `pg_cron` setup needed)        | ✅                                                                                                                                                                                                                             |
| GraphQL (`pg_graphql`)                                                                                                                           | ❌ (the extension can be installed in your own Postgres)                                                                                                                                                                       |
| Vault (encrypted secrets in the database)                                                                                                        | ❌                                                                                                                                                                                                                             |
| Cron and queues (`pg_cron`, `pgmq`)                                                                                                              | 🟡 install the extensions in your Postgres; no API                                                                                                                                                                             |
| Vector search (`pgvector`)                                                                                                                       | 🟡 install the extension; it works through REST and RPC                                                                                                                                                                        |
| CLI for local development, branching, migrations                                                                                                 | 🟡 SQL migrations are versioned; there is no CLI                                                                                                                                                                               |
| Logs explorer                                                                                                                                    | 🟡 structured logs and Prometheus metrics; no UI                                                                                                                                                                               |
| Daily backups                                                                                                                                    | ✅ scheduled, encrypted, and **test-restored after every backup** (➕); restore into a new database or in place. [docs/backups.md](backups.md)                                                                                 |
| Point-in-time recovery                                                                                                                           | ✅ WAL streaming, base backups, named restore points, recovery to any second, and **recovery drills that prove it** (➕). Self-hosted PostgreSQL with replication access. [docs/backups.md](backups.md#point-in-time-recovery) |
| Multi-project hosting                                                                                                                            | ❌ one Stopalava instance per project                                                                                                                                                                                          |

## Security (Stopalava-only)

Stopalava has security features Supabase doesn't ship as part of its stack. These are covered in [security.md](security.md):

- WAF with evasion-resistant normalization
- behavioural attack detection and automatic IP blocking
- a signed attack-signature feed
- a continuous security posture audit and threat report
- an append-only admin audit log
- standard rate-limit headers
- SSRF-hardened webhooks
