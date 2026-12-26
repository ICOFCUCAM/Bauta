# Master mandate: audit, target architecture and implementation register

This document answers the "Master architectural transformation and Studio redesign mandate". It is
the first deliverable the mandate asks for: an audit of the code as it is, then the architecture,
design direction, implementation sequence and acceptance criteria. Everything below was checked
against the code and its tests on branch `claude/master-mandate` (from `claude/transformation-plan`,
commit 2f66c61). Menus and documents were not taken as evidence.

How the audit was done: six read-only reviews, one per area (control plane; database and API;
identity and security; storage, realtime and functions; AI, observability and recovery; Studio and
developer experience). Each finding below cites the file and the test it rests on. The most serious
findings were then re-read in the code before they were written down here.

**The mandate's limits apply throughout.** Nothing in this register deletes an existing system,
makes a destructive database change, migrates a production workload, changes a public API contract,
changes a security boundary without a written review, or adds infrastructure spend. Items that need
any of those are in [Part 9](#part-9-decisions-that-need-the-owner) and are not built until the
owner says so. "Public API contract" is read as: an existing route, field, default or behaviour that
clients rely on. A new route or a new optional field is additive and is listed, not held back.

## Contents

1. [Summary](#part-1-summary)
2. [Capability register](#part-2-capability-register)
3. [Competitive comparison](#part-3-competitive-comparison)
4. [Current and target architecture](#part-4-current-and-target-architecture)
5. [Security integration architecture](#part-5-security-integration-architecture)
6. [Studio: design system, navigation, Overview and topology](#part-6-studio)
7. [Developer experience and compatibility](#part-7-developer-experience-and-compatibility)
8. [Deployment model and DeployPro](#part-8-deployment-model-and-deploypro)
9. [Decisions that need the owner](#part-9-decisions-that-need-the-owner)
10. [Implementation register (phases M1–M6)](#part-10-implementation-register)
11. [Testing strategy and production-readiness criteria](#part-11-testing-strategy-and-acceptance-criteria)

---

## Part 1. Summary

BautaBase is a broad, real platform: 236 TypeScript modules, 69 migrations, 62 Studio pages, client
libraries in seven languages and integration tests on PostgreSQL 14, 16 and 17. The audit found
**no fabricated metrics, no placeholder screens and no "coming soon" text**. Every number Studio
shows comes from an API, and missing data shows as "—".

What the audit did find, in order of weight:

1. **Security defects that need fixing now** (Part 5). The worst:
   - The Studio SQL editor runs on the shared connection pool and never resets session state, so
     a `SET ROLE anon` there can follow the connection into BautaBase's own queries.
   - The AI policy tester runs SQL the model wrote as the database owner, and `AI_ALLOW_DATA=false`
     leaks row values through error messages.
   - A `developer` member can make themselves owner, through `sql:write` or through an Edge
     Function deployed with the service key.
   - Auth HTTPS hooks skip the SSRF guard; database webhook secrets are stored in plain text;
     generated deployments trust `X-Forwarded-For` from every container on the shared network.
2. **Correctness bugs.** Realtime broadcasts of 8,000 bytes or more fail inside `pg_notify` though
   the setting allows 3 MiB. Workflow queue messages are deleted when their run fails for good.
   The REST schema cache is never refreshed on other servers or after DDL run outside Studio.
3. **Recovery is weaker than it looks.** Point-in-time recovery is off by default and its WAL
   archive never leaves the server. Recovery drills never run on their own. There is no written
   disaster-recovery plan with recovery-point and recovery-time objectives.
4. **Architecture.** Each BautaBase project is one process holding the data plane and the management
   plane together, with no control plane above it. That keeps projects independent (a strength to
   keep) but leaves no central management, no named environments and no provisioning API.
5. **Studio** already uses warm neutral surfaces and forest/emerald accents. It has four navigation
   groups, not six, no spacing or type tokens, simple charts, and a topology that is a static map.
6. **Developer experience.** Seven SDKs are tested in CI, but the framework quickstarts (Next.js,
   Vue, SvelteKit and the rest) are never run, and the Supabase compatibility suite leaves out
   functions, presence, OAuth, MFA, TUS uploads and image transforms.

**There is no DeployPro integration in the code.** Part 8 sets out what BautaBase can offer DeployPro
and what is needed from the owner to build it.

## Part 2. Capability register

Status codes, as the mandate defines them:

| Code  | Meaning                                                       |
| ----- | ------------------------------------------------------------- |
| **V** | Implemented and verified (code plus a test that exercises it) |
| **I** | Implemented but incomplete                                    |
| **U** | Present in the UI but not functionally implemented            |
| **P** | Partially integrated                                          |
| **M** | Missing                                                       |
| **A** | Architecturally insufficient                                  |
| **S** | Requires security remediation                                 |
| **O** | Requires performance optimisation                             |

No item was found in state **U**: every Studio screen the audit opened is backed by a working API.

Gap references in the last column (for example `M1.3`) point to the implementation register in
Part 10. `D-n` points to a decision in Part 9.

### A. Infrastructure control plane and tenancy

| Item                                        | Status | Evidence                                                                                                 | Gap                                                                                                                      | Plan             |
| ------------------------------------------- | ------ | -------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------ | ---------------- |
| Project provisioning                        | I      | `src/cli/deploy-projects.ts:334` `addProject`; test `deploy-projects.test.ts:45`                         | CLI and files only; no API, no desired state, no rollback if `compose up` fails; never brought up live in CI             | M6.4, D-1        |
| Organisation management                     | I      | `migrations/0073_organisation.sql`, `src/admin/org.ts`; test `organisation.test.ts:68`                   | Sign-in (SSO) only: no org-wide members, policies, inventory or key rotation                                             | D-2              |
| Multi-tenancy                               | A      | One full stack per tenant (`deploy-projects.ts:121`)                                                     | Density ceiling (about 2 GB a project); no shared tenancy model                                                          | D-1              |
| Environments (dev/staging/prod)             | M      | Only `NODE_ENV`; branches act as previews                                                                | No named, promotable environments                                                                                        | M4.6             |
| Infrastructure provisioning                 | M      | Operator prepares hosts                                                                                  | No IaC (Terraform N5), no host inventory                                                                                 | D-7              |
| Resource allocation                         | I      | `mem_limit` in add-project (`deploy-projects.ts:144`)                                                    | `deploy init` sets no limits; no CPU, pids, disk or connection quotas                                                    | M6.3             |
| Deployment orchestration                    | I      | `src/ops/upgrade.ts` (backup, rehearsal, switch, rollback); tests `upgrade.test.ts`, CI e2e `ci.yml:132` | Single host; each app server upgraded by hand                                                                            | M6.4             |
| Regional infrastructure                     | M      | Only the S3 `REGION` setting                                                                             | No regions or placement                                                                                                  | D-6              |
| Service lifecycle                           | I      | Pause (`MAINTENANCE_MODE`), restart, upgrade, remove-project                                             | No lifecycle states; pause frees no resources                                                                            | M6.4             |
| Infrastructure policies                     | I      | Deployment gates `src/ops/gates.ts`; hardened containers                                                 | Per project only; nothing fleet-wide                                                                                     | D-2              |
| Project isolation                           | S      | Separate DB, roles, secrets, networks (`deploy-projects.ts:12`)                                          | `TRUST_PROXY=true` on a shared `bauta-edge` network lets one project forge client IPs to another; no live isolation test | **M1.6**, M6.4   |
| Management plane separate from data plane   | A      | Studio and `/admin/v1` share the process and pool with the data API                                      | No separate listener or service                                                                                          | M1.1 (pool), D-1 |
| Running apps independent of a control plane | V      | Registry is a read-only file (`src/admin/projects.ts:36`); test `projects-list.test.ts:46`               | Keep this property in any future control plane                                                                           | —                |
| Central management                          | M      | Project switcher links only                                                                              | No cross-project dashboard                                                                                               | D-1              |
| Several projects on one host                | V      | `deploy-projects.ts`; tests `deploy-projects.test.ts`, `projects-list.test.ts`                           | Single host only                                                                                                         | —                |
| Independent project databases               | V      | `db` service per project                                                                                 | Image tag `postgres:17-alpine` floats; root `docker-compose.yml` still on 16                                             | M6.3             |
| Dedicated deployment                        | V      | `deploy init`; CI e2e                                                                                    | —                                                                                                                        | —                |
| External S3-compatible storage              | V      | `STORAGE_BACKEND=s3`; test `storage-s3.test.ts` (fake S3)                                                | Not tested against a real provider                                                                                       | —                |
| Horizontal scaling                          | I      | Leader election and LISTEN/NOTIFY (`src/coordination.ts`); `add-app-server`                              | Manual, untested live; DB single writer                                                                                  | M6.4             |
| Monitoring across projects                  | I      | Per project (topology, capacity)                                                                         | No host or fleet view                                                                                                    | M4.4             |
| Recovery of a whole host                    | I      | Per-project backups, PITR, failover                                                                      | Nothing covers Caddy, the registry and all projects together                                                             | M2.4             |

### B. Database intelligence

| Item                              | Status | Evidence                                                                                   | Gap                                                                                               | Plan           |
| --------------------------------- | ------ | ------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------- | -------------- |
| Native PostgreSQL                 | I      | Deploy uses PostgreSQL 17; CI on 14/16/17 (`ci.yml:48`)                                    | Stock image: no pgvector, pg_cron, hypopg; `pg_stat_statements` not preloaded; root compose on 16 | M6.3, D-3      |
| Database administration           | V      | `src/schema/routes.ts:320-591`, `database-depth.ts`; tests `database*.test.ts`             | —                                                                                                 | —              |
| Schema visualisation              | V      | ERD in `studio/app/pages/database.js:268`; e2e `studio.test.ts:805`                        | Read-only; no saved layouts or filtering                                                          | M4.7           |
| Table and relationship management | I      | DDL built in the browser (`tables.js:1948`) through the preview flow                       | No server-side typed DDL API for CLI, MCP and platform use                                        | M6.6           |
| SQL editor                        | S + O  | `src/admin/routes.ts:315-430`                                                              | Shared pool, session state never reset; whole result read into memory before the 1,000-row cut    | **M1.1**       |
| Query plans                       | V      | `POST /admin/v1/database/explain`; test `database.test.ts`                                 | Cannot explain as `anon`/`authenticated`; no plan history                                         | M6.6           |
| Index management                  | I + O  | Lints `src/schema/advisor.ts:105`; workload advisor `src/observability/indexes.ts`         | Advisor builds a real index on the primary to measure it, from a GET; no create-index API         | M6.2, D-3      |
| Query performance analysis        | I      | `/admin/v1/database/query-performance`                                                     | Empty by default (not preloaded); no snapshots, so no regression tracking                         | M6.3           |
| Migrations                        | V      | `src/db/migrate.ts` (lock, checksums, down files); tests `database.test.ts`, `cli.test.ts` | No `lock_timeout` when applying; no API-impact check                                              | M2.6, M6.1     |
| Branching                         | I      | `src/branches/service.ts`; tests `branches*.test.ts`                                       | Shares the primary's compute; data copies are full and unmasked; auth/storage not branched        | M6.7, D-8      |
| Connection pooling                | V      | `src/pooler/index.ts`; test `pooler.test.ts`                                               | Same process and event loop as the API                                                            | D-1            |
| Extensions                        | I      | `GET /admin/v1/database/extensions`                                                        | Catalogue limited by the stock image                                                              | D-3            |
| Statistics                        | V      | `/admin/v1/database/statistics`; sampler                                                   | No wraparound-age or bloat series                                                                 | M3.5           |
| Resource monitoring               | I      | `src/observability/sampler.ts`                                                             | Process metrics only; nothing from the database host, `pg_stat_io` or `pg_stat_wal`               | M3.5           |
| Replication                       | V      | `/admin/v1/database/replication`, `src/db/failover.ts`; tests `failover.test.ts`           | No synchronous or quorum setting                                                                  | —              |
| Read replicas                     | I      | `src/db/replicas.ts`; test `replicas.test.ts`                                              | Only REST table reads routed; RPC GET and GraphQL stay on the primary                             | M6.5           |
| Point-in-time recovery            | I      | `src/backup/pitr.ts`; tests `pitr.test.ts`, e2e `pitr.test.ts`                             | Off by default; archive stays on the host; drills manual                                          | **M2.1, M2.2** |
| Backup verification               | V      | `src/backup/service.ts:788-875`; test `backups.test.ts:95`                                 | Test restore competes with production I/O; silently skipped without CREATEDB                      | M2.3           |
| Sharding / write scaling          | M      | Recheck TSV row 356 (Multigres)                                                            | —                                                                                                 | D-6            |

### C. API infrastructure

| Item                              | Status | Evidence                                                                                     | Gap                                                                                                               | Plan           |
| --------------------------------- | ------ | -------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------- | -------------- |
| Generated REST API                | I + O  | `src/rest/routes.ts`, `query.ts`, `embed.ts`; tests `api.test.ts`, `supabase-compat.test.ts` | Schema cache never invalidated across servers or after outside DDL; 6–7 round trips a request; only `count=exact` | **M1.8**, M6.1 |
| GraphQL                           | V + O  | `src/graphql/`; tests `graphql.test.ts`                                                      | To-many relations are N+1; no cost limit or subscriptions                                                         | M6.5           |
| OpenAPI                           | I      | `src/openapi.ts` (platform routes, hand-written); test `platform.test.ts:20`                 | No OpenAPI for user tables; spec not checked against handlers                                                     | M5.5 (done)    |
| API key management                | V      | `src/admin/api-keys.ts`; tests `api-access.test.ts`, `leaked-keys.test.ts`                   | No scoped or expiring keys; legacy JWT keys never expire                                                          | D-11           |
| JWT validation                    | V      | `src/auth/jwt.ts:171-252`; test `auth-security.test.ts`                                      | Own tokens not audience-checked                                                                                   | —              |
| API versioning policy             | M      | `/v1` prefixes only                                                                          | No deprecation headers or contract-change gate                                                                    | M6.1, D-12     |
| Rate limiting                     | I      | Sentinel per-IP fixed window, shared counters; tests `api.test.ts`, `coordination.test.ts`   | No per-key, per-user or per-route limits                                                                          | M6.8           |
| Request validation                | A      | Hand-checked bodies; 2 MB limit                                                              | No schema validation                                                                                              | M5.5 (done)    |
| API gateway                       | A      | One Fastify process plus Caddy                                                               | No per-route policy layer                                                                                         | D-1            |
| Request tracing                   | I      | traceparent in and out, DB and function spans; test `observability.test.ts:154`              | Not carried into webhooks, Realtime or Postgres; `traceparent` missing from CORS headers; no OTLP trace export    | M3.4           |
| API analytics                     | I      | `bauta.request_stats` rollups                                                                | No per-table, per-key or per-client breakdown                                                                     | M3.5           |
| Service-to-service auth           | A      | Functions get the full service key                                                           | No short-lived scoped workload identity                                                                           | D-10           |
| API explorer                      | V      | `studio/app/pages/api-explorer.js`; e2e `studio.test.ts:1042`                                | REST only                                                                                                         | —              |
| Type generation                   | I      | `/rest/v1/_types` (TypeScript only); test `typegen.test.ts`                                  | No Python, Dart, Swift, Kotlin, C# output                                                                         | M5.4           |
| Schema change ↔ API compatibility | M      | `src/schema/diff.ts` grades data and locks only                                              | No detection of breaking changes for API consumers                                                                | M6.1           |

### D. Identity and access

| Item                              | Status | Evidence                                                                              | Gap                                                                        | Plan          |
| --------------------------------- | ------ | ------------------------------------------------------------------------------------- | -------------------------------------------------------------------------- | ------------- |
| Email and password                | V      | `src/auth/routes.ts:220,449`; tests `auth-flows.test.ts`, `api.test.ts:74`            | —                                                                          | —             |
| Passwordless, magic links, OTP    | V      | `otp.ts`, `sms.ts`, `passkeys.ts`, `web3.ts`; tests `auth-flows`, `phone`, `passkeys` | —                                                                          | —             |
| Social OAuth (21 providers)       | V      | `src/auth/providers.ts`, `oauth.ts`; tests `oauth*.test.ts`, `oidc.test.ts`           | —                                                                          | —             |
| SAML 2.0 for end users            | V      | `src/auth/sso.ts`; test `sso.test.ts:132`                                             | No Single Logout, encrypted assertions or signed requests                  | D-9           |
| Enterprise SSO for Studio members | I      | OIDC only (`src/admin/member-sso.ts`)                                                 | No SAML, SCIM or group → role mapping                                      | D-9           |
| MFA                               | V      | `src/auth/mfa.ts`; tests `mfa.test.ts`, `passkeys.test.ts:143`                        | End users have no recovery codes                                           | M1.12         |
| Sessions and devices              | V      | `session.ts`, `devices.ts`; tests `auth-flows.test.ts:262`, `device-trust.test.ts`    | Members have no device list                                                | —             |
| Identity linking                  | I      | Unlink `oauth.ts:595`; automatic link on verified email                               | No manual link endpoint; unlink untested                                   | M1.12         |
| User administration               | V      | `routes.ts:982-1165`, `data-subject.ts`; tests `auth-admin`, `data-subject`           | —                                                                          | —             |
| Organisation membership           | I      | Org IdP only                                                                          | No central membership                                                      | D-2           |
| RBAC                              | S      | `src/admin/access.ts:133-173`; test `access.test.ts:45` (every route decided)         | `developer` → owner through `sql:write` and through a service-key function | **D-4**, M1.2 |
| Custom roles                      | S      | `src/admin/custom-roles.ts`; `CUSTOM_ROLE_EXCLUDED` excludes `sql:write`              | `functions:write` still allows the service-key path                        | **D-4**       |
| Custom claims                     | V      | `hooks.ts:150`; test `auth-flows.test.ts:114`                                         | —                                                                          | —             |
| Auth hooks                        | S      | `src/auth/hooks.ts:194,236` plain `fetch`                                             | Skips the SSRF guard; follows redirects                                    | **M1.4**      |
| Account recovery                  | V      | `/recover`; tests `auth-flows.test.ts:166`                                            | No self-service after losing an MFA factor                                 | M1.12         |
| Auth audit trail                  | I      | `auth.audit_log_entries`; test `auth-audit-trail.test.ts`                             | Not hash-chained or append-only (done in M1.17)                            | M1.17         |

### E. Storage

| Item                          | Status | Evidence                                                                         | Gap                                                                              | Plan       |
| ----------------------------- | ------ | -------------------------------------------------------------------------------- | -------------------------------------------------------------------------------- | ---------- |
| Object storage                | V      | `src/storage/engine.ts`, `backends.ts`; tests `storage-*.test.ts`                | —                                                                                | —          |
| S3-compatible API             | I      | `src/storage/s3-api.ts:225-288`; tests `storage-uploads.test.ts`                 | No versions, Object Lock, tagging or checksums through S3                        | M6.9       |
| Buckets                       | V      | Quotas, CORS, versioning, retention per bucket                                   | —                                                                                | —          |
| Versioning                    | I      | Trigger in `0015_storage_platform.sql:95`; test `storage-platform.test.ts:74`    | Locks don't follow versions; service key only; no count limit                    | M6.9       |
| Multipart and resumable (TUS) | V      | `s3-api.ts:276`, `tus.ts`; tests `storage-uploads.test.ts`                       | No TUS concatenation                                                             | —          |
| Signed URLs                   | V      | `signing-keys.ts`; tests `storage-buckets-keys`, `images`                        | —                                                                                | —          |
| Access policies (RLS)         | V      | Tests `storage-platform:392`, `storage-uploads:424`                              | —                                                                                | —          |
| Lifecycle rules               | I      | `src/storage/workers.ts:22-125`; test `storage-workers.test.ts:90`               | Delete, move, expire versions only                                               | —          |
| Transformations               | I      | `src/images/service.ts`; test `images.test.ts`                                   | No crop, rotate, watermark                                                       | —          |
| Image optimisation            | O      | `format=auto`; disk cache                                                        | Transform cache has no overall size limit                                        | M6.10      |
| CDN integration               | V      | Cache tags, purge queue (`workers.ts:311`); test `storage-workers.test.ts:186`   | Failing purges not reported                                                      | M3.3       |
| Analytics and quarantine      | V      | `logs.ts`, `quarantine.ts`; tests `storage-quarantine.test.ts`                   | —                                                                                | —          |
| Malware scanning              | S      | ClamAV INSTREAM (`src/sentinel/uploads.ts`); test `sentinel-uploads.test.ts:169` | Files over 25 MiB and uploads during a ClamAV outage stored unscanned; no rescan | M1.11, D-5 |
| External providers            | I      | `fs` or one S3 endpoint per server                                               | No backend per bucket, no GCS/Azure                                              | —          |
| Metadata and data planes      | A      | Bytes always pass through the API process                                        | No presigned redirects; no storage-only nodes                                    | D-13       |

### F. Realtime and events

| Item                    | Status        | Evidence                                                                                         | Gap                                                                                                                       | Plan     |
| ----------------------- | ------------- | ------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------- | -------- |
| WebSocket connections   | V             | `src/realtime/index.ts`, `phoenix.ts`; tests `realtime-*.test.ts`, `channels.test.ts`            | —                                                                                                                         | —        |
| Database change feeds   | O             | `index.ts:240-282` re-reads each row once per subscriber, sequentially; dispatch fire-and-forget | Cost grows with subscribers; UPDATE may arrive before INSERT; no resume; DELETE ids reach anyone who may SELECT the table | M6.11    |
| Broadcast               | S (bug)       | `channels.ts:327` `pg_notify`                                                                    | Payloads of 8,000 bytes or more fail though the setting allows 3 MiB                                                      | **M1.5** |
| Presence                | V             | `channels.ts:63-76`; tests `channels.test.ts:97,117`                                             | Not tested on two servers                                                                                                 | M6.11    |
| Durable event stream    | P             | Pipelines read a replication slot (`src/pipelines/`)                                             | No consumer-facing log with offsets and resume                                                                            | D-14     |
| Database webhooks       | S             | `src/webhooks/index.ts` (SSRF guard, HMAC); tests `webhooks.test.ts`                             | Signing secret and headers stored in plain text                                                                           | **M1.7** |
| Delivery guarantees     | I             | Webhooks at least once; Realtime at most once                                                    | Not documented per subsystem; workflow retries carry no idempotency key                                                   | M2.7     |
| Durable queues          | I             | pgmq-compatible SQL (`0021_vault_queues.sql`); test `vault-queues.test.ts`                       | No dead-letter queue or read-count limit; depth not sampled                                                               | M2.5     |
| Retries                 | I             | Webhooks, workflows, CDN, replication                                                            | Scheduled functions and SQL cron never retried                                                                            | M2.7     |
| Dead-letter handling    | S (data loss) | `src/workflows/index.ts:437` `finishQueueMessage`                                                | Messages whose run failed for good are deleted                                                                            | **M1.9** |
| Scheduled jobs          | I             | Three schedulers, each runs once across servers                                                  | No shared view or retry policy                                                                                            | M2.7     |
| Event monitoring        | I             | `/admin/v1/observability/{realtime,webhooks,functions}`                                          | No queue backlog or workflow failure alerts                                                                               | M3.3     |
| Realtime across servers | A             | LISTEN/NOTIFY fan-out                                                                            | Untested on two servers; 8 KB payload limit; one global commit lock                                                       | M6.11    |

### G. Functions

| Item                                | Status | Evidence                                                                            | Gap                                                           | Plan  |
| ----------------------------------- | ------ | ----------------------------------------------------------------------------------- | ------------------------------------------------------------- | ----- |
| Deno functions                      | V      | `src/functions/runtime.ts`; tests `functions.test.ts`, `function-templates.test.ts` | —                                                             | —     |
| Runtime isolation                   | A + S  | Deno permissions only (`runtime.ts:617-633`); escape tests `functions.test.ts:132`  | Same OS user as the server; no namespaces, cgroups or seccomp | D-10  |
| Deployment, versions, previews      | V      | `src/functions/routes.ts`; tests `function-ops.test.ts`, `function-limits.test.ts`  | No percentage rollout                                         | —     |
| Environment variables               | I      | Secrets become env vars                                                             | No plain (non-secret) variables                               | M6.12 |
| Encrypted secrets                   | I      | SecretBox, versioned and scoped                                                     | Key derived from `JWT_SECRET`                                 | D-15  |
| Logs and metrics                    | V      | `function_logs`, `/stats`; tests `function-invocations.test.ts`                     | No memory per invocation; no cold/warm split                  | M3.5  |
| Scheduled execution                 | V      | `scheduler.ts`; test `functions.test.ts:485`                                        | No retries                                                    | M2.7  |
| Resource limits                     | I      | Timeout, CPU (Linux), egress budget, concurrency                                    | Memory limited by V8 heap only                                | D-10  |
| Egress policy                       | V      | `function-limits.test.ts:133-190`                                                   | Calls to the own origin, including `/admin/v1`, bypass it     | M1.3  |
| Other runtimes (Node, Python, Wasm) | M      | Register N1                                                                         | —                                                             | D-16  |

### H. AI and vectors

| Item                         | Status | Evidence                                                                                                           | Gap                                                                              | Plan      |
| ---------------------------- | ------ | ------------------------------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------- | --------- |
| pgvector                     | I      | `src/storage/vectors.ts:162-181` with a plain-SQL fallback; pgvector test skipped when absent                      | Default image has no pgvector                                                    | D-3       |
| Vector indexing              | O      | `ensureHnsw` builds a non-concurrent index inside the first query                                                  | Blocks writes during the build                                                   | M6.13     |
| Similarity search            | V      | Cosine, L2, dot product; test `storage-buckets-keys.test.ts:135`                                                   | Exact fallback scans all vectors                                                 | —         |
| Embedding storage            | V      | `0038_storage_buckets_keys.sql`                                                                                    | Service role only                                                                | —         |
| Semantic search from text    | M      | Caller must supply the vector                                                                                      | Needs an embedding provider                                                      | D-17      |
| Embedding pipelines          | M      | Register N3                                                                                                        | —                                                                                | D-17      |
| Model integrations           | I      | `@anthropic-ai/sdk` in `src/ai/assistant.ts`                                                                       | No provider interface, no spend limit beyond 20 requests an hour                 | D-17      |
| AI-assisted SQL              | V      | `assistant.ts` `run_query` read-only, 5 s timeout; test `ai.test.ts:83`                                            | Value leak (below)                                                               | M1.2      |
| Schema intelligence          | V      | `src/schema/advisor.ts`, lints; tests `advisor*.test.ts`                                                           | —                                                                                | —         |
| AI-assisted debugging        | I      | Assistant tools have no logs, traces or incidents                                                                  | Add read-only, redacted tools                                                    | M3.6      |
| Optimisation recommendations | V      | Index advisor; test `index-advisor.test.ts`                                                                        | See index row                                                                    | M6.2      |
| AI agents through MCP        | V      | `src/mcp/server.ts`: caller's credentials, writes off by default; test `mcp.test.ts`                               | Read-only SQL still runs as the owner; no approval step for agent writes         | M1.2, D-4 |
| AI in Studio (assistant)     | S      | `src/ai/policies.ts:84` runs model SQL on the owner pool with the vault key; `assistant.ts:340` returns raw errors | Owner-level side effects; values leak with data access off; SQL text not audited | **M1.2**  |

### I. Observability and reliability

| Item                           | Status | Evidence                                                                     | Gap                                                                           | Plan       |
| ------------------------------ | ------ | ---------------------------------------------------------------------------- | ----------------------------------------------------------------------------- | ---------- |
| Metrics                        | V      | `src/metrics.ts`, sampler; test `observability.test.ts:173`                  | Per process; reset on restart                                                 | —          |
| Logs and drains                | V      | `bauta.logs`, drains (http, Datadog, Loki, OTLP, S3); tests `logs-*.test.ts` | In the production database                                                    | D-18       |
| Traces                         | I      | `bauta.spans`; test `observability.test.ts:154`                              | No OTLP trace export; gaps in propagation                                     | M3.4       |
| Database and API performance   | V      | pg_stat_statements views; `request_stats` percentiles                        | Percentiles approximate (fixed buckets)                                       | —          |
| Runtime health and status page | V      | `src/observability/health.ts`; test `observability.test.ts:443`              | —                                                                             | —          |
| Telemetry storage              | A      | Logs, spans and metrics in the production DB, unpartitioned                  | Noisy app degrades the DB it monitors                                         | D-18       |
| Error tracking                 | M      | No stack capture server-side                                                 | Grouping, first/last seen, regressions                                        | M3.2       |
| Alerts                         | V      | 25+ rule kinds, six channels; test `observability.test.ts:285`               | No silences; no rules for replica lag, WAL slot size or a stopped PITR stream | M2.2, M3.3 |
| Incident management            | I      | `bauta.alert_incidents` open and close by themselves                         | No acknowledge, assignee, timeline or runbook link                            | M3.1       |
| Service-level objectives       | M      | —                                                                            | SLOs, error budgets, burn-rate alerts                                         | M3.1       |
| Capacity planning              | V      | `src/observability/command.ts:459`; test `command-centre.test.ts:80`         | Linear forecast only                                                          | —          |
| Dashboards backed by telemetry | V      | Every Overview and observability number from an API                          | —                                                                             | —          |

### J. Backup and disaster recovery

| Item                   | Status | Evidence                                                                 | Gap                                                                | Plan     |
| ---------------------- | ------ | ------------------------------------------------------------------------ | ------------------------------------------------------------------ | -------- |
| Automated backups      | V      | `src/backup/service.ts`; tests `backups.test.ts`                         | Logical dump; restore time grows with size                         | —        |
| WAL archiving          | A      | `pitr.ts` pg_receivewal through a slot                                   | Off by default; local disk only; no `max_slot_wal_keep_size` guard | **M2.1** |
| PITR restore           | V      | Tests `pitr.test.ts:164,198,358`, e2e `pitr.test.ts`                     | —                                                                  | —        |
| Backup encryption      | I      | AES-256-GCM (`src/backup/crypto.ts`)                                     | Optional; one passphrase, no rotation or key ids                   | D-15     |
| Retention              | V      | `BACKUP_RETENTION_*`; test `backups.test.ts:220`                         | No tiers or legal hold on backups                                  | —        |
| Integrity checks       | V      | SHA-256 and GCM tag; test `backups.test.ts:94`                           | Off-site copies checked only on upload                             | M2.3     |
| Recovery testing       | I      | Restore test after each backup; manual PITR drill                        | No scheduled drill                                                 | **M2.2** |
| Replication monitoring | I      | Lag routing, slot health                                                 | No alert kinds                                                     | M2.2     |
| Failover               | V      | `src/db/failover.ts`; tests `failover.test.ts`, `deploy-standby.test.ts` | No scheduled failover drill                                        | M2.2     |
| DR plan with RPO/RTO   | M      | —                                                                        | Runbook, objectives per tier, drill cadence                        | **M2.4** |

### K. Studio and developer experience

The full Studio and SDK tables are in Part 6 and Part 7. In short:

| Item                         | Status | Gap                                                                              | Plan        |
| ---------------------------- | ------ | -------------------------------------------------------------------------------- | ----------- |
| Six-domain navigation        | P      | Four groups; no Developer Workspace or Administration                            | M4.1        |
| Design tokens                | I      | No spacing or type scale; dark theme defined twice; no reduced-motion rule       | M4.2        |
| Charts                       | I      | No y-axis labels, legends, multi-series or keyboard tooltips                     | M4.3        |
| Overview KPIs                | I      | No function, realtime or event-throughput tiles; no recent deployments; no costs | M4.4        |
| Topology                     | A      | Fixed columns; no inspector, refresh, queues or external services                | M4.5        |
| Deployment management page   | M      | Nothing in Studio                                                                | M4.6        |
| Context navigation           | I      | One-level breadcrumbs; 25 flat Database tabs; one long function page             | M4.7        |
| Framework quickstarts        | I      | Snippets never run                                                               | M5.2        |
| SDKs                         | V      | JS, Python, Dart, Kotlin, Swift, C# in CI; no Go, Java, PHP                      | D-19        |
| Supabase compatibility tests | I      | No functions, presence, OAuth, MFA, OTP, TUS, transforms                         | M5.1        |
| Examples and tutorials       | M      | No `examples/`                                                                   | M5.3 (done) |

## Part 3. Competitive comparison

This compares capabilities at the level the mandate asks for. It describes what each platform
offers as a product category, from public documentation as generally known; it is not a benchmark,
and no figures are claimed.

| Capability                      | BautaBase today                                                              | Supabase                           | Firebase                         | Appwrite                       | Neon                                    | AWS (Amplify, Aurora, Cognito)     |
| ------------------------------- | ---------------------------------------------------------------------------- | ---------------------------------- | -------------------------------- | ------------------------------ | --------------------------------------- | ---------------------------------- |
| Database                        | PostgreSQL 14–17, self-hosted                                                | PostgreSQL, managed                | Document store (Firestore)       | Own document API over MariaDB  | Serverless PostgreSQL                   | Aurora PostgreSQL/MySQL, DynamoDB  |
| Generated REST / GraphQL        | Yes / yes                                                                    | Yes (PostgREST) / yes (pg_graphql) | SDK only                         | Yes / yes                      | No (database only)                      | AppSync GraphQL                    |
| Branching                       | Database copies on the same server                                           | Branches with separate compute     | No                               | No                             | Copy-on-write branches, a core strength | Environments via Amplify           |
| Auth breadth                    | Email, OTP, SMS, passkeys, Web3, 21 OAuth, SAML                              | Similar, plus SAML in paid tiers   | Broad, plus phone                | Broad                          | None                                    | Cognito: broad, SAML               |
| Storage                         | S3 API, TUS, versions, Object Lock-style retention, CDN purge, malware scan  | S3 API, TUS, transforms            | Cloud Storage                    | Buckets, transforms, antivirus | None                                    | S3                                 |
| Realtime                        | Changes, broadcast, presence                                                 | Same three                         | Live document listeners (strong) | Realtime events                | None                                    | AppSync subscriptions              |
| Functions                       | Deno                                                                         | Deno                               | Node, Python                     | Many runtimes                  | None                                    | Lambda, many runtimes              |
| Security engine in the platform | Sentinel WAF, risk engine, audit chain, privileged access, OPALAVA connector | Advisors; network rules            | App Check                        | Abuse limits                   | IP allow-lists                          | WAF, GuardDuty (separate services) |
| Observability                   | Logs, traces, alerts, capacity forecast, topology                            | Logs, reports                      | Crashlytics, performance         | Logs                           | Metrics                                 | CloudWatch, X-Ray                  |
| Self-hosting                    | The primary model                                                            | Possible, many services            | No                               | Yes                            | No                                      | No                                 |
| Control plane / multi-region    | **None / none**                                                              | Managed, many regions              | Managed                          | Cloud and self-hosted          | Managed, many regions                   | Managed, global                    |

Where BautaBase leads: one process to run; security engine and tamper-evident audit built in; PITR,
failover and upgrade rehearsal in the open-source product; recovery and security posture visible in
one Studio. Where it trails: no managed control plane or regions, branches without compute
isolation, one function runtime, no embedding pipeline, and a smaller ecosystem of tested
framework guides.

## Part 4. Current and target architecture

### 4.1 Current architecture

```
                 Internet
                    │ HTTPS
                ┌───▼────┐   one Caddy per host, shared by every project on it
                │ Caddy  │
                └───┬────┘
         ┌──────────┴───────────┐  network bauta-edge (shared)
   ┌─────▼──────┐         ┌─────▼──────┐
   │ BautaBase (A)  │   ...   │ BautaBase (B)  │   each: one Node process
   │ Sentinel   │         │            │   REST · GraphQL · Auth · Storage · Realtime
   │ data API   │         │            │   Functions gateway · Pooler · Studio · /admin/v1
   │ Studio     │         │            │   workers (backups, PITR, webhooks, alerts)
   └─────┬──────┘         └─────┬──────┘
         │ private network A    │ private network B
   ┌─────▼──────┐         ┌─────▼──────┐
   │ PostgreSQL │         │ PostgreSQL │   app data + auth + storage metadata + telemetry
   └────────────┘         └────────────┘
         │ optional: standby, app servers, S3 for files and backups, Redis for Sentinel counters
```

Trust boundaries today: the internet → Caddy (TLS); Caddy → BautaBase (forwarded headers trusted);
BautaBase → PostgreSQL (one owner connection pool plus a pool without the vault key); BautaBase → Deno
child processes (permissions, same OS user); BautaBase → OPALAVA (signed protocol, outbound only).
The management plane (Studio, `/admin/v1`) and the data plane share the process, the pool and the
database.

### 4.2 Target architecture

The target keeps the property that matters most: **a running project never depends on a central
service**. It adds layers around the project, not a new centre the project needs.

| Layer                  | Target                                                                                                                                                                                                                                   | How BautaBase gets there                      | Approval                   |
| ---------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------- | -------------------------- |
| A. Control plane       | A host agent (`bauta-agent`) per server owning Docker, running provisioning, upgrade and lifecycle jobs from the existing `addProject`/`ComposeRuntime` code; a fleet API and Studio pages on top; projects keep working when it is down | New service                                   | **D-1**                    |
| B. Database            | Curated PostgreSQL 17 image with preloads; a separate SQL-editor pool; a control role separate from the data role; telemetry off the primary                                                                                             | M1.1, M6.3; image **D-3**; telemetry **D-18** | partly                     |
| C. API                 | Schema cache shared across servers; fewer round trips; generated OpenAPI and validation; API-impact checks on schema changes; per-key limits                                                                                             | M1.8, M5.5, M6.1, M6.8                        | contract items D-12        |
| D. Identity            | No escalation paths; service key not an interactive sign-in; SCIM and member SAML                                                                                                                                                        | M1.2–M1.4; **D-4, D-9, D-11**                 | yes for boundary changes   |
| E. Storage             | Presigned redirects to S3; backend per bucket; locks follow versions                                                                                                                                                                     | M6.9; **D-13**                                | redirects change behaviour |
| F. Realtime and events | Changes from a replication slot, ordered and resumable; large broadcasts stored, ids notified; dead-letter queues                                                                                                                        | M1.5, M1.9, M2.5, M6.11; event log **D-14**   | event API                  |
| G. Functions           | Separate OS user and cgroup limits; scoped short-lived keys; more runtimes                                                                                                                                                               | **D-10, D-16**                                | yes                        |
| H. AI                  | Model SQL on a restricted role; redacted errors; audited SQL; provider interface and embeddings                                                                                                                                          | M1.2; **D-17**                                | provider                   |
| I. Observability       | SLOs, incidents with owners, error tracking, OTLP traces                                                                                                                                                                                 | M3.1–M3.5                                     | no                         |
| J. Recovery            | WAL and base backups off-site, scheduled drills, DR runbook with measured RPO/RTO                                                                                                                                                        | M2.1–M2.4                                     | storage cost               |

Data flow in the target, for one request: client → Caddy (sets the client address) → Sentinel
(per-key, per-user and per-IP limits) → route policy → data API on the data pool under the
caller's role → PostgreSQL. Telemetry leaves the request path in batches to the telemetry store.
Changes leave through the replication slot to Realtime, webhooks and pipelines.

Dependency rules for the target: the data plane depends only on PostgreSQL (and optionally S3 and
Redis); the management plane may depend on the data plane, never the other way; the control plane
may call a project's admin API and Docker, and a project never calls the control plane.

## Part 5. Security integration architecture

### 5.1 Responsibilities

| System                                             | Owns                                                                                                                        | Does not own                                     |
| -------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------ |
| **BautaBase**                                      | Identity, sessions, RLS and grants, API keys, secrets, audit records, tenant isolation, the final decision on every request | Threat intelligence across customers             |
| **Sentinel** (inside BautaBase)                    | Request inspection, rate limits, IP and credential-abuse blocking, upload scanning, behavioural baselines, posture findings | Identity decisions; anything outside one project |
| **OPALAVA** (separate system, separate repository) | Correlation across projects, investigations, threat intelligence, recommendations, signed response decisions                | Direct access to BautaBase's database or keys    |

OPALAVA and Sentinel stay two separate architectures, as the owner has said. BautaBase talks to
OPALAVA only through the signed `bauta-opalava/1` protocol, outbound from BautaBase, and applies its
decisions through local caps and an owner opt-in. This audit makes no change to OPALAVA.

### 5.2 Findings that need remediation

Each is checked in the code. "Review" says whether the fix changes a security boundary and so needs
the written review the mandate requires; the review for each M1 item is part of its commit and of
[Part 10](#m1-security-and-correctness-remediation).

| #   | Finding                                                                                   | Evidence                                                                   | Fix                                                                                                                                                                                         | Review                                               |
| --- | ----------------------------------------------------------------------------------------- | -------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------- |
| S1  | SQL editor shares the main pool and never resets session state                            | `src/admin/routes.ts:324`; no `DISCARD ALL`/`RESET ALL` outside the pooler | Dedicated pool; reset every client on release; cursor capped at 1,001 rows                                                                                                                  | Tightening only (M1.1)                               |
| S2  | AI policy tester runs model SQL as owner with the vault key; errors returned to the model | `src/ai/policies.ts:84`, `assistant.ts:340`                                | Run on the no-secrets connection under `SET LOCAL ROLE` to a non-owner role; refuse `SELECT` and `CREATE FUNCTION` in AI setup; redact errors when data access is off; audit every SQL text | Tightening (M1.2)                                    |
| S3  | `developer` can become owner via `sql:write`                                              | `src/admin/access.ts:139,178`                                              | Run admin SQL as a role without rights on `bauta.*`, or take `sql:write` from `developer`                                                                                                   | Changes what developers can do: **D-4**              |
| S4  | `developer` can become owner via a function with `service_key: true`                      | `src/functions/routes.ts:77,945`                                           | New `functions:privileged` permission; block function calls to `/admin/v1` (M1.3 does the block)                                                                                            | Block is tightening (M1.3); permission split **D-4** |
| S5  | Auth HTTPS hooks skip the SSRF guard and follow redirects                                 | `src/auth/hooks.ts:194,236`                                                | `guardedFetch` with `redirect: 'error'`                                                                                                                                                     | Tightening (M1.4)                                    |
| S6  | Database webhook secret and headers in plain text                                         | `migrations/0006_webhooks.sql:10`                                          | Add encrypted columns, backfill, read encrypted; old column dropped only later with approval                                                                                                | Additive (M1.7)                                      |
| S7  | Generated deployments trust forwarded headers from the whole shared network               | `src/cli/deploy.ts:195`                                                    | Trust Caddy's address only, in newly generated files; document the edit for existing ones                                                                                                   | Tightening (M1.6)                                    |
| S8  | Service key accepted as a full Studio sign-in; kept in `sessionStorage`                   | `access.ts:1088`, `studio/app/api.js:36`                                   | Audit entry and owner alert now (M1.10); setting to refuse it and HttpOnly member cookies later                                                                                             | Refusal and cookies: **D-11**                        |
| S9  | Legacy service-role JWT never expires                                                     | `src/auth/jwt.ts:53`                                                       | Posture finding now (M1.10); new deployments default to opaque keys                                                                                                                         | Default change: **D-11**                             |
| S10 | Audit chain tamper-evident but not anchored outside                                       | `migrations/0056`, `0063`                                                  | Scheduled signed chain head to off-site storage and OPALAVA; chain `auth.audit_log_entries`                                                                                                 | Cost of a locked bucket: **D-20**                    |
| S11 | Privileged-access protection empty by default and missing key operations                  | `migrations/0070`, `src/admin/privileged.ts:31`                            | Add SQL writes to `bauta.*`, user erase, legal-hold release, full-access tokens to the catalogue (M1.10); seed defaults                                                                     | Defaults: **D-4**                                    |
| S12 | Files over 25 MiB or uploaded during a scanner outage stored unscanned                    | `config.ts:1695`                                                           | Mark them pending and readable only by the owner until scanned; rescan job (M1.11)                                                                                                          | Default to reject: **D-5**                           |
| S13 | Functions run as the server's OS user                                                     | `src/functions/runtime.ts:995`                                             | Separate uid, rlimits; bubblewrap or nsjail                                                                                                                                                 | Image change: **D-10**                               |
| S14 | No secret or image scanning in CI                                                         | `.github/workflows/`                                                       | gitleaks, Trivy, dependency review, pinned actions                                                                                                                                          | New actions: **D-21**                                |

Already strong and kept as is: default-deny route policy with a test that every route is decided;
RLS tests across REST, RPC, GraphQL and storage; signed OPALAVA decisions; rotation for every
secret kind; CAPTCHA and SMS-pumping caps; CSP `script-src 'self'` on Studio.

## Part 6. Studio

### 6.1 Design system

The current tokens (`studio/styles.css:22-136`) already follow the direction the mandate sets: warm
ivory surfaces (`--bg #f6f4ee`, `--panel #fdfcf9`), green-charcoal dark theme (`#111613`), forest and
emerald accents (`--accent #1d6b4f` light, `#5cbf91` dark), Instrument Sans and JetBrains Mono, and a
contrast test at 4.5:1 on seven routes in both themes. What is missing, and M4.2 adds:

| Token family | Today                                          | Target                                                                                                            |
| ------------ | ---------------------------------------------- | ----------------------------------------------------------------------------------------------------------------- |
| Spacing      | Ad hoc px (8, 6, 12, 4, 10, 9, 14, 3, 5)       | `--space-1` … `--space-8` = 4, 8, 12, 16, 20, 24, 32, 40 px                                                       |
| Type scale   | h1 20, h2 14.5, h3 13, body 13.5 px, no tokens | `--fs-xs 11.5`, `--fs-sm 12.5`, `--fs-md 13.5`, `--fs-lg 15`, `--fs-xl 18`, `--fs-2xl 22`; line heights 1.5 / 1.3 |
| Elevation    | Borders only                                   | `--shadow-1` (cards), `--shadow-2` (drawers, menus); dark theme uses borders, not shadows                         |
| Motion       | Two keyframes, six transitions                 | `--ease`, `--dur-fast 120ms`, `--dur 200ms`; `prefers-reduced-motion` turns them off                              |
| Dark theme   | Defined twice                                  | One selector list, so the two copies cannot drift                                                                 |
| Status       | good, warn, bad, info                          | Unchanged; always shown with an icon and a word                                                                   |
| Icons        | ~55 glyphs; some shared by unrelated pages     | Distinct glyphs for OPALAVA, Decisions, Compliance and Licence                                                    |

Charts (M4.3): y-axis with three to five labelled ticks and light gridlines; a styled tooltip that
also opens on keyboard focus; multi-series lines with a legend and direct labels; stacked bars for
status classes; a latency histogram; the existing table view kept for every chart.

### 6.2 Navigation: six domains

Page addresses do not change. Only the grouping does (M4.1).

| Domain                  | Pages                                                                                                                                  |
| ----------------------- | -------------------------------------------------------------------------------------------------------------------------------------- |
| **Command**             | Overview · Topology · Capacity · Issues · System health (new page from `/admin/v1/health`)                                             |
| **Build**               | Table editor · Database · Auth · Storage · Edge Functions · Realtime · Webhooks · Workflows · Integrations                             |
| **Intelligence**        | Advisors · Observability · Sentinel security · Baselines · Security decisions · OPALAVA                                                |
| **Operations**          | Projects · Branches (and environments) · Migrations · Backups and recovery · Deployments (new) · Audit log · Compliance                |
| **Developer workspace** | SQL editor · Notebooks · API (keys, docs, explorer, GraphQL) · Connect · Assistant · CLI (new page: install, login, command reference) |
| **Administration**      | Organisation · Access (members, roles) · Privileged access · Usage (moved out of Observability) · Licence · Settings                   |

### 6.3 Overview

Today's Overview (`studio/app/pages/overview.js`) shows real health, traffic, latency, error rates,
users, storage, backups, security and infrastructure figures. M4.4 adds, each from an existing table:

| Tile                                        | Source                                                   |
| ------------------------------------------- | -------------------------------------------------------- |
| Function invocations, errors and p95 (24 h) | `bauta.function_logs`, `/admin/v1/functions/:name/stats` |
| Realtime connections now and peak (24 h)    | `metric_points` `realtime_connections`                   |
| Event throughput                            | Webhook deliveries a minute, queue depth, workflow runs  |
| Sign-ins and failed sign-ins (24 h)         | `auth.audit_log_entries`                                 |
| Database health                             | Cache hit rate, replication lag, wraparound age          |
| Recent migrations                           | `bauta.migrations` (last five)                           |
| Recent deployments                          | The deployment history M4.6 records                      |

"Resource costs" is not added: BautaBase has no pricing model, and showing invented costs is what the
mandate forbids. It is listed as **D-22**.

### 6.4 Topology

M4.5 turns the static map into a working view, in plain SVG with no new library:

- selecting a node opens an inspector drawer with every metric, a 24-hour trend and links;
- refresh every 30 seconds while the page is visible; edges show requests a minute on hover;
- new node kinds from existing data: queues (pgmq), cron and workflow schedules, external services
  (wrappers, pipelines, SMTP, OAuth providers, GitHub, Stripe sync), client applications (API keys
  and OAuth apps with traffic);
- filter by layer; keyboard navigation between nodes.

### 6.5 Context-aware navigation

M4.7: nested breadcrumbs (schema › table, bucket › folder); Database tabs grouped into five
sections (Schema, Data, Performance, Access, Platform); the function page split into tabs
(Overview, Code, Invocations, Metrics, Versions, Schedules, Settings); storage policies, usage and
logs scoped to the open bucket.

## Part 7. Developer experience and compatibility

| Area                   | Today                                                                                                                                                                                                           | Plan                                                                                                                                                                                                           |
| ---------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Framework guides       | Snippets for Next.js, React, Vue, Nuxt, SvelteKit, Astro, Ionic Angular, Expo, Flutter, iOS, Android, Python, Go, Node, Java, .NET, PHP; only the Python, Node, .NET and PHP database snippets are run in tests | M5.2: a smoke app per framework that installs the client from the checkout and runs the snippet against a test server; plain Angular added. CI time is the only cost (**D-23** if the owner wants to limit it) |
| SDKs                   | JS, Python, Dart, Kotlin, Swift, C#, each with a CI job                                                                                                                                                         | Go, Java, PHP SDKs are new packages to maintain: **D-19**                                                                                                                                                      |
| Type generation        | TypeScript only                                                                                                                                                                                                 | M5.4: `/rest/v1/_types?lang=python                                                                                                                                                                             | dart | swift | kotlin | csharp`, additive |
| CLI                    | 40 commands; no Studio page                                                                                                                                                                                     | CLI page in Developer workspace (M4.1)                                                                                                                                                                         |
| Examples               | None                                                                                                                                                                                                            | M5.3: `examples/` with tested starters (Next.js, Flutter, Python)                                                                                                                                              |
| Supabase compatibility | `supabase-js` 2.119 against BautaBase: database, auth basics, storage, broadcast, changes                                                                                                                       | M5.1 adds `functions.invoke`, presence, OAuth PKCE, MFA, OTP, TUS, transforms and a real `supabase/migrations` folder through `bauta migrate`                                                                  |

**Compatibility claims.** The rule the mandate sets is kept: BautaBase claims Supabase compatibility
only for what the automated suite covers. The site says "client API compatible with Supabase's"
(`site/index.html:1154`), which is only partly covered today. Changing that sentence is a change
to the public website and is listed as **D-24**; M5.1 closes the gap from the test side.

## Part 8. Deployment model and DeployPro

How bautabase.no runs today: a Contabo server under a separate DeployPro install that builds the
latest `main` when the owner presses Deploy. BautaBase's code contains no reference to DeployPro.

What BautaBase already offers a deployment system, and M6.4 makes explicit and documented:

| Contract                                              | Exists | Use by DeployPro                         |
| ----------------------------------------------------- | ------ | ---------------------------------------- |
| `GET /health` with version and release                | Yes    | Post-deploy check                        |
| `GET /admin/v1/gates`                                 | Yes    | Refuse to deploy when gates fail         |
| `bauta upgrade` (backup, rehearsal, switch, rollback) | Yes    | The deploy step itself                   |
| `bauta config plan` / `apply`                         | Yes    | Configuration as code                    |
| Deployment history (`/admin/v1/deployments`)          | No     | M4.6 records each upgrade and its result |

Integration options, for the owner to choose (**D-25**): (a) DeployPro calls the contracts above
during its own build and deploy; (b) BautaBase's control-plane agent (D-1) accepts jobs from DeployPro;
(c) both. Building either needs DeployPro's API (how it starts a build, reports status and receives
callbacks), which only the owner can supply.

## Part 9. Decisions that need the owner

Nothing here is built until the owner approves it. Each item says why. The owner answered on
2026-12-24 (last column); the approved items are placed in phases in
[Part 10](#approved-decisions-placed-in-phases).

| #    | Decision                                                                                                                                                           | Why it needs approval                                                       | Owner, 2026-12-24                                                                  |
| ---- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------- | ---------------------------------------------------------------------------------- |
| D-1  | Control-plane agent with Docker access and a provisioning API                                                                                                      | New security boundary (Docker socket, web-triggered provisioning)           | Design first: write the design, build after owner review                           |
| D-2  | Organisation-wide members, roles, policies and inventory                                                                                                           | Changes the rule that nothing crosses between projects                      | After D-1                                                                          |
| D-3  | Curated PostgreSQL 17 image (pgvector, pg_cron, hypopg, pg_partman, PostGIS; preloads)                                                                             | New Docker image and packages; changes existing deployments' database image | Approved                                                                           |
| D-4  | Close the developer → owner paths: admin SQL on a restricted role or `sql:write` removed from `developer`; `functions:privileged`; seed privileged-access defaults | Changes what existing members can do                                        | Approved                                                                           |
| D-5  | Refuse uploads when the scanner is down (production default); ClamAV container in compose                                                                          | Behaviour change; new Docker image                                          | Approved                                                                           |
| D-6  | Regions, cross-region standby, write scaling                                                                                                                       | Infrastructure spend                                                        | Later                                                                              |
| D-7  | Terraform provider (N5)                                                                                                                                            | New public surface                                                          | Later                                                                              |
| D-8  | Separate branch database host; branch data masking                                                                                                                 | Infrastructure spend (host); masking is buildable without approval          | Later (masking is built anyway, M6.7)                                              |
| D-9  | SCIM 2.0, SAML for Studio members, SAML Single Logout and encrypted assertions                                                                                     | New public API                                                              | Approved                                                                           |
| D-10 | Function sandbox (separate uid, bubblewrap/nsjail, cgroups); scoped short-lived function keys                                                                      | Apt package, image change, change to what functions receive                 | Approved                                                                           |
| D-11 | Service key refused as a Studio sign-in in production; HttpOnly member cookies; opaque keys by default with legacy JWT keys off                                    | Security boundary and default changes                                       | Approved (key default for new deployments only)                                    |
| D-12 | API versioning and deprecation policy (`Deprecation`/`Sunset` headers)                                                                                             | Public contract                                                             | Approved                                                                           |
| D-13 | Presigned redirects for downloads; storage-only nodes                                                                                                              | Changes response behaviour                                                  | Approved, opt-in only                                                              |
| D-14 | Durable event log API (`/events/v1/stream`)                                                                                                                        | New public API                                                              | Later                                                                              |
| D-15 | Separate root keys (function secrets off `JWT_SECRET`), `*_FILE` secrets, KMS envelope encryption                                                                  | Security boundary; KMS is spend                                             | Approved: own key for function secrets, `*_FILE` secrets; KMS later                |
| D-16 | Node, Python and Wasm function runtimes (N1)                                                                                                                       | New runtime images                                                          | Later                                                                              |
| D-17 | Embedding provider, semantic search, embedding pipelines (N3)                                                                                                      | Paid model API or a local model image                                       | Approved: a local model first                                                      |
| D-18 | Telemetry partitioning or a separate telemetry database                                                                                                            | Rewrites large existing tables                                              | Approved for new tables only; existing tables are not rewritten                    |
| D-19 | Go, Java and PHP SDKs                                                                                                                                              | New packages, registries and maintenance                                    | Later                                                                              |
| D-20 | Locked (WORM) bucket for audit anchors                                                                                                                             | Storage spend                                                               | Approved                                                                           |
| D-21 | gitleaks, Trivy and dependency-review in CI                                                                                                                        | New third-party actions and images                                          | Approved                                                                           |
| D-22 | Pricing model, so Studio can show costs                                                                                                                            | Commercial decision (after Stripe)                                          | After Stripe                                                                       |
| D-23 | CI time for framework smoke apps                                                                                                                                   | Cost                                                                        | Approved                                                                           |
| D-24 | Website wording on Supabase compatibility                                                                                                                          | Public website                                                              | Approved: "tested compatible with supabase-js for …", listing what the tests cover |
| D-25 | DeployPro integration shape and its API                                                                                                                            | Only the owner knows DeployPro's API                                        | Approved: DeployPro calls BautaBase's health, gates and upgrade contracts          |

## Part 10. Implementation register

Phases run in order. Each ends with the checks in Part 11 and one push, as the owner asked. Items
marked ⏸ wait for a decision in Part 9.

### Approved decisions placed in phases

| Decision                                                                                                                      | Lands in |
| ----------------------------------------------------------------------------------------------------------------------------- | -------- |
| D-4 developer escalation closed; privileged-access defaults                                                                   | M1.13    |
| D-11 service key refused as Studio sign-in in production; HttpOnly member cookies; opaque keys by default for new deployments | M1.14    |
| D-5 uploads refused while the scanner is down (production); ClamAV in compose                                                 | M1.11    |
| D-15 own key for function secrets; `*_FILE` for every secret                                                                  | M1.15    |
| D-21 gitleaks, Trivy, dependency review in CI                                                                                 | M1.16    |
| D-10 functions under a separate OS user in a bubblewrap sandbox                                                               | M2.8     |
| D-20 audit chain head anchored to a locked bucket on a schedule                                                               | M2.9     |
| D-3 BautaBase PostgreSQL 17 image                                                                                             | M6.3     |
| D-18 new telemetry tables split by day                                                                                        | M3.7     |
| D-12 versioning and deprecation policy                                                                                        | M6.1     |
| D-9 SCIM, SAML for members, SAML logout                                                                                       | M6.15    |
| D-13 opt-in presigned download redirects                                                                                      | M6.9     |
| D-17 local embedding model, semantic search, embedding jobs                                                                   | M6.16    |
| D-23 framework smoke apps in CI                                                                                               | M5.2     |
| D-24 site wording on compatibility                                                                                            | M5.1     |
| D-25 deploy contracts documented for DeployPro                                                                                | M6.4     |
| D-1 control-plane design document for owner review                                                                            | M6.17    |

### M1. Security and correctness remediation

| #     | Item                                                                                                                                                                                                                                                  | Done when                                                                                                                                           |
| ----- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------- |
| M1.1  | SQL editor on its own pool; session reset on release; rows read through a cursor                                                                                                                                                                      | Test: `SET ROLE anon` in the editor, then an internal query still runs as owner; a 100,000-row SELECT returns 1,000 rows without buffering the rest |
| M1.2  | AI policy tester on a restricted role; no SELECT or CREATE FUNCTION in AI setup; errors redacted when data access is off; SQL text in the audit entry; MCP read-only SQL on the no-secrets connection with the same role restrictions where available | Tests for `pg_terminate_backend`, dynamic SQL and the cast-error leak                                                                               |
| M1.3  | Functions cannot call `/admin/v1` on their own origin unless the owner allows it per function                                                                                                                                                         | Test: a service-key function gets 403 from `/admin/v1/members`                                                                                      |
| M1.4  | Auth hooks use the SSRF guard and refuse redirects                                                                                                                                                                                                    | Test: a hook to 127.0.0.1 and a redirecting hook are refused                                                                                        |
| M1.5  | Broadcasts over 7,900 bytes stored in a table, only the id notified; each server reads it once                                                                                                                                                        | Test: a 64 KiB broadcast reaches a subscriber on another connection                                                                                 |
| M1.6  | Newly generated deployments trust only Caddy's address                                                                                                                                                                                                | Test on generated files; upgrade note in docs                                                                                                       |
| M1.7  | Database webhook secrets and headers encrypted (additive columns, backfill)                                                                                                                                                                           | Test: the stored row holds no plain secret; deliveries still verify                                                                                 |
| M1.8  | Schema cache refreshed on every server after DDL, through a coordination message and a catalogue check                                                                                                                                                | Test: DDL run from a plain `pg` client is visible to REST within a few seconds on two servers                                                       |
| M1.9  | Workflow queue messages that fail for good go to a dead-letter queue, not deleted                                                                                                                                                                     | Test: the payload is in the dead-letter queue after the last attempt                                                                                |
| M1.10 | Posture and audit: service-key Studio sign-in writes an audit entry; findings for legacy keys enabled and service-key sign-ins; privileged catalogue gains SQL writes to `bauta.*`, user erase, legal-hold release and full-access tokens             | Tests per item                                                                                                                                      |
| M1.11 | Files stored without a scan are marked pending and readable only by the service role until a background scan clears them                                                                                                                              | Test with the fake ClamAV down                                                                                                                      |
| M1.12 | End-user MFA recovery codes; manual identity linking; unlink test                                                                                                                                                                                     | Integration tests                                                                                                                                   |
| M1.13 | Admin SQL runs as a role without rights on `bauta.*`, `auth` internals and `sentinel`; deploying a function with the service key needs `functions:privileged`; privileged-access protection seeded for production (D-4)                               | Escalation tests: a developer cannot change `bauta.admin_members` or obtain the service key                                                         |
| M1.14 | Service key refused as an interactive Studio sign-in in production unless break-glass is active; members use an HttpOnly, SameSite=strict session cookie; new deployments get opaque keys with legacy JWT keys off (D-11)                             | Tests per item; existing deployments keep their keys                                                                                                |
| M1.15 | Function secrets sealed with their own key, not one derived from `JWT_SECRET`, with re-encryption on start; every secret setting also read from `NAME_FILE` (D-15)                                                                                    | Tests: old secrets still open after the switch; `*_FILE` read                                                                                       |
| M1.16 | gitleaks, Trivy and dependency review in CI; actions pinned by SHA (D-21)                                                                                                                                                                             | CI jobs green                                                                                                                                       |
| M1.17 | Auth audit trail append-only and hash-chained, with erasure and retention kept verifiable; verify endpoint                                                                                                                                            | Tests: chain verifies; changes, deletes and truncate refused; erasure keeps the chain; tampering found; retention moves the base                    |

### M2. Recovery and reliability

Done: all nine items, each with the test in its right-hand column (`claude/master-mandate`; see the changelog).

| #    | Item                                                                                                                                                                             | Done when                                                             |
| ---- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------- |
| M2.1 | WAL segments and base backups copied to the configured off-site target; recovery can fetch them back                                                                             | Test with the fake S3: recover after deleting the local archive       |
| M2.2 | Scheduled PITR drill (`PITR_DRILL_SCHEDULE`); alert kinds `pitr_streaming`, `wal_slot_retained_bytes`, `replica_lag_bytes`, `drill_age_days`                                     | Tests for schedule and each alert                                     |
| M2.3 | Off-site copies re-verified on a schedule                                                                                                                                        | Test: a corrupted off-site copy is reported                           |
| M2.4 | `docs/operations/disaster-recovery.md`: RPO and RTO per tier, scenarios, runbooks, drill cadence; measured RPO and RTO on Backups                                                | Doc plus a Studio figure from real drill data                         |
| M2.5 | Queue dead-letter settings: max read count and a dead-letter queue per queue; depth and age sampled                                                                              | Tests                                                                 |
| M2.6 | Migrations applied with a `lock_timeout`                                                                                                                                         | Test: a migration behind a long transaction fails fast                |
| M2.7 | Retry policy for scheduled functions and SQL cron; one scheduler view; idempotency key on retried workflow HTTP and function steps; delivery guarantees documented per subsystem | Tests and doc                                                         |
| M2.8 | Functions run as a separate OS user inside bubblewrap, with rlimits (D-10)                                                                                                       | Escape tests: no access to the server's files or `/proc`              |
| M2.9 | Signed audit chain head sent on a schedule to a locked bucket and as an OPALAVA event (D-20)                                                                                     | Test with the fake S3: a rewritten chain no longer matches the anchor |

### M3. Observability and operations

Done: all seven items, each with the test in its right-hand column (`claude/master-mandate`; see the changelog).

| #    | Item                                                                                                                                                | Done when                                      |
| ---- | --------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------- |
| M3.1 | SLOs (availability and latency from `request_stats`), error budgets, burn-rate alerts; incidents with acknowledge, assignee, notes and runbook link | Tests and Studio pages                         |
| M3.2 | Error tracking: stack capture, fingerprint, first and last seen, linked traces                                                                      | Test: two errors with one cause form one group |
| M3.3 | Alerts for queue backlog, workflow failure rate, failing CDN purges; silences                                                                       | Tests                                          |
| M3.4 | Trace propagation into webhooks, Realtime and Postgres `application_name`; `traceparent` in CORS; OTLP trace export                                 | Tests with a fake collector                    |
| M3.5 | Database-host and WAL metrics; per-table and per-key API breakdown; function memory                                                                 | Tests                                          |
| M3.6 | Assistant gets read-only, redacted tools for logs, traces and incidents                                                                             | Test                                           |
| M3.7 | New telemetry tables (error groups, SLO samples) split by day; existing tables untouched (D-18)                                                     | Retention drops whole days                     |

### M4. Studio redesign

Done: all twelve items, each with the test in its right-hand column (`claude/master-mandate`; see
the changelog). What the brief asks for that is not built, and why, is in STUDIO-CONSOLE.md,
"Missing features".

The owner added the brief "Enterprise Modular Console Architecture" to this phase on 2026-12-24.
Its audit, route map and gap list are in [STUDIO-CONSOLE.md](STUDIO-CONSOLE.md); the C items below
come from it. Where the brief and 6.2 differ, the brief's grouping wins (rail areas Project,
Database, Services, Developer tools, Operations, Platform). No page, address, API or permission is
removed.

| #     | Item                                                                                                                                                                                                                                                      | Done when                                                                                                   |
| ----- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------- |
| M4.1  | Six-domain navigation; System health and CLI pages; Usage moved to Administration                                                                                                                                                                         | e2e: every page reachable; addresses unchanged (done; regrouped by M4.C2)                                   |
| M4.2  | Spacing, type, elevation and motion tokens; one dark-theme block; reduced motion; distinct icons                                                                                                                                                          | Contrast test still passes; screenshots in both themes                                                      |
| M4.C1 | Repository and route audit, proposed route map, missing features listed apart                                                                                                                                                                             | STUDIO-CONSOLE.md (done)                                                                                    |
| M4.C2 | Application shell: header (identity, organisation, project, environment, branch, search, connection status, notifications, help, profile), module rail, contextual sidebar, one navigation definition, breadcrumb from it, route loading and error states | e2e: every rail and contextual entry opens a working page; context kept across modules; keyboard and 390 px |
| M4.C3 | Module workspaces, one at a time: Auth, Database, Storage, Functions, Realtime, Webhooks, Integrations, Monitoring, Security, Settings; Client libraries page. Same shell, specialised working areas (STUDIO-CONSOLE.md 2)                                | e2e per workspace: sidebar sections, breadcrumb, deep links                                                 |
| M4.C4 | Connect centre: Framework, Server, Direct, ORM, MCP tabs; guided steps; Commands / Environment / Files output; copy-all; package manager; validation                                                                                                      | e2e: generated code per tab, copy, validation against the test server                                       |
| M4.3  | Chart system as in 6.1                                                                                                                                                                                                                                    | e2e: tooltip on keyboard focus; table view                                                                  |
| M4.4  | Overview control centre: the brief's five groups and the tiles in 6.3 (M4.C5)                                                                                                                                                                             | Test: each tile matches its API                                                                             |
| M4.5  | Interactive topology as in 6.4                                                                                                                                                                                                                            | e2e: inspector opens; new node kinds from real data                                                         |
| M4.6  | Deployments page and `/admin/v1/deployments`; named environments (`/admin/v1/environments`, additive) for the header selector                                                                                                                             | Tests                                                                                                       |
| M4.7  | Context navigation in 6.5 (folded into M4.C3); e2e coverage for Projects, OPALAVA, Decisions, Compliance                                                                                                                                                  | e2e                                                                                                         |
| M4.C6 | Validation: every route, entry, module switch, project and environment switch, permissions per role, deep links, generated code, copy, both themes, 390 px                                                                                                | Full e2e and integration suites green                                                                       |

### M5. Developer experience

Done: all five items, each with the test in its right-hand column (`claude/master-mandate`; see
the changelog). Not covered: the Flutter screens of `examples/flutter-todos` are not built in CI
(its pure-Dart core is), because that needs the Flutter SDK in CI; the Swift, Kotlin and C#
golden files are compiled only in CI, as this workspace has no toolchain for them. Two
differences from `supabase-js` are documented in `docs/supabase-comparison.md` and await an
owner decision. Request validation checks the shape of bodies only; allowed values stay with
the handlers.

| #    | Item                                                                                          | Done when                                             |
| ---- | --------------------------------------------------------------------------------------------- | ----------------------------------------------------- |
| M5.1 | Supabase compatibility suite additions in Part 7                                              | Tests pass with `supabase-js`                         |
| M5.2 | Framework smoke apps run in CI                                                                | One job per framework family                          |
| M5.3 | `examples/` with tested starters                                                              | CI runs them                                          |
| M5.4 | Type generation for five more languages                                                       | Golden-file tests                                     |
| M5.5 | Request validation from the OpenAPI spec, route group by route group; OpenAPI for user tables | Tests: invalid bodies refused; spec matches responses |

### M6. Platform depth and performance

Done: all seventeen items, each with the test in its right-hand column (`claude/master-mandate`;
see the changelog). The two deployment CI jobs of M6.4 passed on GitHub (run of `c411cfe`).
Not covered: the hypopg path of M6.2 and the HNSW build of M6.13 run only where hypopg and
pgvector are installed, which is neither this workspace nor CI; the replica tests of M6.5 need a
streaming standby (`TEST_REPLICA_DATABASE_URL`), which CI does not set, so they ran here only.
M6.3 differs from the plan on purpose: the root `docker-compose.yml` keeps PostgreSQL 16 as its
default (`POSTGRES_IMAGE` selects 17) until the owner decides, since changing it would stop an
existing 16 volume. M6.9 changes what a versioned, locked bucket accepts (overwrites now succeed
and keep the locked version), recorded for the owner. M6.17 is followed by control-plane step C1,
built separately (`docs/roadmap/CONTROL-PLANE.md`, section 10).

| #     | Item                                                                                                                                                                       | Done when                             |
| ----- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------- |
| M6.1  | ✅ API-impact check for schema changes in preview, merge requests and `bauta migration validate`; types and OpenAPI diff gate                                              | Tests                                 |
| M6.2  | ✅ Index advisor measures only when asked (POST), never from a GET; uses hypopg when present                                                                               | Test: GET builds no index             |
| M6.3  | ✅ Resource limits (CPU, pids, memory) in every generated stack; pinned image digests; root compose on PostgreSQL 17                                                       | Generated-file tests                  |
| M6.4  | ✅ Live CI for add-project (two projects, cross-project reachability), add-standby and remove-project; multi-server upgrade (`--all-servers`); documented deploy contracts | CI job                                |
| M6.5  | ✅ Read replicas for RPC GET and GraphQL; GraphQL to-many batched                                                                                                          | Tests                                 |
| M6.6  | ✅ Typed DDL API on the server; EXPLAIN as a chosen role                                                                                                                   | Tests                                 |
| M6.7  | ✅ Branch data masking rules                                                                                                                                               | Test: masked columns in a data branch |
| M6.8  | ✅ Rate limits per API key, per user and per route group                                                                                                                   | Tests                                 |
| M6.9  | ✅ Locks follow object versions; S3 ListObjectVersions and `versionId`                                                                                                     | Tests                                 |
| M6.10 | ✅ Size limit and eviction for the transform cache                                                                                                                         | Test                                  |
| M6.11 | ✅ Ordered change delivery per server; grouped RLS checks; two-server realtime test                                                                                        | Tests                                 |
| M6.12 | ✅ Plain (non-secret) function variables                                                                                                                                   | Test                                  |
| M6.13 | ✅ Vector indexes built concurrently in the background                                                                                                                     | Test                                  |
| M6.14 | ✅ REST round trips: settings in one statement; `Prefer: count=planned`                                                                                                    | Test and a measured before/after      |
| M6.15 | ✅ SCIM 2.0 for users and members with group → role mapping; SAML for Studio members; SAML Single Logout and encrypted assertions (D-9)                                    | Tests with the fake IdP               |
| M6.16 | ✅ Local embedding model; embedding jobs (table and column → vector column) through the queue; `search(text)` with hybrid ranking (D-17)                                   | Tests with a small model              |
| M6.17 | ✅ Control-plane design document for owner review (D-1)                                                                                                                    | Owner review                          |

## Part 11. Testing strategy and acceptance criteria

Every phase runs, before its push: Prettier, ESLint, the type check, unit tests, the integration
tests it touches (on PostgreSQL 16 locally; CI runs 14, 16 and 17), the Studio e2e tests it
touches with screenshots, and the site check. A finding is closed only by a test that fails
without the fix.

Production readiness means all of these hold, each shown by a test or a measured figure:

1. No path lets a member gain permissions their role does not grant (escalation tests in CI).
2. No AI or agent path runs SQL with owner rights or returns row values when data access is off.
3. Every mutating admin route writes an audit entry (a coverage test like `access.test.ts:45`).
4. The service key is never needed for day-to-day Studio work.
5. Losing the server loses at most the configured RPO of data, shown by a drill that restores from
   off-site copies only.
6. A recovery drill has run in the last seven days, on a schedule.
7. Realtime, webhooks and queues behave as their documented delivery guarantee says, under tests.
8. Studio shows no figure that does not come from a measured source.
9. Every Supabase compatibility claim is backed by a passing test.
10. Two app servers serve one project with a shared schema cache, shared limits and shared
    realtime, under a CI test.
