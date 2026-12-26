# BautaBase feature inventory

BautaBase is a self-hosted backend for web and mobile apps, built on PostgreSQL. It works much like Supabase: you write your tables and row level security (RLS) policies in SQL, and BautaBase gives you a REST API, user accounts, live updates, file storage, server-side functions and an admin dashboard on top. Unlike Supabase, it also ships **Sentinel**, a built-in security layer that blocks attacks and audits your setup.

- **Version:** 0.10.0 (`src/version.ts`, kept in sync with `package.json` by a unit test)
- **Stack:** Node.js 22 (works on Node 20+), TypeScript, Fastify 5, PostgreSQL 14 to 17
- **Shape:** one Node.js process in front of one PostgreSQL database. All authorization happens in the database through RLS.
- **License:** Apache-2.0

This page lists what exists today, checked against the code. Each section names the main source files. The last section lists what is missing.

---

## Contents

1. [Database and REST API](#1-database-and-rest-api)
2. [Auth](#2-auth)
3. [Storage and image transformations](#3-storage-and-image-transformations)
4. [Realtime](#4-realtime)
5. [Edge Functions](#5-edge-functions)
6. [Database webhooks](#6-database-webhooks)
7. [Sentinel security layer](#7-sentinel-security-layer)
8. [Studio dashboard](#8-studio-dashboard)
9. [Client libraries](#9-client-libraries)
10. [Operations](#10-operations)
11. [Known gaps and limitations](#11-known-gaps-and-limitations)

---

## 1. Database and REST API

Source: `src/rest/routes.ts`, `src/rest/query.ts`, `src/rest/embed.ts`, `src/rest/schema.ts`, `src/rest/typegen.ts`, `src/db/`.

### How requests reach the database

- Every request runs inside a transaction that switches to the `anon`, `authenticated` or `service_role` database role and exposes the caller's JWT claims to SQL (`Database.asUser`). **RLS decides what each request can see or change.**
- SQL helpers for policies: `auth.uid()`, `auth.role()`, `auth.jwt()`, `auth.aal()` (MFA level) and `auth.is_anonymous()` (`migrations/0001_init.sql`, `0003_auth_flows.sql`).
- `service_role` has `BYPASSRLS` and is meant for servers only.
- Only the `public` schema is exposed. A cached copy of the schema reloads itself (at most every 2 seconds) when a request names an unknown table. `POST /rest/v1/_reload` (service key) forces a reload.

### Endpoints (`/rest/v1`)

- `GET /rest/v1/{table}`: read rows. `HEAD` returns only the count.
- `POST`: insert one row or an array of rows. Upserts use `Prefer: resolution=merge-duplicates` or `ignore-duplicates`, plus an optional `?on_conflict=col1,col2`.
- `PATCH` / `DELETE`: update or delete rows. **Requests with no filter are refused**, which prevents accidental changes to a whole table.
- `GET` or `POST /rest/v1/rpc/{function}`: call SQL functions (RPC). Arguments are typed bind parameters. `GET` calls run in a read-only transaction, as in PostgREST, so a function that writes must be called with `POST` (`405` otherwise).
- `GET /rest/v1/` (service key only): lists exposed tables, columns and functions. It is hidden from public keys so attackers don't get a map of the schema.
- `GET /rest/v1/_types` (service key): generated TypeScript types for your schema. `npm run gen:types` writes them to a file. `?lang=python`, `dart`, `swift`, `kotlin` or `csharp` gives types for the other clients (`bauta types --lang`).

### Query features

- **Filters:** `eq`, `neq`, `gt`, `gte`, `lt`, `lte`, `like`, `ilike` (`*` works as a wildcard), `is` (null/true/false/unknown), `in.(…)`, `fts` and `wfts` (full-text search), `cs` and `cd` (array/JSON contains and contained-by), and `not.` on any of them.
- **Logic:** nested `or=(…)` and `and=(…)` groups.
- **Select:** column lists, renaming, JSON paths (`meta->a->>b`) in select, filters and order, plus safe casts from an allow-list (`::text`, …).
- **Ordering and paging:** `order`, `limit`, `offset`. At most **1,000 rows** per request.
- **Counts:** `Prefer: count=exact` returns the total in `Content-Range` (for example `0-19/240`); `count=planned` returns the planner's estimate without scanning, and `count=estimated` counts exactly under 10,000 rows and estimates above.
- **Round trips:** each request sends `BEGIN` and all its settings (role, claims, timeout, trace, search path) in one message, so a read is three round trips to the database: setup, query, commit.
- **Single object:** `Accept: application/vnd.pgrst.object+json` returns one object, or `406` if the result isn't exactly one row.
- **Return rows from writes:** `Prefer: return=representation`, including embedded related rows.
- **Resource embedding through foreign keys** (`select=*,author(name),comments(*)`): many-to-one, one-to-many and many-to-many. Embeds can be nested, can use `!inner`, can name a foreign key as a hint, and can have their own filters, order and limit. Limits: 4 levels deep and 20 embeds per request. RLS applies inside embeds.

### Safety properties

- Every table, column and function name is checked against the live schema and quoted, so names can't be used for SQL injection. Values always travel as bind parameters, and operators come from a fixed list.
- Database errors become clear HTTP errors without leaking internals. For example, RLS denials become `403`, duplicate keys `409`, bad values `400` and timeouts `504` (`src/server.ts`).
- Repeated permission errors from one IP raise that IP's Sentinel reputation (RLS probing).
- The JSON parser rejects `__proto__` and `constructor.prototype` keys (prototype pollution). Request bodies are limited to 2 MB.

### Migrations

- Core migrations live in `migrations/0001`–`0010`. Your own SQL migrations go in `MIGRATIONS_DIR` as `NNNN_name.sql` files (`src/db/migrate.ts`).
- Each migration runs in its own transaction, under an advisory lock (so several servers can start at once), and is recorded with a SHA-256 checksum in `bauta.schema_migrations`. **The server refuses to start if an applied migration was edited.**

---

## 2. Auth

Source: `src/auth/routes.ts`, `session.ts`, `jwt.ts`, `password.ts`, `otp.ts`, `mailer.ts`, `mfa.ts`, `oauth.ts`, `providers.ts`, `passkeys.ts`, `sms.ts`. API is at `/auth/v1` and is compatible with Supabase's GoTrue.

### Sign-in methods

| Method                           | How                                                                                                           |
| -------------------------------- | ------------------------------------------------------------------------------------------------------------- |
| Email and password               | `POST /signup`, `POST /token?grant_type=password`                                                             |
| Phone and password               | Same endpoints with `phone`. The number must be confirmed by SMS first (`AUTH_PHONE_CONFIRM`, on by default). |
| Magic link or 6-digit email code | `POST /otp` with `email`, then the link or `POST /verify`                                                     |
| SMS code                         | `POST /otp` with `phone`, then `POST /verify` with `type: sms`                                                |
| OAuth / OpenID Connect           | `GET /authorize?provider=…` and `/callback`, with implicit or PKCE flow (`grant_type=pkce`)                   |
| Native ID token (mobile)         | `POST /token?grant_type=id_token`                                                                             |
| Passkey                          | `POST /passkeys/authentication/options`, then `POST /token?grant_type=passkey`                                |
| Anonymous                        | `POST /signup` with an empty body (only if `AUTH_ANONYMOUS_ENABLED=true`)                                     |
| Refresh                          | `POST /token?grant_type=refresh_token`                                                                        |

- `GET /auth/v1/settings` reports which methods are turned on, so apps can show the right buttons (Supabase-compatible).
- Anonymous users can later become permanent accounts by adding an email, phone or passkey.

### Email flows

- Email confirmation (`AUTH_EMAIL_CONFIRM`), password recovery, magic links, invites, email change and resend.
- **Secure email change** (`AUTH_SECURE_EMAIL_CHANGE`, on by default): changing a confirmed address sends a code and link to the current address and to the new one, and the change applies once both are confirmed. The first confirmation answers `{msg}` (a link redirects with `#message=`). Resending sends both again.
- **The email provider can be switched off** (`AUTH_EMAIL_ENABLED=false`): email sign-ups, password sign-ins with an email, codes, magic links and recovery answer 422 `email_provider_disabled`, while phone, OAuth, passkeys, SSO and anonymous sign-ins keep working.
- Emails go out over SMTP (`SMTP_URL`, `MAIL_FROM`). With no SMTP configured, they are written to the log (development only; production refuses `AUTH_EMAIL_CONFIRM=true` without SMTP).
- Links and codes last `AUTH_OTP_TTL` (default 1 hour). They are single-use and stored hashed. A code is burned after **5 wrong guesses**.
- At most one email of each kind per user every `AUTH_EMAIL_RATE_LIMIT` seconds (default 60).
- Redirects are allowed only to `SITE_URL` and `AUTH_REDIRECT_URLS` (a trailing `*` matches by prefix; app deep links like `myapp://callback` work when listed).
- Recovery and OTP endpoints never reveal whether an account exists.
- Built-in email templates. You can send your own by creating links with `admin/generate_link`.

### Passwords

- Hashed with scrypt (N=2¹⁵), compared in constant time. Unknown accounts are checked against a dummy hash, so response time doesn't reveal which accounts exist (`src/auth/password.ts`).
- Policy: 8–256 characters, not on a common-password list, not one repeated character, and must not contain the email's name part.

### Sessions and tokens

- Access tokens are HS256 JWTs, pinned to the `bauta` issuer. `alg: none` and RS/ES tokens are rejected. Lifetime: `ACCESS_TOKEN_TTL` (default 1 hour, 60 s to 24 h).
- Refresh tokens last `REFRESH_TOKEN_TTL` (default 30 days) and rotate on every use. **Reusing an old refresh token revokes the whole session** and raises a Sentinel `token_reuse` event.
- Claims include `sub`, `role`, `session_id`, `aal`, `amr` (sign-in methods used), `is_anonymous`, `phone` when set, and `device_id` when devices are recorded (`new_device` and `step_up_required` on the sign-ins they apply to).
- Users can list their sessions (`GET /sessions`), revoke one (`DELETE /sessions/{id}`), and sign out with `scope=local`, `global` or `others`.
- Devices: each sign-in records its device, recognised by the app's `X-Device-Id` header or, without one, its user agent (only an HMAC is stored). Users list and sign out devices (`GET`/`DELETE /devices`), admins in Studio. A sign-in from a new device, a new IP network or after failed attempts is recorded in Sentinel and can email the user or require MFA (`AUTH_SIGNIN_RISK_ACTION`). See [devices and sign-in risk](security.md#devices-and-sign-in-risk).
- User and session risk (off by default): an explainable, decaying 0–100 score per user and per session, MFA step-up and `aal2` for sensitive actions when risk is high, and opt-in automatic containment (revoke sessions, lock, force a password reset), shown in Studio → Authentication → User risk. See [user and session risk](security.md#user-and-session-risk-adaptive-mfa-and-containment).
- Signed-in users can read and update themselves (`GET`/`PUT /user`): metadata, email, phone or password. Email and phone changes take effect only after confirmation.

### Multi-factor authentication (TOTP)

- Authenticator-app codes (TOTP), allowing ±1 time step of clock drift. Up to 10 factors per user (`src/auth/mfa.ts`).
- Challenges expire after 5 minutes and allow 5 attempts. A code can't be replayed.
- Factor secrets are encrypted at rest with AES-256-GCM, using a key derived from `BAUTA_JWT_SECRET`.
- A verified code upgrades the session to `aal2`. RLS policies can require it with `auth.aal()`.
- Once a user has MFA, adding or removing factors needs an `aal2` session.
- SMS is **not** offered as a second factor.

### Passkeys (WebAuthn)

Source: `src/auth/passkeys.ts`, built on the SimpleWebAuthn library.

- Register, list, rename and remove passkeys (Face ID, Touch ID, Windows Hello, phones, security keys). Up to 10 per user.
- Signing in with a passkey needs no email, and gives an `aal2` session because user verification (biometric or PIN) is required.
- **Passwordless sign-up:** sign in anonymously, then register a passkey.
- Bound to your domain: `AUTH_PASSKEY_RP_ID`, `AUTH_PASSKEY_RP_NAME` and `AUTH_PASSKEY_ORIGINS` (default from `SITE_URL`; must be https, or http://localhost). Config validation rejects origins outside the passkey domain.
- Security: responses from other origins are refused (phishing-resistant), challenges are single-use and expire after 5 minutes, only public keys are stored, and a signature counter that goes backwards is refused as a likely cloned key (Sentinel `passkey_clone_suspected`, severity 4).
- On accounts that already have a passkey or MFA, changing passkeys needs `aal2`. The owner is emailed whenever a passkey is added.
- Admins can remove a lost passkey (`DELETE /auth/v1/admin/users/{id}/passkeys/{passkey_id}`, audited).

### Phone sign-in (SMS)

Source: `src/auth/sms.ts`.

- Senders: Twilio, Vonage, your own service through a signed webhook (HMAC-SHA256, same format as database webhooks), or `log` for development. Set with `SMS_PROVIDER`.
- 6-digit codes, valid for `AUTH_SMS_OTP_TTL` (default 5 minutes). Message text from `SMS_TEMPLATE` (must contain `{code}`).
- Numbers must be in international format (`+` and country code). Spaces, dashes and brackets are accepted.
- Phone number changes send a code to the new number and apply only once confirmed.
- **SMS-pumping (toll fraud) protection:**
  - country allow-list (`AUTH_SMS_ALLOWED_COUNTRIES`)
  - minimum time between codes to one number (`AUTH_SMS_RATE_LIMIT`, default 60 s)
  - per-IP cap (`AUTH_SMS_MAX_PER_IP_HOUR`, default 10)
  - global hourly ceiling as a cap on your SMS bill (`AUTH_SMS_MAX_PER_HOUR`, default 200)
  - more than 5 numbers from one block of 1,000 consecutive numbers in an hour blocks that range, even across many IPs
  - 5 or more different numbers from one IP in an hour raises that IP's reputation
- The SMS log stores only hashed numbers and is deleted after 2 days.

### OAuth and OpenID Connect providers

Source: `src/auth/oauth.ts`, `src/auth/providers.ts`.

- **Built-in providers:** Apple, Microsoft (`azure` or `microsoft`), Google, GitHub, GitLab (including self-hosted), Discord, Slack (`slack` or `slack_oidc`) and LinkedIn (`linkedin` or `linkedin_oidc`). Each is turned on with `AUTH_<PROVIDER>_CLIENT_ID` and `AUTH_<PROVIDER>_SECRET`.
- **Any OpenID Connect provider** through discovery (Keycloak, Okta, Auth0, Zitadel, Authentik, Entra B2C…): `AUTH_OIDC_PROVIDERS=keycloak,okta` with `AUTH_OIDC_<NAME>_ISSUER`, `_CLIENT_ID`, `_SECRET`, `_NAME` and `_SCOPES`.
- Endpoint overrides for GitHub Enterprise and similar: `AUTH_<PROVIDER>_AUTHORIZE_URL`, `_TOKEN_URL`, `_USERINFO_URL`, `_EMAILS_URL`, `_ISSUER`.
- **Apple:** BautaBase generates and renews Apple's short-lived client secret from your signing key (`AUTH_APPLE_TEAM_ID`, `_KEY_ID`, `_PRIVATE_KEY`). The name Apple sends on first sign-in is saved as `full_name`.
- **Microsoft:** `AUTH_AZURE_TENANT` (`common`, `organizations`, `consumers` or a tenant id). Work emails are trusted for account linking only when the `xms_edov` claim says the domain owner verified them ("nOAuth" protection). Multi-tenant tokens must come from the user's own tenant.
- Flow security: single-use `state` that expires after 10 minutes; PKCE both between BautaBase and the provider and between your app and BautaBase; auth codes that expire after 5 minutes and work once.
- OpenID Connect identities come only from the **signed ID token**: provider keys (asymmetric algorithms only), issuer, audience, `azp`, expiry, and a per-sign-in nonce are all checked.
- Linking to an existing account by email happens only when both the provider and the existing account have verified the email (guards against account takeover).
- Users can unlink an identity (`DELETE /auth/v1/user/identities/{id}`).

### Native sign-in with an ID token

- `signInWithIdToken` / `grant_type=id_token` for Sign in with Apple on iOS, Google on Android, Google One Tap, and every OpenID Connect provider.
- Extra app client ids (iOS bundle ids, Android client ids): `AUTH_<PROVIDER>_EXTRA_CLIENT_IDS`.
- Accepts the raw nonce (it also accepts its SHA-256 hash, as the Apple and Google SDKs use).
- **Each ID token works only once.** Replayed and rejected tokens raise Sentinel `oidc` events. Tokens longer than 16 KB are refused.

### Admin API (service key)

- List, get, create, update and delete users; invite by email; generate links (`signup`, `recovery`, `magiclink`, `invite`…).
- Ban and unban (`ban_duration`), confirm email or phone, and edit metadata.
- Remove a user's MFA factor or passkey.

### Hooks

- **Custom access token hook:** `AUTH_HOOK_CUSTOM_ACCESS_TOKEN=schema.function`. A SQL function receives `{user_id, claims, authentication_method}` and can add claims (for example a tenant or plan). Protected claims (`sub`, `role`, `aal`, `amr`, `session_id`, `iss`, `exp`…) are restored afterwards, so the hook can't raise privileges.
- No other auth hooks exist yet (see the gaps section).

### Brute-force protection

- Per-account lockout after `SENTINEL_BRUTE_FORCE_THRESHOLD` failures in 15 minutes (default 10), and an IP block at 3× that across accounts (credential stuffing and password spraying). See Sentinel.

---

## 3. Storage and image transformations

Source: `src/storage/routes.ts`, `src/images/`. API is at `/storage/v1`.

### Buckets and objects

- Public and private buckets, each with an optional size limit (`file_size_limit`) and allowed types (`allowed_mime_types`, wildcards like `image/*` work). Create, update, list and delete.
- Global upload cap: `MAX_UPLOAD_BYTES` (default 50 MB).
- Upload (`POST`), overwrite (`PUT`, or `x-upsert: true`), download, delete, list by prefix (up to 1,000 per page), move, copy and object info.
- Per-object `Cache-Control`. Public objects are served with cache headers; everything else is `no-store`.
- `?download` forces a download, and `?download=name.ext` also renames the file.
- ETags based on the file's SHA-256.
- RLS on `storage.objects` decides who can read and write. Default policies: anyone can read public buckets; signed-in users manage their own files.

### Signed URLs

- Signed download URLs, valid from 1 second to 7 days (default 1 hour). They can carry image transformations.
- Signed upload URLs, bound to one bucket and path, valid for 2 hours. Permission is checked against RLS when the URL is created.
- Signed tokens use separate issuers, so they can't be used as API tokens.

### Security

- Object names never become file paths or keys: files are stored by UUID (`STORAGE_DIR/<bucket>/<uuid>` on disk, or `<prefix><bucket>/<uuid>` in a bucket), so path traversal is impossible by design.

### Where files are kept

- On the local disk (default), or in any S3-compatible bucket: AWS S3, Cloudflare R2, Backblaze B2, Wasabi, Garage, SeaweedFS, Ceph RGW (`STORAGE_BACKEND=s3`). Requests are signed with AWS Signature Version 4; no SDK.
- The whole storage API, image transformations, backups and restores work the same with either.
- `node dist/index.js copy-storage fs s3` moves existing files, verifying every checksum; it can be re-run.
- The server checks the bucket at start-up; diagnostics report it. See [configuration.md](configuration.md#files-in-an-s3-compatible-bucket).
- The file is written before the database row commits, so a failed write leaves no orphan row.
- Stored-XSS defence: `nosniff`, a sandboxing CSP, and forced download for any type a browser could run (HTML, SVG…). Only safe images, video, audio, PDF and plain text display inline.

### Storage platform

The full guide is [storage.md](storage.md). Source: `src/storage/` (design 06).

- **Uploads:** simple, resumable (TUS 1.0 at `/storage/v1/upload/resumable`, up to 50 GB, compatible with tus-js-client and Uppy), signed upload URLs, and S3 multipart.
- **S3-compatible API** at `/storage/v1/s3`: works with the AWS CLI and SDKs, rclone and other S3 tools. Scoped access keys (read-only, per bucket, revocable), or a user's own session under RLS. Signed chunked bodies and checksum trailers are verified.
- **Downloads:** ranges (video seeking), `ETag`/`Last-Modified` with `304`, CDN-ready caching with `Cache-Tag`/`Surrogate-Key`, bulk signed URLs.
- **Versioning:** replaced and deleted files are kept; list, download, restore, delete versions.
- **Retention:** governance and compliance locks, legal holds, enforced in the database (`423 Locked`).
- **Quotas:** per bucket (bytes, files) and per user, checked under a lock.
- **Lifecycle rules:** delete or move old files, expire old versions, with preview.
- **Encryption** by BautaBase (AES-256-GCM per 64 KiB segment, per-file keys wrapped by local keys or AWS KMS, rotation), plus S3 server-side encryption.
- **Per-bucket CORS** and default cache settings.
- **CDN purges** (Cloudflare, Fastly, Bunny, or a signed webhook) when public files change.
- **Replication** of chosen buckets to a second store (S3 or disk), queued and retried.
- **Imports:** from URLs, any S3 bucket, or a whole Supabase project (buckets, settings and files); re-runnable.
- **Request log** with search and CSV export; **analytics** (traffic, bandwidth, growth, cache hit rate, quotas, top users).
- **Access policy debugger:** why a user can or can't read, upload, replace or delete a file, policy by policy.
- Listing with folders, search, type filter and sorting; bulk delete.

### Image transformations

- Supabase-compatible URLs: `/storage/v1/render/image/{public|authenticated|sign}/{bucket}/{path}`.
- `format=auto` (AVIF/WebP by the browser's `Accept`), named **presets** (`?preset=thumbnail`; buckets can be limited to them), and **video thumbnails** (`?time=`) plus media metadata, with ffmpeg.
- Parameters: `width` and `height` (1–2500), `resize` (`cover`, `contain`, `fill`), `quality` (20–100, default 80), `format` (`origin`, `webp`, `avif`, `jpeg`, `png`).
- Results are cached on disk with ETags (`X-Transform-Cache: hit|miss`). At most 25 variants per object, so the cache can't be flooded.
- Hardening:
  - the file signature is checked before decoding (JPEG, PNG, GIF, WebP and AVIF only; no SVG, HEIC or TIFF)
  - decoding happens in separate worker processes that are replaced if they crash (`IMAGE_WORKERS`, default 2), with a 15-second timeout per job
  - decompression-bomb limits: `IMAGE_MAX_INPUT_PIXELS` (default 40 million) and `IMAGE_MAX_INPUT_BYTES` (default 25 MB)
  - **EXIF metadata, including GPS location, is removed** from every output
  - uses sharp 0.35.5 / libvips 8.18.7
- Turn off with `IMAGE_TRANSFORMS_ENABLED=false`.

---

### Database tools

The full guide is [database.md](database.md). Source: `src/schema/` (design 08).

- **Schema as data:** a snapshot of every table, column, key, index, policy, trigger, view, function and type; an ERD and object explorer in Studio; exports to Markdown, Mermaid, DBML and JSON; descriptions (`COMMENT ON`) edited in Studio.
- **Change risk engine:** every statement is rated safe, caution or danger, with reasons; previews on a scratch copy of the schema (no locks on your database) or live in a rolled-back transaction, with the schema changes, rows touched and locks taken.
- **Migrations:** down migrations and one-click rollback; dangerous migrations refused unless allowed; migrations for statements that can't run in a transaction; who applied what and how long it took.
- **Schema diff and generation:** drift as rated changes; `migration pull` turns changes made in Studio into a migration; `migration generate` writes one from declarative `bauta/schema/*.sql`.
- **Object managers:** functions, triggers, indexes, views, types, extensions (with updates and whether you can install them), roles and grants, publications.
- **Operations:** size by table (data, indexes, TOAST), table statistics with vacuum and analyze, live connections with cancel and terminate, Explain and Explain Analyze with a plan tree and insights.
- **Database advisor and autopilot:** performance, schema, security and configuration findings with the SQL that fixes them; checked hourly, tracked (new, resolved, dismissed), new warnings logged for alerting.
- **SQL workspace:** tabs, saved queries shared with the team (folders, tags, favorites, links), autocomplete and a schema sidebar, searchable history, CSV/JSON downloads, charts, and a warning before destructive statements.
- **REST:** several exposed schemas (`Accept-Profile` / `Content-Profile`), aggregates (`count()`, `amount.sum()`...), CSV responses and `Range` pagination, as in PostgREST.
- **Connect and getting started:** per-framework setup (install, environment, code), connection strings, AI assistant instructions; a checklist computed from the project's state; the infrastructure at a glance.

---

### AI, GraphQL, branches and Supabase compatibility

Guides: [ai.md](ai.md), [api.md](api.md#graphql-graphqlv1), [database.md](database.md#branches), [supabase-comparison.md](supabase-comparison.md). Design 10.

- **AI assistant** (Claude), grounded in the real database:
  - modes: questions, SQL, security review, schema design, documentation and performance;
  - a policy builder that proves its RLS policies with test cases;
  - read-only tools; changes come back as proposals; row values stay private unless allowed.
- **MCP server** for coding agents (Claude Code, Cursor, VS Code), with scoped tokens, audit, and writes off by default; Claude.ai, ChatGPT and other MCP clients sign in with a member's approval ([api-access.md](api-access.md)).
- **GraphQL** at `/graphql/v1`, shaped like pg_graphql, under RLS.
- **Database branches:** copies of the database, merged back as migrations with conflict detection, per-PR branches from CI.
- **Vault and queues:** encrypted secrets readable from SQL on BautaBase's connections; pgmq-compatible queues.
- **Supabase compatibility:**
  - `@supabase/supabase-js` works unchanged: auth, queries, RPC, storage, realtime (Phoenix protocol, database changes through the `supabase_realtime` publication);
  - PostgREST error codes;
  - `bauta compat` scans a Supabase project.
- **Templates, starters, CI and SSR:**
  - project templates (todo, blog, team, chat) with RLS;
  - framework starters;
  - GitHub and GitLab pipelines;
  - server-side rendering helpers (`createServerClient`, cookies).

---

### Observability

The full guide is [observability.md](observability.md). Source: `src/observability/` (design 07).

- **One log for every service**: requests (status, timing, bytes, user, IP), sign-ins, security events, function invocations, webhook deliveries, alerts. Search, filter, live tail, CSV/NDJSON export.
- **Traces** with W3C `traceparent`: database queries and Edge Functions as spans; stored for errors, slow, sampled and requested requests; waterfall in Studio.
- **Dashboards** with time ranges and previous-period comparison: per service and route (p50/p90/p95/p99), auth, database (running and blocked queries, top statements), functions, realtime, webhooks, servers.
- **Metrics** sampled every minute (CPU, memory, event loop, disks, pools, database, realtime) and a metrics API.
- **Alerts**: 19 kinds of rules, incidents, channels (e-mail, signed webhook, Slack, Discord, Teams, PagerDuty).
- **Log drains**: HTTP, Datadog, Grafana Loki, OpenTelemetry (OTLP), S3, with cursors (no gaps or duplicates).
- **Health score**, error advisor, **performance advisor** (missing and unused indexes, slow queries, dead rows), optional **public status page**, monthly **usage report**, sanitized **support bundle**.

## 4. Realtime

Source: `src/realtime/index.ts`, `src/realtime/channels.ts`, `migrations/0004_realtime_channels.sql`. WebSocket at `/realtime/v1/websocket?apikey=…` or `?access_token=…`.

### Database changes

- Turn on per table with `SELECT realtime.enable('public.todos')`, or from Studio.
- Subscribe to `INSERT`, `UPDATE` and `DELETE` events, with the same filters as the REST API.
- **RLS applies to every event:** only the primary key travels through Postgres `NOTIFY`, and each row is re-read as the subscriber before it is sent. This also avoids the 8 KB `NOTIFY` limit.
- DELETE events carry only the primary key, and reach only subscribers whose role may read the table (RLS can't be applied to a deleted row; filters don't apply to DELETE events, as in Supabase).
- Connections with an expired token are closed (code 4001).
- One `LISTEN` connection per server, which reconnects with exponential backoff.

### Broadcast and Presence

- **Broadcast:** clients send messages to everyone in a channel, with `self` (receive your own messages) and `ack` options.
- **Presence:** track who is online in a channel, with periodic sync (every 15 s) and expiry of stale entries (45 s).
- **Private channels** are authorized by RLS policies on `realtime.messages`; `realtime.topic()` is available inside those policies.
- Send from SQL with `realtime.send(payload, event, topic, private)` (service role), or over HTTP with `POST /realtime/v1/api/broadcast`.
- Works across several servers through Postgres `NOTIFY`.

### Limits

- 100 table subscriptions and 100 channel joins per connection.
- 50 connections per IP (more is flagged by Sentinel as a realtime flood).
- Broadcast payloads up to 4 KB; 25 messages per second (bursts of 50) per connection.
- WebSocket frames up to 64 KB.

---

## 5. Edge Functions

Source: `src/functions/runtime.ts`, `routes.ts`, `scheduler.ts`, `cron.ts`, `migrations/0007`–`0008`. Written like Supabase Edge Functions (`Deno.serve(…)` or `export default { fetch }`).

### Deploying and invoking

- Deploy from Studio or with `PUT /admin/v1/functions/{name}` (service key). Source up to 1 MB, one file per function.
- Dependencies from `npm:`, `jsr:` or allowed hosts (`FUNCTIONS_IMPORT_HOSTS`, default jsr.io, deno.land, esm.sh, cdn.jsdelivr.net) are **downloaded at deploy time**. A deploy fails if the code doesn't parse or a dependency can't be fetched.
- Invoke at `/functions/v1/{name}` with GET, POST, PUT, PATCH or DELETE, sub-paths and query strings. Request bodies up to 2 MB, of any content type.
- The caller's `Authorization` header is passed on, so the function can call the API as that user.
- Uses the Deno binary bundled with the `deno` npm package, or `DENO_PATH`. Without Deno, functions are turned off with a warning.

### Per-function settings

| Setting          | Default         | Range / meaning                                                     |
| ---------------- | --------------- | ------------------------------------------------------------------- |
| `verify_jwt`     | `true`          | Require an API key or user token. Turn off for incoming webhooks.   |
| `timeout_ms`     | 10,000          | 100 ms – 150 s, covering the whole response, including streaming    |
| `memory_mb`      | 128             | 32 – 1,024 MB                                                       |
| `allowed_hosts`  | any public host | Limit outbound `fetch`, e.g. `["api.stripe.com", "*.sendgrid.net"]` |
| `warm_instances` | 0               | 0 – 10 pre-started processes                                        |
| `service_key`    | `false`         | Inject `BAUTA_SERVICE_ROLE_KEY` (bypasses RLS; opt-in)              |

### Sandbox

- **Each request runs in a fresh Deno process with no permissions**, which is never reused for another request.
- No file access (only read access to its own source), no environment variables beyond `BAUTA_URL`, `BAUTA_ANON_KEY`, the opt-in service key and your secrets, and no subprocesses, native code (FFI) or open ports.
- No direct network access. `fetch` goes through BautaBase's egress gateway, which:
  - refuses private, loopback, link-local and cloud-metadata addresses in any notation, and checks DNS again at connection time (defeats DNS rebinding)
  - enforces `allowed_hosts`
  - follows redirects one checked hop at a time, and drops `Authorization` and `Cookie` when the origin changes
  - records every outbound request in the invocation log; blocked attempts raise Sentinel events
- Code can't load at runtime (`--cached-only`). Results are framed with a per-request secret so the function can't fake them. Crashes, `Deno.exit`, timeouts and out-of-memory stay inside the function's own process.
- Limits per invocation: 50 outbound requests, 20 MB of outbound traffic (request and response bodies together), 50 MB response body.
- `FUNCTIONS_MAX_CONCURRENCY` (default 8) runs at once per server; extra requests queue (up to 4×) and then get `503`.
- The test suite deploys a function that tries 15 escapes and checks every one fails.

### Warm instances

- Keep processes started with the code loaded: about 9 ms warm versus 34 ms cold in the project's benchmark.
- Warm processes are still single-use, so no data can pass between requests or users. You can't cache in module variables.
- Kept warm only while in use (`FUNCTIONS_WARM_IDLE_SECONDS`, default 10 minutes). Capped per server by `FUNCTIONS_MAX_WARM` (default 16). Replaced on redeploy or secret change.

### Streaming

- Responses reach the caller chunk by chunk: Server-Sent Events, progress updates, AI-style text.
- If the caller disconnects, the function is stopped. If time runs out mid-stream, the response is cut off and the log says why.

### Schedules

- Cron schedules per function (`/admin/v1/functions/{name}/schedules`): standard 5-field cron in **UTC**, names like `mon-fri`, and `@hourly`, `@daily`, `@weekly`, `@monthly`, `@yearly`.
- Each run sends the chosen method (default `POST`) with a JSON body and an `x-bauta-schedule` header. The platform strips that header from outside requests, so functions can trust it. Scheduled runs don't need an API key.
- **Exactly one server runs each job:** due runs are claimed in the database (`FOR UPDATE SKIP LOCKED`). Runs missed while all servers were down happen once at start-up.
- Run now, pause/resume, edit and delete. Each schedule shows its last status and next run time.
- Turn off per server with `FUNCTIONS_SCHEDULER_ENABLED=false`. No `pg_cron` setup needed.

### Secrets and logs

- Project-wide secrets (`PUT /admin/v1/function-secrets/{NAME}`), exposed to functions as environment variables. Encrypted at rest (AES-256-GCM) and never shown again (write-only).
- Each invocation is logged with status, duration, trigger (HTTP or schedule), `console.*` output and every outbound request. Logs are kept **7 days** (`GET /admin/v1/functions/{name}/logs`).

---

## 6. Database webhooks

![Database webhooks: queued in the same transaction, delivered signed to your endpoint](images/architecture/webhooks.svg)

Source: `src/webhooks/index.ts`, `migrations/0006_webhooks.sql`. Managed at `/webhooks/v1` with the service key.

- Call an HTTP URL when rows are inserted, updated or deleted in a table.
- The event is queued **in the same transaction** as the row change, so a webhook is never sent for a change that was rolled back.
- Payload: `{type, schema, table, record, old_record}`.
- Signed with HMAC-SHA256 over `"<timestamp>.<body>"`: header `x-bauta-signature: t=…,v1=…`, plus `x-bauta-webhook` and `x-bauta-delivery`.
- Optional extra headers (reserved and `x-bauta-*` names refused). Secrets can be rotated; the secret is shown once.
- 10-second timeout. Failed deliveries retry with exponential backoff (from 10 s up to 1 hour), then are marked **dead** after 8 attempts. Dead deliveries can be retried by hand.
- Delivery history per webhook. Enable and disable without deleting.
- **SSRF protection:** private, loopback, link-local/metadata, CGNAT, ULA, NAT64 and IPv4-mapped addresses are refused when the webhook is created, before each delivery and at connection time. Redirects are not followed, and response size is capped at 64 KB.
- `WEBHOOK_ALLOW_PRIVATE_NETWORKS=true` turns that protection off (flagged by the security audit).

---

## 7. Sentinel security layer

Source: `src/sentinel/index.ts` (runtime), `rules.ts` (rule engine), `auditor.ts` (posture audit and threat report), `routes.ts` (admin API), `rules/core.json`. Admin API at `/sentinel/v1` (service key). Sentinel can't be turned off in production.

### WAF (attack signatures)

- **26 built-in rules** in `rules/core.json`: SQL injection (7), XSS (4), path traversal and sensitive files, command injection, SSRF to cloud metadata, JNDI/Log4Shell and expression injection, template injection (SSTI), prototype pollution, NoSQL operators, CRLF/header injection, scanner user agents, vulnerable-software probe paths, and JWT forgery (`alg: none`, algorithm confusion).
- Inspects the path, query, headers, user agent and credentials before routing, then the parsed body (up to 64 KB inspected).
- **Evasion-resistant:** inputs are normalized first, undoing up to three layers of URL encoding, HTML and `\u` escapes, full-width Unicode (NFKC), null bytes and SQL comments used as spaces, like `UNION/**/SELECT`. A keyword split by a comment (`UN/**/ION`) is not rejoined.
- Each match adds its severity to the request's score. A score of `SENTINEL_BLOCK_SCORE` (default 5) or more is rejected with `403`; lower scores are logged.
- Requests with a verified `service_role` key skip body inspection, so Studio's SQL editor works.
- Custom rules (`POST /sentinel/v1/rules`) take precedence over feed rules, which take precedence over core rules. A custom rule with the same id overrides a built-in one. Rule patterns are screened for ReDoS before loading.
- Firewall tester: `POST /sentinel/v1/test` shows which rules a sample triggers.

### Behavioural detection (no signature needed)

| Detector                       | Trigger                                                                   |
| ------------------------------ | ------------------------------------------------------------------------- |
| Content discovery              | 25+ distinct 404 paths in 5 minutes                                       |
| Token guessing                 | 60+ `401` responses in 5 minutes                                          |
| Account brute force            | `SENTINEL_BRUTE_FORCE_THRESHOLD` failures per account in 15 min → lockout |
| Credential stuffing / spraying | 3× that threshold per IP across accounts → IP block                       |
| Request flood                  | More than 3× the per-minute rate limit → IP block                         |
| Session hijack                 | Refresh-token reuse                                                       |
| RLS probing                    | Repeated permission-denied errors                                         |
| Realtime flood                 | More than 50 sockets per IP                                               |

### Rate limits and IP blocks

- Per-IP limit: `SENTINEL_RATE_LIMIT_PER_MIN` (default 600). `/auth/*` endpoints get a tenth of it (minimum 10).
- Limits by caller (off unless set): `RATE_LIMIT_PER_KEY` per publishable or anon key, `RATE_LIMIT_PER_USER` per signed-in user, and `RATE_LIMIT_GROUPS` per route group (for example `rest:600,storage:120`). They count across addresses and servers (the shared counters), answer `429` with `code: rate_limited`, `Retry-After` and the `RateLimit-*` headers of the limit closest to running out, and record an `identity_rate_limited` security event. Server credentials (secret and service keys, admin access tokens) are limited per address only.
- Standard `RateLimit-Limit`, `RateLimit-Remaining` and `RateLimit-Reset` headers on every response, and an accurate `Retry-After`.
- Reputation: matches, permission errors and suspicious behaviour add points to an IP. Reaching 3× the block score within 10 minutes blocks the IP for `SENTINEL_BLOCK_SECONDS` (default 15 minutes).
- Manual blocks and unblocks (`/sentinel/v1/blocks`). Blocks are stored in Postgres and reach every server within a second (`LISTEN`/`NOTIFY`), with a 30-second resync as a safety net.
- **Shared between servers** (`SENTINEL_STORE`: `postgres` by default, `redis`, or `memory` for a single server):
  - Every counter (requests per minute, auth requests, password guesses per account and IP, reputation, 401s, distinct 404s) is a fixed window synced every second, so limits don't multiply with the number of servers.
  - If the store fails, counting continues locally and catches up when it is back.
  - Custom rules and revoked tokens and sessions also reach every server at once.
  - The report lists the servers; the posture audit flags unshared counters and failing syncs.
- `SENTINEL_ALLOWLIST` lists IPs that are never limited or blocked. `TRUST_PROXY` takes proxy addresses and CIDR ranges, a hop count, or `true`; the posture audit flags an untrusted proxy in front of BautaBase and a `TRUST_PROXY=true` that the internet can reach.
- Request bodies are inspected whole up to `SENTINEL_INSPECT_BYTES` (256 KiB); longer ones have their start and end inspected, or are refused with `SENTINEL_LARGE_BODIES=reject`.
- **Uploaded files are checked on every write path** (Storage API, signed uploads, TUS, S3, imports): programs or pages disguised as images and documents are refused, script in SVGs is flagged, and with `SENTINEL_CLAMAV` every file is scanned by ClamAV as it streams in.
- Counters have hard caps (200,000 active windows per server), so floods from rotating IPs can't exhaust memory. Events are written in batches every 2 seconds.

### Signed rule feed

- New signatures arrive without upgrading BautaBase: `SENTINEL_RULE_FEED_URL` and `SENTINEL_RULE_FEED_PUBLIC_KEY`, checked every `SENTINEL_RULE_FEED_INTERVAL` (default 1 hour). `POST /sentinel/v1/rules/update` checks now.
- Feeds must be signed with Ed25519 (`npm run sign-feed`). Unsigned, tampered and plain-HTTP feeds are refused.
- The last good feed is saved in the database, so it survives restarts and feed outages.

### Posture audit

`GET /sentinel/v1/audit`, run every `SENTINEL_AUDIT_INTERVAL` (default 15 minutes). Each finding has a severity and the exact fix. Checks:

- tables without RLS; RLS enabled but no policies; policies that let anonymous users touch any row
- `SECURITY DEFINER` functions with a mutable `search_path`
- realtime enabled on a table without RLS
- connecting to Postgres as a superuser; risky extensions (`dblink`, `file_fdw`, `adminpack`, `plperlu`, `postgres_fdw`…); old PostgreSQL versions
- missing or guessable `BAUTA_JWT_SECRET`
- public storage buckets
- webhooks allowed to reach private networks
- SMS codes written to the log; SMS allowed to any country
- Microsoft multi-tenant sign-in without `xms_edov` linking protection
- backups turned off, no successful backup in two days, latest restore test failed, unencrypted backups in production
- point-in-time recovery: WAL streaming stopped, no base backup, failed drill, leftover replication slot, PITR off in production
- Sentinel disabled; no rule feed configured; rule feed failing

### Threat report

`GET /sentinel/v1/report?hours=24` shows:

- attack counts by category, top attacking IPs and top rules triggered
- **new techniques**: categories seen in this window but not in the previous 30 days
- totals of WAF blocks, IP blocks and failed logins
- recommendations from rule mitigations, plus advice for login attacks, reconnaissance, token reuse, SMS pumping, passkey and OIDC events

### Other protections and records

- **SMS pumping**, **passkey cloning** and **OIDC token replay** all raise Sentinel events (`sms_pumping`, `passkey`, `oidc`) with threat-report advice.
- Security events: `GET /sentinel/v1/events`, filterable by IP, kind and minimum severity.
- **Append-only admin audit log** (`bauta.audit_log`, `GET /sentinel/v1/audit-log`): user, bucket, block, rule, feed, function and SQL actions, with actor, IP and request id. A database trigger prevents edits and deletes, and every entry is SHA-256 hash-chained to the one before it; `GET /sentinel/v1/audit-log/verify` and `bauta audit verify` find the first changed or removed entry.
- Credentials (`Authorization`, `apikey`, cookies, token query parameters) are removed from logs.
- Security headers on every response: `nosniff`, `Referrer-Policy: no-referrer`, `X-Frame-Options: DENY`, and `Cache-Control: no-store` by default.

---

## 8. Studio dashboard

Source: `studio/app/main.js`, `studio/app/pages/*.js`, `src/studio/serve.ts`, `src/admin/routes.ts`. Served at `/studio`.

### Access and security

- Sign in with the project's `service_role` key. The key is kept in **tab session storage only** and is gone when the tab closes.
- **Off by default in production** (`STUDIO_ENABLED=true` to turn on; keep it behind a VPN, SSO proxy or IP allow-list).
- Strict Content-Security-Policy (no inline scripts, no `eval`, no third-party connections, no framing). Data is always shown as text, never as HTML; lint rules and browser tests enforce this.
- Every admin action and every SQL query is written to the audit log. Signing out also clears the SQL editor's draft and history.
- Plain JavaScript modules, no build step, no dependencies. Type-checked through JSDoc and tested in Chromium with Playwright.

### Pages

| Page               | What you can do                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| ------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Overview**       | Version, environment and PostgreSQL version. Counts of users, new users (7 days), active sessions, tables, files and storage used, and database size. Security card: posture, security events (24 h), blocked IPs, last audit. Configuration card: email confirmation, email delivery, anonymous sign-in, OAuth providers, webhooks and failed deliveries, database name.                                                                                                                                                                               |
| **Table editor**   | Lists `public` tables, flagging those without RLS. Three tabs. **Data**: browse 50 rows per page, sort by column, filter on one column with an operator, insert, edit and delete rows (forms understand booleans, JSON and arrays). **Structure**: columns, keys and foreign keys (view only). **Policies**: create and delete RLS policies. Also: enable RLS, turn realtime on or off, drop a table, and create a table (id and `created_at` added; optional `user_id` with an owner-only policy; RLS on by default). The SQL is shown before it runs. |
| **SQL editor**     | Run SQL as the database owner. Results tables, errors that point to the line, a **read-only** mode (one statement in a read-only transaction), built-in snippets (list tables, tables without RLS, recent sign-ups, largest tables), the last 20 queries as history, and `Ctrl/⌘ + Enter` to run. 30-second timeout and at most 1,000 rows per result. DDL refreshes the REST API's schema cache.                                                                                                                                                       |
| **Authentication** | User list (50 per page) with search by email, phone or id. Create users (email or phone, optionally pre-confirmed) and send invites. Per user: details, sign-in methods, ban for N hours, unban, delete, confirm email, edit metadata, create a recovery link, remove MFA factors and passkeys.                                                                                                                                                                                                                                                         |
| **Storage**        | Create, configure (public/private, size and type limits) and delete buckets. Browse folders, create folders, upload, download and delete files, preview images (through the image service), and open public links.                                                                                                                                                                                                                                                                                                                                      |
| **Edge Functions** | List functions with their settings and warm status. Create from a template, edit the code and deploy. Change settings (JWT check, timeout, memory, warm instances, allowed hosts, service key). Test panel that sends any method and shows streamed output live. Auto-refreshing recent invocations. Schedules (create, edit, pause, run now, delete). Project secrets (set, delete).                                                                                                                                                                   |
| **Webhooks**       | Create webhooks (table, events, URL, extra headers; the signing secret is shown once). Enable or disable, rotate the secret, delete, see the last 100 deliveries and retry failed ones.                                                                                                                                                                                                                                                                                                                                                                 |
| **Security**       | Sentinel's threat report (events, active rules and feed version, recommendations, top attackers in 24 h), posture audit with the fix for each finding and a **Re-run audit** button, recent security events, blocked IPs (block and unblock), active rules, and a firewall tester.                                                                                                                                                                                                                                                                      |
| **Backups**        | Schedule, retention, encryption and backup folder. Every backup with its size, row and file counts, and restore-test result (with measured restore time). Back up now, run the restore test, restore (into a new database, or in place with typed confirmation), delete. Refreshes while an operation runs.                                                                                                                                                                                                                                             |
| **Access**         | Invite team members, change roles, disable, reset 2FA, remove. Create access tokens (name, expiry, permissions or a role), see when and from where each was last used, revoke. The token is shown once.                                                                                                                                                                                                                                                                                                                                                 |
| **Audit log**      | The last 200 admin actions, filterable by action, with time, target, actor, IP and details. Entries can't be edited or deleted.                                                                                                                                                                                                                                                                                                                                                                                                                         |
| **API & keys**     | Project URL, anon key and service key with copy buttons, a JavaScript client snippet, download of generated TypeScript types, and a link to the OpenAPI document.                                                                                                                                                                                                                                                                                                                                                                                       |

### Team members

- **Invitations:** by email and a one-time link (7 days); accepting sets a name and a password.
- **Sign-in:** email and password, then a **TOTP** code. MFA is required for owners and admins in production (`ADMIN_REQUIRE_MFA`). Codes are single-use, five wrong codes end the attempt, and an owner or admin can reset a member's MFA.
- **Sessions:** hashed, 1 hour idle and 12 hours absolute by default (set under Project settings → Team access), listed and revocable on the Account page. A password change ends the other sessions. Account and IP lockout.
- **Roles:** owner, admin, developer, security, read_only and billing.
  - Only owners manage owners, nobody changes their own role, and the last owner is protected.
  - Role changes and disabling take effect at once, including on the member's own tokens.
- **Studio:** email sign-in, invitation and MFA-setup screens, a Members section on the Access page, and an Account page.
- **Own profile:** members change their name, change their email with a confirmation link to the new address, pick a theme, and read their own activity from the audit log.
- **Team access settings:** two-factor requirement, session length and idle timeout, and single sign-on, with a check of the identity provider before it is turned on.
- **OAuth apps:** register your own apps with a client secret and the permissions they may ask for; members approve them; narrowing or deleting an app applies to its live tokens. See [api-access.md](api-access.md#oauth-apps).
- **`bauta login`:** the CLI shows a code, a member approves it in Studio with chosen permissions, and the CLI receives a token. See [cli.md](cli.md#working-with-a-server).
- Separate from the app's own users (`auth.users`).

### Access tokens and permissions

Full guide: [access.md](access.md). Code: `src/admin/access.ts`.

- **Scoped, expiring access tokens** (`stp_pat_…`) for people and automation. They are accepted wherever the service key is, hashed at rest and shown once.
- **23 permissions** (`area:action`) and role presets: owner, admin, developer, security, read_only, billing.
- **One route policy** maps every endpoint to exactly one permission, and anything without a rule is denied. A test fails if a route has no decision.
- **No escalation:** a token creates only tokens with permissions it has, and no permission reveals the service key.
- The audit log names the token. Last use (time and IP) is recorded. Rejected tokens raise Sentinel events.
- The token is removed from requests to Edge Functions.
- Studio: sign in with a token, navigation follows its permissions, and an **Access** page creates and revokes tokens.
- Posture findings: tokens unused for 90 days, tokens with every permission.

### Admin API behind Studio

`/admin/v1/overview`, `/admin/v1/schema`, `/admin/v1/sql`, `/admin/v1/keys`, plus the auth, storage, functions, webhook and Sentinel admin APIs. Anything Studio does can be scripted.

---

## 9. Client libraries

All six clients cover database queries (filters, ordering, paging, counts, single rows, upsert, RPC), auth with automatic token refresh, storage including image transforms, realtime (table changes, broadcast, presence, automatic reconnection) and Edge Functions. Each one is tested in CI against a real BautaBase server.

| Client                      | Package / location                                             | Platforms                                                                     | Notes                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| --------------------------- | -------------------------------------------------------------- | ----------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **JavaScript / TypeScript** | `@bauta/client` 0.10.0, `packages/client` (**not yet on npm**) | Browsers, Node.js 20+, Deno, Bun                                              | No dependencies, fully typed (`createClient<Database>()` with generated types). Results are `{ data, error }` and never throw. The most complete client: every sign-in method including **passkeys** (with a plug-in for React Native and other runtimes), OAuth with PKCE, ID tokens, anonymous, MFA, session list and revoke, identity unlinking, admin API, storage buckets and signed upload URLs, channels with presence. `onAuthStateChange`; concurrent requests share one refresh. Function results come back as JSON, text or a Blob (no chunk-by-chunk streaming helper). |
| **Python**                  | `bauta`, `clients/python`                                      | Python 3.10+                                                                  | Uses `httpx` and `websockets`. Synchronous API. Password, SMS/email OTP, OAuth with PKCE, ID tokens, anonymous, MFA, admin. Pluggable session storage. Streamed function output (`functions.stream`). Realtime runs on a background thread. Errors raise `BautaError`. Checked with ruff and mypy.                                                                                                                                                                                                                                                                                  |
| **Dart / Flutter**          | `bauta`, `clients/dart`                                        | Flutter on iOS, Android, web and desktop; Dart servers                        | Pure Dart. Password, OTP, OAuth with PKCE via deep links, native ID tokens, anonymous, MFA, admin. `SessionStorage` interface (e.g. for `flutter_secure_storage`). Streamed function output. Errors throw `BautaException`.                                                                                                                                                                                                                                                                                                                                                         |
| **Kotlin / Android**        | `io.github.icofcucam:bauta-kotlin`, `clients/kotlin`           | Android API 26+, any JVM 17+                                                  | OkHttp, coroutines (`suspend` everywhere) and kotlinx.serialization with typed decoding. Password, OTP, OAuth with PKCE in a Custom Tab, Google ID tokens via Credential Manager, anonymous, MFA, admin. Auth events as a Flow. Streamed function output as a Flow.                                                                                                                                                                                                                                                                                                                 |
| **Swift**                   | Swift package, `clients/swift` (root `Package.swift`)          | iOS 15+, macOS 12+, tvOS 15+, watchOS 8+, Linux                               | No dependencies beyond Foundation; `async`/`await` and `Codable`. Password, OTP, Sign in with Apple ID tokens, OAuth with PKCE via `ASWebAuthenticationSession`, anonymous, MFA, admin. Keychain-friendly `SessionStorage`. Streamed function output. Realtime on Linux needs a libcurl with WebSocket support.                                                                                                                                                                                                                                                                     |
| **C# / .NET**               | `Bauta`, `clients/csharp` (**not yet on NuGet**)               | .NET 8+ (ASP.NET Core, Blazor, MAUI); .NET Standard 2.1 (Unity 2021.2+, Mono) | HttpClient, ClientWebSocket and System.Text.Json; `async` with cancellation everywhere. Typed rows (PascalCase ↔ snake_case). Password, OTP, anonymous, ID tokens, OAuth with PKCE, MFA, admin. `WithAccessToken` queries as the caller of an ASP.NET Core endpoint. Realtime callbacks run on the registering SynchronizationContext (Unity main thread). Streamed function output as `IAsyncEnumerable`.                                                                                                                                                                          |

Passkey sign-in is only built into the JavaScript client. Mobile apps using the other clients can sign in with passwords, codes, OAuth or ID tokens.

---

## 10. Operations

### CLI and local development

Full guide: [cli.md](cli.md). Code: `src/cli/`.

- **`bauta init`** creates `bauta/`: config, a sample migration with RLS, `seed.sql`, a sample function, and a private `.env` with generated secrets.
- **`bauta start`** runs the whole stack locally: PostgreSQL in Docker (or your own via `DATABASE_URL`), the API and Studio, migrations, the seed on the first start. Functions are deployed, then redeployed whenever you save them.
- **`db reset`, `db seed`, `stop [--delete-data]`, `status`.**
- **Migrations:**
  - `new`, `list` (applied, pending, or changed after being applied), `up`.
  - `up --dry-run` / `validate`: applies everything in a rolled-back transaction on the real target, with errors pointing at the line.
  - `diff`: drift between the database and the migrations, across tables, columns, RLS, policies, indexes, constraints, views, functions, triggers, enums and extensions. Exits 1 on drift.
- **Functions:** `new`, `list`, `deploy` (settings from `function.json`), `invoke` (as an app would), `logs`. **Secrets:** `list`, `set`, `unset`, `--env-file`.
- **`link`** to a server with a scoped access token, which is stored outside the repository. `--remote` on every command, or `BAUTA_URL` and `BAUTA_TOKEN` in CI.
- **`types`, `keys`, `whoami`.**
- Server side: `GET/POST /admin/v1/migrations` (list; apply or dry-run).

### Configuration

- All settings come from environment variables and are checked at start-up (`src/config.ts`). **Every problem is reported at once**, and the process exits with code 78.
- Production (`NODE_ENV=production`) is stricter: a JWT secret of 32+ characters is required, Sentinel can't be turned off, email confirmation needs SMTP, and Studio is off by default.
- Core settings: `PORT` (8000), `HOST`, `LOG_LEVEL`, `DATABASE_URL`, `DB_POOL_MAX` (20), `MIGRATIONS_DIR`, `CORS_ORIGINS` (default `*`), `SHUTDOWN_TIMEOUT` (20 s), `STORAGE_DIR`, `FUNCTIONS_DIR`. Full list in [configuration.md](configuration.md).
- `npm run keys` (or `node dist/keys.js` in Docker) prints the anon and service keys; `bauta keys` does the same for a CLI project.

### Health, metrics and logs

- `/health` (with version), `/health/live` and `/health/ready` (checks the database and the realtime listener; `503` when not ready).
- Prometheus metrics at `/metrics` (service key): HTTP requests and latency per route, Sentinel events by kind, blocked IPs, active rules, realtime connections, database pool (total, idle, waiting) and uptime.
- Structured JSON logs (pino), one line per request, with request id, method, redacted URL, IP, status and latency.
- `X-Request-Id` on every response. A well-formed incoming id is reused so logs line up across services, and error bodies include `request_id`.
- Graceful shutdown on `SIGTERM`: stops accepting connections, closes realtime sockets, flushes security events, and exits after `SHUTDOWN_TIMEOUT` at the latest.

### OpenAPI

- OpenAPI 3.1 description of the platform API at `GET /openapi.json` (`src/openapi.ts`). **A test fails if any route is missing from it.**

### Docker and deployment

- Multi-stage `Dockerfile` on `node:22-bookworm-slim` (Debian, because Deno needs glibc). Runs as the non-root `node` user, with a built-in health check.
- `docker-compose.yml`: PostgreSQL 16 plus BautaBase, read-only root filesystem, `no-new-privileges`, and volumes for the database, storage and functions.
- `scripts/bootstrap-roles.sql` creates a **non-superuser** owner role plus `anon`, `authenticated` and `service_role`. Start-up fails with a clear message if the roles are missing.
- Several servers can run behind a load balancer. Migrations, IP blocks, rules, events and function schedules are coordinated through Postgres.
- Backups: built in (see [Backups and recovery](#backups-and-recovery) below).

### Backups and recovery

Full guide: [backups.md](backups.md). Code: `src/backup/`.

- **Scheduled backups** (`BACKUP_SCHEDULE`, default `@daily`, cron in UTC), plus manual backups from Studio or the API. Only one server runs each scheduled backup (advisory lock).
- **What is included:**
  - The whole database: `pg_dump` custom format, from an exported REPEATABLE READ snapshot, so the backup is consistent while writes continue.
  - Exact per-table row counts, taken in the same snapshot.
  - The storage files, without the image cache.
  - A manifest with versions, migrations, and each file's size and SHA-256.
- **Encryption** with `BACKUP_ENCRYPTION_KEY`: AES-256-GCM per file, with a key derived by scrypt with a per-backup salt. Tampering makes decryption fail.
- **Restore test after every backup:**
  - checks each file's checksum (which also proves it decrypts);
  - restores into a temporary database;
  - compares every table's row count and the migrations;
  - checks the file archive;
  - records the result and the measured restore time.
  - Reports **skipped**, never "passed", when it can't run (for example, without `CREATEDB`).
- **Restore into a new database** (nothing running is touched), or **in place**:
  - typed confirmation, then an automatic safety backup;
  - maintenance mode (the API answers `503`, but health checks, Studio and the backup API keep working);
  - a single-transaction `pg_restore`;
  - a storage swap that keeps the previous files.
- **Retention:** `BACKUP_RETENTION_COUNT` (7) and `BACKUP_RETENTION_DAYS` (30). The newest backup, and the newest one that passed its restore test, are never deleted.
- **Visibility:**
  - API: `/admin/v1/backups` (list, create, show, verify, restore, delete), every action audited.
  - Studio: a **Backups** page and "Last backup" on the overview.
  - Prometheus: `bauta_backup_last_success_timestamp_seconds`, `bauta_backup_last_verify_success` and `bauta_backup_size_bytes`.
  - Posture findings when backups are off, stale, failing their restore test, or unencrypted in production.
- **Point-in-time recovery** (`PITR_ENABLED`; `src/backup/pitr.ts`):
  - WAL streamed continuously by `pg_receivewal` through a replication slot, flushed on every write. One server streams; another takes over if it stops.
  - Completed segments are compressed and encrypted into a WAL archive.
  - Physical base backups on `PITR_BASE_SCHEDULE` (weekly by default); the first is taken as soon as WAL streams.
  - Recovery to any moment, or to just before a named **restore point**. It prepares a complete PostgreSQL data directory (base backup with checksum verified, WAL without gaps, the target configured, a `RECOVERY.md`) without touching anything running.
  - **Recovery drills** start PostgreSQL on a recovered copy and prove the recovery is exact to the moment between two writes 50 ms apart, measuring the time it takes.
  - Retention by `PITR_RETENTION_DAYS`.
  - Studio section, API under `/admin/v1/backups/pitr`, Prometheus metrics, and posture checks (streaming stopped, no base backup, failed drill, leftover slot).
- **Not yet built in:** off-site destinations such as S3 (build order #7).

### Production deployment, diagnostics and upgrades

Guide: [deployment.md](deployment.md). Code: `src/cli/deploy.ts`, `src/ops/`.

- **`bauta deploy init`:** PostgreSQL (private), BautaBase (read-only, no capabilities, non-superuser database role) and Caddy (automatic HTTPS), with generated secrets split between Compose and the app. Production defaults: encrypted backups and required MFA. Optional PITR.
- **Server commands:** `node dist/index.js migrate | check | invite-owner <email> | restore-backup <id> | copy-storage <fs|s3> <fs|s3>`.
- **Diagnostics:** `GET /admin/v1/diagnostics` (`security:read`), `bauta doctor`, offline with `--env-file`. They cover configuration, database, migrations, security, disks, tools and services, each failure with its fix.
- **`bauta upgrade`:** preflight, safety backup with restore test, rehearsal of the new migrations on a restored copy, switch, wait for the new release to be ready, automatic rollback, and an exact restore as the last resort. `--rollback` undoes it on request. Every step is recorded in `.upgrade.json`.
- **Exact database replacement** (`restore-backup`): restores into a fresh database and swaps names, keeping the old one.
- CI deploys the stack for real (`--domain localhost`), checks HTTPS and the diagnostics, and upgrades between two image tags.

### CI and releases

`.github/workflows/ci.yml` runs on every push to `main` and every pull request:

- typecheck, lint, format check, unit tests, client build and `npm audit` (high severity)
- integration tests with coverage against **PostgreSQL 14, 16 and 17**
- Studio browser tests in Chromium (screenshots uploaded on failure)
- Python (ruff, mypy, pytest), Dart (analyze, format, test), Kotlin (Gradle on Java 21), Swift (Linux and macOS) and C# (.NET 8, both builds) client tests
- Docker image build

Also: CodeQL scanning (`codeql.yml`), Dependabot, and a release workflow (`release.yml`) that publishes multi-architecture images (amd64 and arm64) to GitHub Container Registry for `v*.*.*` tags.

---

## 11. Known gaps and limitations

The item-by-item comparison with Supabase's dashboard is in [the gap analysis](audit/2026-12-supabase-dashboard-gaps.md). It is being closed in batches. These are still open:

- **Hosting.** There is no multi-project hosting: you run one BautaBase instance per project.
- **Studio sign-in.** Studio members sign in with a password (and TOTP) or OpenID Connect single sign-on, not SAML or passkeys. SAML single sign-on is for your app's users.
