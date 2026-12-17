# Bauta compared with Supabase

This page compares Bauta with Supabase's open-source stack, feature by feature. It also lists, plainly, what Bauta doesn't do yet.

✅ supported · 🟡 partial · ❌ not yet · ➕ Bauta-only

## Database API (PostgREST equivalent)

| Feature                                                                                                                                          | Bauta                                                                                                                                                       |
| ------------------------------------------------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------- |
| CRUD, filters, `or`/`and`/`not`, ordering, paging, counts, upsert, single-object responses                                                       | ✅                                                                                                                                                          |
| Resource embedding through foreign keys (many-to-one, one-to-many, many-to-many), nested, with `!inner`, hints, and embedded filters/order/limit | ✅                                                                                                                                                          |
| JSON paths (`col->a->>b`) in select, filters and order; casts                                                                                    | ✅                                                                                                                                                          |
| RPC (SQL functions)                                                                                                                              | ✅                                                                                                                                                          |
| Embedding in mutation responses (`return=representation`)                                                                                        | ✅                                                                                                                                                          |
| Generated TypeScript types                                                                                                                       | ✅ `npm run gen:types`                                                                                                                                      |
| OpenAPI description                                                                                                                              | ✅ platform API at `/openapi.json`, your schema at `/rest/v1/`                                                                                              |
| Aggregate functions in select (`count()`, `sum()`), CSV output, `Range` request header, schema switching (`Accept-Profile`)                      | ✅ `count()`, `sum()`, `avg()`, `min()`, `max()`, grouped; `Accept: text/csv`; `Range`; `API_SCHEMAS` with `Accept-Profile`/`Content-Profile`               |
| PostgREST error fields (`code`, `details`, `hint`), `bigint`/`numeric` as JSON numbers                                                           | ✅ so `error.code === "23505"` and id comparisons behave the same                                                                                           |
| GraphQL (`/graphql/v1`, pg_graphql-shaped)                                                                                                       | ✅ collections with filters, ordering, cursors, relationships, `node(nodeId)`, insert/update/delete with `atMost`; no functions as fields, no subscriptions |
| Refuses `PATCH`/`DELETE` without a filter                                                                                                        | ➕                                                                                                                                                          |

## Auth (GoTrue equivalent)

| Feature                                                                                                     | Bauta                                                           |
| ----------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------- |
| Email + password, refresh tokens, sign out (local, global, others)                                          | ✅                                                              |
| Email confirmation, password recovery, magic links and email OTP codes, invites, email change, resend       | ✅                                                              |
| Anonymous sign-in and conversion to a permanent account                                                     | ✅                                                              |
| OAuth: Apple, Microsoft (Azure), Google, GitHub, GitLab, Discord, Slack, LinkedIn (implicit and PKCE flows) | ✅ [docs/login-providers.md](login-providers.md)                |
| Any OpenID Connect provider (Keycloak, Okta, Auth0, Zitadel…) through discovery                             | ✅ (Supabase: Keycloak and WorkOS only)                         |
| Native sign-in with an ID token (`signInWithIdToken`)                                                       | ✅ plus single-use tokens                                       |
| Apple client secret generated and renewed automatically from the signing key                                | ➕                                                              |
| Microsoft "nOAuth" protection (work-account emails trusted only with `xms_edov`)                            | ➕                                                              |
| OAuth: Facebook, X/Twitter, Twitch, Spotify, Zoom, Notion, Figma, Bitbucket, Kakao, Keycloak, WorkOS        | ✅ [docs/login-providers.md](login-providers.md)                |
| MFA with TOTP authenticator apps; `aal`/`amr` claims for RLS                                                | ✅                                                              |
| Passkeys (WebAuthn) as a sign-in method (`aal2`), passwordless sign-up                                      | ✅ [docs/phone-and-passkeys.md](phone-and-passkeys.md)          |
| Phone/SMS sign-in and phone + password (Twilio, Vonage, or your own sender via a signed webhook)            | ✅                                                              |
| SMS-pumping (toll fraud) protection: number-range detection, country allow-list, spend ceiling              | ➕                                                              |
| MFA by phone (SMS as a second factor)                                                                       | ✅                                                              |
| SAML SSO                                                                                                    | ✅ [docs/oauth-server-sso-web3.md](oauth-server-sso-web3.md)    |
| OAuth 2.1 / OpenID Connect server for other apps (PKCE, consent, dynamic registration)                      | ✅                                                              |
| Web3 sign-in (Ethereum, Solana)                                                                             | ✅                                                              |
| Security notification emails, reauthentication, secure password change                                      | ✅                                                              |
| Custom access token hook                                                                                    | ✅ (SQL function)                                               |
| Other auth hooks (send email, send SMS, password and MFA verification attempts)                             | ✅                                                              |
| Admin API (users, invite, generate link, ban, delete)                                                       | ✅                                                              |
| List and revoke individual sessions                                                                         | ➕                                                              |
| Refresh-token reuse detection that revokes the whole session                                                | ✅                                                              |
| Account-takeover guard when linking OAuth identities by email                                               | ➕                                                              |
| Brute-force lockout, password-spraying detection, MFA guessing limits                                       | ➕ (Sentinel)                                                   |
| Customizable email templates                                                                                | 🟡 built-in templates; send your own with `admin/generate_link` |

## Realtime

| Feature                                                                                     | Bauta                                                                                      |
| ------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------ |
| Postgres changes over WebSocket, with filters                                               | ✅                                                                                         |
| Supabase’s client protocol (Phoenix channels, realtime-js 2.x, including binary broadcasts) | ✅ `@supabase/supabase-js` works unchanged                                                 |
| `ALTER PUBLICATION supabase_realtime ADD TABLE`                                             | ✅ enables the change feed (automatically with a superuser; `realtime.enable()` otherwise) |
| RLS applied to every change event                                                           | ✅ (each row re-read as the subscriber)                                                    |
| Broadcast (client-to-client), with self/ack options                                         | ✅                                                                                         |
| Presence                                                                                    | ✅                                                                                         |
| Private channels authorized by RLS on `realtime.messages`                                   | ✅                                                                                         |
| Broadcast from SQL (`realtime.send`) and an HTTP broadcast API                              | ✅                                                                                         |
| Multi-instance fan-out                                                                      | ✅ (through Postgres NOTIFY)                                                               |
| Old-record payloads for UPDATE/DELETE                                                       | 🟡 DELETE carries the primary key only                                                     |

## Storage

| Feature                                                                                                                                | Bauta                                                                                 |
| -------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------- |
| Public and private buckets, size and MIME limits, RLS on objects                                                                       | ✅                                                                                    |
| Upload, download, list, delete, move, copy, object info                                                                                | ✅                                                                                    |
| Uploads as multipart forms, folder listings with `metadata`, signed URLs relative to `/storage/v1` (as `@supabase/storage-js` expects) | ✅                                                                                    |
| `storage.foldername()`, `storage.filename()`, `storage.extension()` in policies                                                        | ✅                                                                                    |
| Signed download URLs and signed upload URLs                                                                                            | ✅                                                                                    |
| Per-object Cache-Control; download with a custom filename                                                                              | ✅                                                                                    |
| Image transformations (resize, crop, format conversion)                                                                                | ✅ same URL scheme; see [api.md](api.md#image-transformations)                        |
| Image pipeline hardening: format allow-list by file signature, crash-isolated decoders, EXIF/GPS stripping, bomb limits                | ➕                                                                                    |
| Resumable uploads (TUS), multipart S3-compatible API                                                                                   | ✅ TUS, and an S3-compatible API with multipart uploads; see [storage.md](storage.md) |
| S3 or other object-store backends                                                                                                      | ✅ local disk or any S3-compatible service; see [storage.md](storage.md)              |
| Stored-XSS protection (sandbox CSP, forced download of HTML/SVG)                                                                       | ➕                                                                                    |

## Platform

| Feature                                                                                                                                          | Bauta                                                                                                                                                                                                                          |
| ------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Database webhooks                                                                                                                                | ✅ signed, retried, dead-lettered, with SSRF protection                                                                                                                                                                        |
| Official JavaScript/TypeScript client                                                                                                            | ✅ `@bauta/client` (not yet published to npm)                                                                                                                                                                                  |
| Clients for Python, Dart/Flutter, Swift, Kotlin                                                                                                  | ✅ in [clients/](../clients), all tested against a real server                                                                                                                                                                 |
| Studio dashboard: table editor, SQL editor, users, storage, webhooks, policies, audit log                                                        | ✅ [docs/studio.md](studio.md)                                                                                                                                                                                                 |
| Studio extras: schema visualizer, logs explorer, usage reports, AI assistant                                                                     | ✅ ERD and object managers, logs explorer and dashboards, usage, an AI assistant (schema, SQL, security review, tested RLS policies, docs, performance)                                                                        |
| Team members with roles (owner, admin, developer, read-only, security, billing) and dashboard 2FA                                                | ✅ per project, self-hosted                                                                                                                                                                                                    |
| Scoped access tokens for administration (per-route permissions, expiry, revocation, named in the audit log)                                      | ➕ Supabase has project API keys and account-level tokens                                                                                                                                                                      |
| Rate limits and brute-force protection that hold across many servers (shared counters, instant block propagation)                                | ➕                                                                                                                                                                                                                             |
| Security center in the dashboard (threat report, posture audit, IP blocks, firewall tester)                                                      | ➕                                                                                                                                                                                                                             |
| Edge Functions (Deno, `Deno.serve`, `/functions/v1/<name>`)                                                                                      | ✅ [docs/functions.md](functions.md)                                                                                                                                                                                           |
| Edge Function sandbox: no files/env/subprocess, egress gateway with SSRF protection and host allow-lists, egress audit trail, opt-in service key | ➕                                                                                                                                                                                                                             |
| Edge Functions: warm instances, streaming responses, scheduled invocations (cron, exactly-once across servers, no `pg_cron` setup needed)        | ✅                                                                                                                                                                                                                             |
| GraphQL (`pg_graphql`)                                                                                                                           | ✅ built in at `/graphql/v1` (see the Database API section)                                                                                                                                                                    |
| Vault (encrypted secrets in the database)                                                                                                        | ✅ `vault.secrets`, `vault.create_secret()`, `vault.decrypted_secrets` (pgcrypto; readable only through Bauta’s connections)                                                                                                   |
| Cron and queues (`pg_cron`, `pgmq`)                                                                                                              | ✅ queues: pgmq’s SQL API and `pgmq_public` built in; 🟡 cron: Edge Function schedules, or install `pg_cron`                                                                                                                   |
| Vector search (`pgvector`)                                                                                                                       | 🟡 install the extension; it works through REST and RPC                                                                                                                                                                        |
| CLI for local development, migrations, functions, secrets, linking                                                                               | ✅ `bauta` CLI: local stack, migrations (dry runs on the real target, drift, pull, generate, rollback), branches, users, templates, CI pipelines. [docs/cli.md](cli.md)                                                        |
| Logs explorer                                                                                                                                    | ✅ every service’s log with traces, dashboards, alerts and drains; [observability.md](observability.md)                                                                                                                        |
| Daily backups                                                                                                                                    | ✅ scheduled, encrypted, and **test-restored after every backup** (➕); restore into a new database or in place. [docs/backups.md](backups.md)                                                                                 |
| Point-in-time recovery                                                                                                                           | ✅ WAL streaming, base backups, named restore points, recovery to any second, and **recovery drills that prove it** (➕). Self-hosted PostgreSQL with replication access. [docs/backups.md](backups.md#point-in-time-recovery) |
| Multi-project hosting                                                                                                                            | ❌ one Bauta instance per project                                                                                                                                                                                              |
| Database branching                                                                                                                               | ✅ branches as separate databases, merged back as reviewed migrations with conflict detection; per-PR branches from CI. 🟡 no separate API server per branch                                                                   |
| MCP server for AI coding agents                                                                                                                  | ✅ `/mcp` with scoped tokens; writes off unless `MCP_ALLOW_WRITES`                                                                                                                                                             |
| Moving from Supabase: compatibility checks                                                                                                       | ➕ `bauta compat` scans a project; CI runs `@supabase/supabase-js` against Bauta                                                                                                                                               |

## Moving from Supabase

1. Run `npx bauta compat path/to/your-app` in your Supabase project. It lists the Supabase features the code and migrations use, and says how each works on Bauta (and what to change).
2. Copy `supabase/migrations` into `bauta/migrations` (renamed `NNNN_description.sql`), and `supabase/functions` into `bauta/functions`.
3. Point `@supabase/supabase-js` at Bauta's URL and anon key, or switch to `@bauta/client`. Supabase's own client is tested against every Bauta release: auth, the query builder, RPC, schemas, storage, auth admin, realtime broadcast and database changes (`test/integration/supabase-compat.test.ts`).

## Security (Bauta-only)

Bauta has security features Supabase doesn't ship as part of its stack. These are covered in [security.md](security.md):

- WAF with evasion-resistant normalization
- behavioural attack detection and automatic IP blocking
- a signed attack-signature feed
- a continuous security posture audit and threat report
- an append-only admin audit log
- standard rate-limit headers
- SSRF-hardened webhooks
