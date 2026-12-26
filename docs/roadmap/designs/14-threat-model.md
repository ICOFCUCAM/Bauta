# Design 14: Threat model and trust boundaries

The guides are [security.md](../../security.md) (including [deployment security gates](../../security.md#deployment-security-gates)), [deployment.md](../../deployment.md), [backups.md](../../backups.md) and [database.md](../../database.md#failover). This note is internal: `scripts/site-pages.mjs` publishes only the files listed in `DOC_GROUPS`, and nothing under `docs/roadmap/` is listed.

## Goal

> Write down what an attacker can reach, what BautaBase does about it today (with the file that does it), and what is still open. Every control below is described as the code implements it; anything not implemented is under "open gaps", not under "controls".

Scope: a deployment made by `bauta deploy init` (and `deploy add-project`, `deploy add-standby`), which is Caddy, BautaBase and PostgreSQL in Docker Compose on one server (`src/cli/deploy.ts`). Other topologies (managed PostgreSQL, another proxy) have the same boundaries with different owners.

## 1. Assets

| Asset                         | Where it lives                                                                                                                       | Why it matters                                                                                                                                                                                                 |
| ----------------------------- | ------------------------------------------------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Application data              | PostgreSQL (`public` and the app's schemas)                                                                                          | The customer's data; row level security separates its users.                                                                                                                                                   |
| User credentials and sessions | `auth.users` (scrypt hashes, `src/auth/password.ts`), `auth.refresh_tokens`, MFA secrets sealed with `SecretBox` (`src/auth/mfa.ts`) | Account takeover.                                                                                                                                                                                              |
| `BAUTA_JWT_SECRET`            | `bauta.env` (mode 0600, `deploy init`)                                                                                               | Signs HS256 tokens, including the service key; derives the keys that seal MFA secrets, function secrets and (without `VAULT_KEY`) the vault key (`src/config.ts` `vaultKeyFrom`). Its loss is full compromise. |
| Database passwords            | `.env` (postgres superuser, `bauta`, `bauta_api`), `bauta.env` (`DATABASE_URL`, `DATABASE_API_URL`)                                  | `bauta` owns the database; postgres is a superuser.                                                                                                                                                            |
| Admin credentials             | `bauta.admin_members` (scrypt), session tokens `stp_ses_…`, access tokens `stp_pat_…` stored as hashes (`src/admin/access.ts`)       | Studio and the admin API can do everything the service key can, within their permissions.                                                                                                                      |
| API keys                      | `bauta.api_keys` (`bauta_secret_…` hashed; publishable keys stored in clear, `src/admin/api-keys.ts`)                                | A secret key acts as `service_role`.                                                                                                                                                                           |
| Function secrets              | `bauta.function_secrets.value_enc`, sealed with a key derived from the JWT secret (`src/functions/routes.ts`)                        | Third-party credentials.                                                                                                                                                                                       |
| Stored files                  | `STORAGE_DIR` or S3; optionally encrypted per file (`src/storage/crypto.ts`, `STORAGE_ENCRYPTION_KEYS` or KMS)                       | Customer files.                                                                                                                                                                                                |
| Backups                       | `BACKUP_DIR`, optional off-site S3 copy (`src/backup/service.ts`, `src/backup/offsite.ts`)                                           | A complete copy of every asset above except the environment secrets.                                                                                                                                           |
| Audit trail                   | `bauta.audit_log` (append-only trigger, `migrations/0002_audit_log.sql`), `sentinel.*` events, `auth.audit_log_entries`              | Evidence after an incident.                                                                                                                                                                                    |

## 2. Actors

- **Anonymous internet client.** Holds at most the publishable/anon key (it is public by design).
- **Signed-in end user.** Holds an access token for `authenticated`; may be malicious towards other users (the tenant isolation threat).
- **Server-side application.** Holds a secret key or the service key: trusted, but its key can leak.
- **Studio member.** Owner, admin, developer, read-only and custom roles, or a scoped access token; trusted within its permissions (`PERMISSIONS` in `src/admin/access.ts`).
- **Function author.** Anyone with `functions:write` deploys code that runs on the server.
- **Operator.** Shell access to the server, the `.env` files and Docker: fully trusted, out of scope as an attacker.
- **Third parties BautaBase calls.** Webhook receivers, OAuth/SSO providers, SMTP/SMS providers, S3, a rule feed: trusted for their own function only.
- **Neighbouring project.** Another project on the same server (`deploy add-project`).

## 3. Trust boundaries

```
internet ──443──▶ Caddy ──bauta:8000──▶ BautaBase ──5432──▶ PostgreSQL ◀──replication── standby
                                         │  ├─▶ Deno processes (Edge Functions) ──egress via BautaBase──▶ internet
                                         │  ├─▶ STORAGE_DIR / S3
                                         │  ├─▶ webhooks, SMTP, SMS, OAuth (egress)
                                         │  └─▶ BACKUP_DIR ──▶ off-site S3
                                         └─ Studio (static files, same origin) in an admin's browser
```

### B1. Internet → Caddy

Controls:

- Only Caddy publishes ports (80, 443); the database and BautaBase are not published (`composeFile` in `src/cli/deploy.ts`; `deploy.test.ts` asserts the database has no `ports:`).
- HTTPS with Let's Encrypt certificates renewed by Caddy; HSTS (2 years, `includeSubDomains`), `X-Content-Type-Options`, `Referrer-Policy`, no `Server` header (`caddyfile` in `src/cli/deploy.ts`).
- The `tls` gate checks the public certificate from the server and, with `bauta gates --remote`, from outside (`src/ops/gates.ts` `checkTls`).

STRIDE:

| Threat                                         | Status                                                                                                                                                                               |
| ---------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| S: a fake server for the domain                | Mitigated by the certificate; depends on DNS and the CA.                                                                                                                             |
| T/I: traffic read or changed in transit        | HTTPS between client and Caddy. Caddy → BautaBase is plain HTTP on the Docker network.                                                                                               |
| D: volumetric floods                           | Not handled by Caddy's configuration (no request rate limits there); Sentinel limits per address once requests reach BautaBase (B2). Network-level floods need the hosting provider. |
| E: reaching the database or BautaBase directly | Not published; a host firewall is the operator's.                                                                                                                                    |

### B2. Caddy → BautaBase (the public API)

Controls:

- Client address: `TRUST_PROXY=true` in the generated `bauta.env`, safe because Caddy overwrites `X-Forwarded-For` and nothing else reaches BautaBase. The posture audit reports `proxy-not-trusted` and `proxy-trust-spoofable` when the setting does not match the traffic (`src/sentinel/auditor.ts`).
- Sentinel on every request: WAF rules (`rules/core.json`, custom rules, a signed rule feed), anomaly scoring with `SENTINEL_BLOCK_SCORE`, per-address rate limits, brute-force lockouts per account and address, automatic blocks; counters shared between servers (`src/sentinel/index.ts`, `src/sentinel/counters.ts`).
- Authentication: HS256 or asymmetric (ES256/RS256) JWTs with `kid`, revocable sessions, third-party issuers forced to `authenticated` (`src/auth/jwt.ts`, `src/auth/keys.ts`, design 11). Secret keys sent from a browser on another site are refused and marked leaked (`src/context.ts`).
- Authorisation: every database request runs in a transaction with `SET LOCAL ROLE anon|authenticated|service_role` and the claims in `request.jwt.claims`, so RLS applies (`Database.asUser` in `src/db/index.ts`). Anon and authenticated requests log in as `bauta_api` when `DATABASE_API_URL` is set; BautaBase refuses to start if that role can do more than become `anon` and `authenticated` (`apiLoginProblem`, `src/server.ts`).
- Admin routes: every `/admin/v1/*` route has an explicit permission decision (`policyFor` in `src/admin/access.ts`); `test/integration/access.test.ts` fails when a route has none.
- Request URLs are logged with credentials in the query string redacted (`redact` in `src/observability/telemetry.ts`).

STRIDE:

| Threat                                                       | Status                                                                                                                                                                              |
| ------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| S: forged tokens, `alg: none`, wrong signatures              | Refused; covered by the tenant isolation suite (`test/integration/tenant-isolation.test.ts`).                                                                                       |
| S: password guessing, credential stuffing                    | Sentinel lockouts and rate limits; optional CAPTCHA and leaked-password checks (design 11).                                                                                         |
| T/I: one user reading or changing another's rows             | RLS; the advisor reports tables without it (`rls_disabled` and related rules, `src/schema/lints.ts`); the `rls-advisor` gate fails on security errors. Policies are the customer's. |
| E: SQL injected into a customer's function escaping its role | Lands in `bauta_api`, which can read nothing (security.md, tenant isolation). Without `DATABASE_API_URL` it lands in the owner: the `api-login-role` gate fails then.               |
| E: views and `SECURITY DEFINER` functions bypassing RLS      | Reported by the advisor; not prevented.                                                                                                                                             |
| R: denying an administrative action                          | `audit()` in `src/context.ts` writes `bauta.audit_log`, which rejects UPDATE, DELETE and TRUNCATE; the `audit-log-append-only` gate checks the trigger.                             |
| I: secrets in logs                                           | URL redaction at write time; the `secrets-in-logs` gate scans the last 24 hours of `bauta.logs` and `bauta.function_logs` for key-like values and configured secrets.               |
| D: expensive queries and large bodies                        | `statement_timeout` 15 s per request (`asUser`), `SENTINEL_INSPECT_BYTES` / `SENTINEL_LARGE_BODIES`, per-address limits.                                                            |

### B3. BautaBase → PostgreSQL

Controls:

- BautaBase logs in as `bauta`, a non-superuser owner with `CREATEDB` (and `REPLICATION` with PITR), created by `INITDB` in `src/cli/deploy.ts`; the superuser password is used only by the image's first start. Diagnostics warn about a superuser (`src/ops/diagnostics.ts` `db-superuser`); the `database-role` gate fails.
- The database is reachable only on the Compose network. The `database-network-exposure` gate reads `listen_addresses`, `inet_server_addr()` and, when the role may, `pg_hba_file_rules`, and says `unknown` when it cannot tell (the generated deployment: `listen_addresses='*'` in the image, hba not readable by `bauta`).
- TLS to the database is optional: `sslmode` in `DATABASE_URL`, `DATABASE_REQUIRE_TLS` refuses to start without it (`src/server.ts` `requireTls`); the audit reports `database-no-tls` for non-local connections (`src/db/tls.ts`).
- The vault key is passed as a session setting on BautaBase's connections only, not stored in the database (`vaultSettings`, `Database` constructor in `src/db/index.ts`); read-only SQL runs on connections without it (`connectWithoutSecrets`).

STRIDE:

| Threat                                                   | Status                                                                                                                                     |
| -------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------ |
| S: someone else logging in as `bauta`                    | Random 32+ character passwords from `deploy init`; the `weak-credentials` gate checks passwords in the URLs and, as superuser, MD5 hashes. |
| T/I: sniffing on the Docker network                      | Plain TCP unless TLS is configured; the network is local to the host.                                                                      |
| E: `bauta` reading files or running programs on the host | Not a superuser in the generated deployment. With a superuser `DATABASE_URL` this boundary is gone.                                        |
| R: changes made directly in SQL                          | Not audited by BautaBase (only actions through its API are). `bauta migration drift` shows schema changes made outside migrations.         |

### B4. Studio admins (browser → admin API)

Controls:

- Studio is static files on the same origin with a strict CSP: scripts only from `'self'`, no inline code, `frame-ancestors 'none'` (`STUDIO_CSP` in `src/studio/serve.ts`). Its credential is kept in `sessionStorage`, never `localStorage` (`studio/app/api.js`).
- Members sign in with a password (scrypt) and, by default in production, must use TOTP (`ADMIN_REQUIRE_MFA`, `src/config.ts`); sessions have an idle limit (`src/admin/access.ts`); SSO for members (`src/admin/member-sso.ts`).
- Permissions per role and per token; tokens can be limited to address ranges (`allowed_cidrs`), expire (90 days by default), and are stored as hashes (`src/admin/access.ts`). The audit reports never-expiring, unused and all-permission tokens and owners without MFA (`src/sentinel/auditor.ts`).
- The service key is never handed to an access token (`/admin/v1/keys` returns only the anon key, `src/admin/access.ts`).

STRIDE:

| Threat                                     | Status                                                                                                         |
| ------------------------------------------ | -------------------------------------------------------------------------------------------------------------- |
| S: stolen member password                  | MFA required in production; the `weak-credentials` gate tests owner and admin hashes against common passwords. |
| T: XSS in Studio leaking the session       | CSP blocks inline and third-party scripts; a stored XSS through `'self'` scripts is not excluded.              |
| R: an admin denying a change               | Audit log with actor, address and request id.                                                                  |
| E: a narrow token reaching a broader route | Per-route decisions with a test that every route has one.                                                      |
| E: `sql:write` members                     | Run SQL as the owner by design: equivalent to database owner access.                                           |

### B5. Edge Functions (customer code on the server)

Controls (`src/functions/runtime.ts`):

- One Deno process per request (or pre-started for exactly one request), `--no-prompt`, `--cached-only`, read access only to the function's own file, network access only to BautaBase's local egress gateway, environment variables only those declared plus the function's secrets, a heap limit (`memory_mb`) and a timeout.
- Outbound calls go through the gateway: `allowed_hosts` per function, `FUNCTIONS_DEFAULT_OUTBOUND` (`none` is the production default), and the webhook SSRF rules (`validateWebhookUrl`). Egress is logged per invocation (`bauta.function_logs.egress`).
- Function secrets are sealed in the database and can be scoped to some functions only.

STRIDE:

| Threat                               | Status                                                                                                             |
| ------------------------------------ | ------------------------------------------------------------------------------------------------------------------ |
| I: exfiltrating data to the internet | Limited by `allowed_hosts` and the default-outbound setting; the audit reports `functions-open-egress`.            |
| E: escaping Deno to the host         | Relies on Deno's permission system; there is no OS-level sandbox (container, seccomp, separate user) per function. |
| E: using the service key             | Only if the function opts in (`BAUTA_SERVICE_ROLE_KEY` is readable only when given).                               |
| D: exhausting CPU or memory          | Heap limit, timeout and a concurrency cap (`acquire`); CPU time is not limited separately.                         |

### B6. Storage

Controls:

- Access through `storage.objects` RLS policies, as Supabase; public buckets reported by the audit (`public-bucket:*`).
- Uploads checked for content that doesn't match its type (`SENTINEL_UPLOAD_CHECKS`) and optionally scanned with ClamAV (`src/sentinel/uploads.ts`).
- Files served with `X-Content-Type-Options: nosniff`, a sandboxing CSP and `Content-Disposition` (`src/storage/routes.ts`).
- Optional per-file envelope encryption with AES-256-GCM segments (`src/storage/crypto.ts`).

STRIDE: tampering and disclosure follow the policies; files a user may upload anywhere are a documented limit of the default policy (security.md); stored files on disk are readable by whoever reads `STORAGE_DIR` unless encryption is on.

### B7. Webhooks and other egress

Controls (`src/webhooks/index.ts`, `src/storage/outbound.ts`):

- URLs must be http(s), https in production, without credentials, and not private, loopback or internal addresses; the check is repeated on every resolved address at connect time (`guardedLookup`), so DNS rebinding doesn't work. `WEBHOOK_ALLOW_PRIVATE_NETWORKS` turns this off and is reported by the audit.
- Deliveries are signed (`x-bauta-signature: t=…,v1=HMAC-SHA256`), with a hard deadline per delivery and a cap on the response read.
- Redirects in administrator-typed fetches are followed manually, each hop checked (`guardedFetch`).

STRIDE: S (receivers verify the signature; BautaBase can't force them to), I (payloads go to whatever URL an admin with `webhooks:write` sets), D (deadline and backoff).

### B8. Backups and off-site copies

Controls (`src/backup/*`):

- Daily backups by default in `deploy init`, encrypted with AES-256-GCM under a key derived by scrypt from `BACKUP_ENCRYPTION_KEY` (`src/backup/crypto.ts`); a manifest with SHA-256 per file; each backup test-restored into a temporary database when the role has `CREATEDB`.
- Off-site copies to S3 (`BACKUP_S3_*`); diagnostics warn when they are not encrypted.
- The `backups` gate fails without a schedule, without a completed backup, or when the latest restore test did not pass.

STRIDE:

| Threat                          | Status                                                                                                                                                |
| ------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------- |
| I: a stolen backup              | Unreadable without `BACKUP_ENCRYPTION_KEY`. With it, sealed values (MFA, function secrets) still need `BAUTA_JWT_SECRET`, which is not in the backup. |
| T: a changed backup             | GCM authentication and per-file SHA-256.                                                                                                              |
| D: backups lost with the server | The default volume is on the same disk; diagnostics warn (`backups-same-disk`); off-site copies are opt-in.                                           |
| R: a deleted off-site copy      | BautaBase does not use S3 object lock; deletion protection is the bucket's.                                                                           |

### B9. Standby and failover

Controls (`src/cli/deploy-standby.ts`, `src/db/failover.ts`):

- A `replicator` role with a random password and a `host replication replicator all scram-sha-256` line; across two servers, the database port is bound only to the private addresses given (`--primary-ip`, `--standby-ip`).
- Which server is primary is decided by PostgreSQL timelines, not by a flag; automatic failover only promotes a standby that has lost the primary too. Failover routes need `backups:restore` (`src/admin/access.ts`).

STRIDE: S (a host on the private network that learns the replication password can stream the whole database), I (replication traffic is not configured for TLS by `deploy add-standby`), D (a wrong promotion is limited by the "standby lost it too" rule).

### B10. Several projects on one server

Controls (`src/cli/deploy-projects.ts`): each project has its own PostgreSQL, BautaBase, secrets, volumes and backups; databases sit on project-private Docker networks; only the BautaBase containers join the shared `bauta-edge` network that Caddy uses; memory limits per container.

STRIDE: projects share the host kernel, Docker daemon, Caddy and the `bauta-edge` network. A compromised BautaBase container can reach other projects' BautaBase containers on that network (their public API, which it could also reach from the internet) but not their databases. CPU is not limited per project.

## 4. What the gates check

`bauta gates` (`src/ops/gates.ts`) turns the boundaries above into ten machine-readable gates: `database-role` (B3), `database-network-exposure` (B1, B3), `rls-advisor` (B2), `secrets-in-logs` (B2), `tls` (B1, B3), `weak-credentials` (B3, B4), `backups` (B8), `sentinel` (B2), `api-login-role` (B2), `audit-log-append-only` (B2, B4).

## 5. Open gaps

1. **Caddy → BautaBase and BautaBase → PostgreSQL are plain TCP** on the Docker network in the generated deployment. Acceptable on one host; not across hosts.
2. **Replication traffic** between primary and standby is not configured for TLS by `deploy add-standby`; across two servers it relies on the private network.
3. **Network exposure is partly invisible.** From a non-superuser connection BautaBase can't read `pg_hba.conf` or see Docker port mappings and firewalls; the gate says `unknown` rather than `pass` for the generated deployment.
4. **No OS-level sandbox for Edge Functions** beyond Deno's permissions (no per-function user, seccomp or container), and no CPU-time limit.
5. **The audit log is append-only against the application, not against a superuser**, who can drop the trigger; there is no hash chain or external write-once copy built in (log drains can ship it).
6. **SQL run directly in the database** (Studio SQL editor with `sql:write`, or `psql`) is not recorded in BautaBase's audit log statement by statement.
7. **No rate limiting at Caddy**; floods are handled per address by Sentinel inside BautaBase, after TLS and HTTP parsing.
8. **Off-site backups are not write-once**: a leaked S3 key can delete them.
9. **Multi-project isolation is container-level**, sharing the kernel, Docker daemon and Caddy; CPU is not limited per project.
10. **The secrets scan is a sample**: the last 24 hours, up to 20,000 rows per table, known patterns only; secrets in other tables (for example customer tables) or in the PostgreSQL server log are not scanned.
11. **Weak-password checks are partial**: SCRAM hashes can't be tested, and `pg_authid` is only readable by a superuser.
