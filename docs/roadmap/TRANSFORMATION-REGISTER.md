# Bautabase transformation register

The continuous implementation register for the strategy "Bautabase — the architectural transformation strategy". It holds,
in one place, the register of work (Part 1), the phased plan with its rules (Part 2) and the capability audit the plan is
built on (Part 3). Work runs phase after phase without stopping until every phase is finished.

# Part 1 — Register

## How it runs

1. **In order.** Phases A to F, items in the order listed. An item that turns out to exist already is marked ✅ with where it is, not rebuilt.
2. **Definition of done.** Code, automated tests (unit, integration and, for Studio, a browser test), documentation, a changelog entry, and the Studio pages checked in a browser. Every number and status shown comes from a real measurement.
3. **Push at the end of each phase only.** When the last item of a phase is done and the whole check passes (typecheck, lint, formatting, unit tests, the phase's integration and browser tests), the phase is committed and pushed to the branch `claude/transformation-plan`, and this register records the commit. Nothing is pushed in the middle of a phase.
4. **No merge or deploy** to `main` or bautabase.no without the owner's go-ahead.
5. **Approval gate.** Items that bring in a new npm package, Docker image, apt package, outside service or more servers are listed under _Needs the owner's approval_ and are not started until approved.

Statuses: ⬜ Not started · 🔨 Being built · ✅ Done · ⏸ Waiting for approval

## Progress

| Phase                              | Items | Done      | Pushed in        |
| ---------------------------------- | ----- | --------- | ---------------- |
| A. Command centre                  | 3     | 3         | `53f1b93`        |
| B. Privileged access               | 4     | 4         | `53f1b93`        |
| C. Intelligence                    | 2     | 2         | `1cf08a8`        |
| D. Organisation layer              | 2     | 2         | `587944e`        |
| E. Developer platform              | 3     | 3         | `fe28792`        |
| F. Studio information architecture | 2     | 2         | (this push)      |
| N1–N5 (decided 2026-12-25)         | 5     | see below | planned after M6 |

## Phase A — Command centre

| #   | Status | Item                    | What it delivers                                                                                                                                                                                         | Done in                                                                                                  |
| --- | ------ | ----------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------- |
| A1  | ✅     | Overview command centre | Requests, 5xx and 4xx rates, p95 latency over 24 h against the 24 h before; requests per 15 minutes; every part with its measured status; resources heading for a limit                                  | `studio/app/pages/overview.js`, `test/e2e/studio.test.ts`                                                |
| A2  | ✅     | Infrastructure topology | `GET /admin/v1/topology` and Studio → Topology: gateway, services, pooler, primary, replicas, Redis, object store, backups, PITR, off-site, Sentinel, OPALAVA, servers; "Idle" and "Not measured" states | `src/observability/command.ts`, `studio/app/pages/command.js`, `test/integration/command-centre.test.ts` |
| A3  | ✅     | Capacity forecasts      | `GET /admin/v1/capacity` and Studio → Capacity: least-squares forecasts from stored metrics, days to a limit, history and forecast chart with a table view                                               | `src/observability/command.ts`, `test/unit/command.test.ts`                                              |

> **Known before this work:** on `main`, the Studio browser suite fails from the "galleries" test onward (25 pass, 24 fail on a clean `main` checkout). Phase A and B tests pass on their own; this is to fix separately.

## Phase B — Privileged access

| #   | Status | Item                               | What it delivers                                                                                                                                                                                                               | Done in                                                                                                   |
| --- | ------ | ---------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------- |
| B1  | ✅     | Approvals for dangerous operations | Owners and admins choose protected operations from a catalogue of 17; each then needs another owner or admin to approve that exact path, used once within an hour (`X-Bauta-Approval`); removing protection is itself approved | `src/admin/privileged.ts`, `migrations/0070_privileged_access.sql`, `test/integration/privileged.test.ts` |
| B2  | ✅     | Just-in-time elevation             | A member asks for a role for up to 8 hours with a reason; another owner or admin approves; sessions gain that role's permissions until it ends by itself or is ended                                                           | `src/admin/access.ts`, `src/admin/privileged.ts`                                                          |
| B3  | ✅     | Break-glass access                 | An owner or the service key opens up to 60 minutes; every owner is emailed, a `security.break_glass` error is logged, every use is audited                                                                                     | `src/admin/privileged.ts`                                                                                 |
| B4  | ✅     | Studio: Privileged access page     | Requests to approve, what is in force, the policy, history; a refused operation offers to ask for approval and Studio retries with it                                                                                          | `studio/app/pages/privileged.js`, `studio/app/api.js`, `test/e2e/studio.test.ts`                          |

## Phase C — Intelligence

| #   | Status | Item                   | What it delivers                                                                                                                                    | Done in                                                                                                                                          |
| --- | ------ | ---------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------ |
| C1  | ✅     | Workload index advisor | Plans the slowest statements, proposes indexes for filtered full scans, measures the gain in a rolled-back trial; Advisors → Indexes                | `src/observability/indexes.ts`, `test/integration/index-advisor.test.ts`                                                                         |
| C2  | ✅     | Behavioural baselines  | Per-route and per-credential norms over 7 days; bursts, error spikes and busy new tokens logged as `security.behaviour_anomaly`; Studio → Baselines | `src/observability/baselines.ts`, `migrations/0071_behaviour_baselines.sql`, `test/unit/baselines.test.ts`, `test/integration/baselines.test.ts` |

## Phase D — Organisation layer

| #   | Status | Item                        | What it delivers                                                                                                                                          | Done in                                                                                                  |
| --- | ------ | --------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------- |
| D1  | ⏸      | Organisation above projects | Waiting for the owner's decision: it changes the rule that nothing crosses between projects                                                               |                                                                                                          |
| D2  | ✅     | Custom roles                | Roles built from the permission list (never `access:manage` or `licence:manage`), assigned and invited like built-in ones; Studio → Access → Custom roles | `src/admin/custom-roles.ts`, `migrations/0072_custom_roles.sql`, `test/integration/custom-roles.test.ts` |

## Phase E — Developer platform

| #   | Status | Item                       | What it delivers                                                                                                                                                                                                                                                   |
| --- | ------ | -------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| E1  | ✅     | Declarative project config | `bauta config plan/apply/export` with `bauta.config.json`: settings (auth providers included), buckets, cron, webhooks; `src/cli/config.ts`, `test/integration/config-as-code.test.ts`                                                                             |
| E2  | ✅     | REST API explorer          | Studio → API → Try it: presets for every table and function; as the public, a user (read-only impersonation) or Studio access; status, timing, headers, body, curl; `studio/app/pages/api-explorer.js`                                                             |
| E3  | ✅     | Workflows                  | Triggers: manual, schedule, table change, queue message; steps: function, SQL, HTTP, queue; run history per step, resume from the failed step; Studio → Workflows; `src/workflows/index.ts`, `migrations/0074_workflows.sql`, `test/integration/workflows.test.ts` |

## Phase F — Studio information architecture

| #   | Status | Item              | What it delivers                                                                                                                                                                                                 |
| --- | ------ | ----------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| F1  | ✅     | New navigation    | Command · Build · Intelligence · Operations groups in `studio/app/main.js`; every route unchanged                                                                                                                |
| F2  | ✅     | Palette and links | Command menu actions and deep links (`?new=true`, explorer `?method&path`) for the new pages; cross-links between API docs, explorer, Functions, Webhooks, Workflows, Access, Privileged access and Organisation |

## Owner decisions on N1–N5 (2026-12-25)

| #   | Decision                                            | What follows                                                                                                                                                                                                                                                                                                       | When                                       |
| --- | --------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------ |
| N1  | Approved, phased                                    | Node.js/TypeScript first, then Python; Deno stays the default. Independently versioned, isolated runtime images (never several runtimes in one shared, unrestricted environment); CPU, memory and time limits; per-runtime dependency management; image scanning; execution monitoring                             | Implementation plan after M6               |
| N2  | Approved, phased                                    | A provider-independent key management interface with adapters for OpenBao, AWS KMS, Google Cloud KMS and Azure Key Vault; envelope encryption, rotation, key versions, audit, keys kept apart from data. Optional: the built-in encryption stays the default, and existing secrets and encrypted data keep working | Implementation plan after M6               |
| N3  | Approved through M6.16                              | No second subsystem: the local model, background embedding jobs, model versions, re-embedding, hybrid search and permission-aware retrieval are M6.16                                                                                                                                                              | M6.16                                      |
| N4  | Architecture approved, implementation deferred      | Regional deployment units, replication, data residency, regional routing, failover, disaster recovery, regional storage and control-plane coordination are designed. One central deployment stays the operating model; no regional servers until demand justifies them                                             | Design in the M6.17 control-plane document |
| N5  | Product direction approved, implementation deferred | The management API is designed for a future provider: stable resource ids, versioned APIs, idempotent operations, state reconciliation, import and deletion semantics. No provider is built until the management API and control plane are stable                                                                  | Design in the M6.17 control-plane document |

# Part 2 — The plan

The strategy's six phases, built only on the gaps the audit in Part 3 found (30 capabilities checked against the code and tests: 14 built, 13 partial, 3 missing).

Based on the strategy "Bautabase — the architectural transformation strategy" and the capability
audit in the audit below (30 capabilities: 14 built, 13 partial, 3 missing).

Rules for every phase:

- Existing production features are extended, not rewritten to fit the roadmap.
- Every number, score and status colour in Studio comes from real telemetry. Nothing decorative.
- No new npm packages, Docker images or apt packages without the owner's approval.
- OPALAVA stays a separate architecture that BautaBase connects to.
- Each phase ships with tests, docs, release notes, and screenshots checked in a browser.

### Phase A — Command centre (Studio, uses data BautaBase already collects)

1. **Overview as a command centre.** Backend health, request volume, error rate and latency (p50/p95)
   with 24-hour trends; database connections and pooler saturation; auth activity; storage use;
   function invocations and failures; realtime connections; backup freshness and restore-test result;
   Sentinel and OPALAVA posture; recent deployments, migrations and settings changes. Sources:
   `/admin/v1/observability/*`, `/admin/v1/health`, `/admin/v1/usage`, `/admin/v1/database/*`,
   `/sentinel/v1/*`, the audit log.
2. **Infrastructure topology.** A live map of this installation: the API gateway, REST, GraphQL, Auth,
   Storage, Realtime, Functions, the pooler, the primary database and replicas, Redis, backup targets
   and the servers running BautaBase, each with its real health and traffic, and links to its page.
3. **Capacity forecasts.** Projections from the metric history already stored: days until the disk,
   the database size limit or `max_connections` is reached, with the trend shown and the method stated.

### Phase B — Privileged access (security, currently missing)

4. **Approvals for dangerous operations** (two-person rule): dropping tables, restoring backups,
   rotating keys, deleting projects, turning off RLS. One member asks, another approves; both audited.
5. **Just-in-time elevation**: a member asks for a higher role for a set time, with a reason; it expires by itself.
6. **Break-glass access**: an emergency path that always works, raises an alert to every owner and is
   recorded in the tamper-evident audit log.

### Phase C — Intelligence

7. **Workload index advisor**: index suggestions from `pg_stat_statements` and query plans, with the
   expected gain and the migration to apply it.
8. **Behavioural baselines** for Sentinel: per-key and per-route norms, with alerts on deviation (beyond fixed thresholds).

### Phase D — Organisation layer

9. **Organisations above projects**, with members and roles that apply across projects.
10. **Custom roles** built from BautaBase's existing permission list.

### Phase E — Developer platform

11. **Declarative project config** (`bauta.config` in the repository): `bauta config plan/apply` for settings,
    auth providers, buckets, cron jobs and webhooks.
12. **REST API explorer** with "try it" against the project's own OpenAPI.
13. **Workflows**: one view tying webhooks, queues, cron and functions into a pipeline with run history.

### Phase F — Studio information architecture

14. **New navigation**: Command (Overview, Topology, Health) · Build (Databases, Auth & IAM, Storage,
    Functions, Realtime & events, APIs) · Intelligence (Database, Security & OPALAVA, Observability,
    Assistant) · Operations (Branches, Migrations, Backup & recovery, Settings). Every existing
    route keeps working. Done after Phase A, so the new Command pages exist.

### Needs the owner's approval before it can start

- Other Edge Function runtimes besides Deno (new runtime images).
- External key management (OpenBao / a cloud KMS for the root keys).
- Embedding generation for vector data (a model provider).
- Multi-region deployment (more servers).
- A Terraform provider.

# Part 3 — Capability audit

Each capability in the strategy, checked against the code and tests (not the menus) before any work was planned. The audit reflects the code before Phase A; the register in Part 1 records what has been built since.

Status key: BUILT = server code + tests + Studio page or CLI. PARTIAL = some of that exists; the gap is named. MISSING = no real code.
Paths are relative to the repo root. Studio routes are hash routes (`#/...`).

| #   | Capability                                         | Status                  | Evidence                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               | What's missing                                                                                                                                                                                                                                                                                                             |
| --- | -------------------------------------------------- | ----------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1   | Multi-project / multi-environment                  | PARTIAL                 | `bauta deploy add-project/projects/remove-project` (src/cli/deploy-projects.ts); `GET /admin/v1/projects` reads registry/projects.json (src/admin/projects.ts); Studio `#/projects` + project switcher (pages/projects.js); branches = isolated DBs with diff/merge/reset/sync/review, per-branch functions/secrets/settings (src/branches/*, `/admin/v1/branches*`, `#/branches`, `#/branches/merge-requests`); tests projects-list, deploy-projects, branches, branches-depth, branch-assets, branch-switcher                        | No central control plane: each project is a separate BautaBase with its own members; the switcher only links to the other Studio. No named environments (staging/prod) other than branches and NODE_ENV. No cross-project dashboard.                                                                                       |
| 2   | Auto REST API (PostgREST-compatible)               | BUILT                   | src/rest/{routes,query,embed,schema}.ts (`/rest/v1/*`); tests api, embed, rest-extras, supabase-compat, unit/query; Studio `#/tables`, `#/api/~docs`                                                                                                                                                                                                                                                                                                                                                                                   | —                                                                                                                                                                                                                                                                                                                          |
| 3   | GraphQL                                            | BUILT                   | src/graphql/{routes,schema}.ts (`POST /graphql/v1`); test graphql.test.ts; Studio `#/api/~graphql` (schema explorer + run query, pages/api.js)                                                                                                                                                                                                                                                                                                                                                                                         | —                                                                                                                                                                                                                                                                                                                          |
| 4   | Connection pooling                                 | BUILT                   | src/pooler/{index,protocol,scram,routes}.ts (transaction + session modes, SCRAM, bans); `/admin/v1/database/pooler`, `/pooler/bans`, `/pools/:id/reconnect`; tests pooler, unit/pooler-scram; Studio connect + observability pooler metrics                                                                                                                                                                                                                                                                                            | —                                                                                                                                                                                                                                                                                                                          |
| 5   | Migrations (CLI, history, drift)                   | BUILT                   | src/cli/migrations.ts (`migration new/list/up/down/validate/diff/drift/pull/generate`), src/db/migrate.ts (checksums, bauta.schema_migrations); `GET /admin/v1/migrations`; Studio `#/database/~migrations`; tests cli (drift), database, trust-ops                                                                                                                                                                                                                                                                                    | —                                                                                                                                                                                                                                                                                                                          |
| 6   | CLI, SDKs, local dev                               | BUILT                   | CLI src/cli/* (`init/start/stop/status/db reset/seed`, functions, storage, users, types); SDKs: JS/TS packages/client, Python clients/python, Dart clients/dart, Swift clients/swift, Kotlin clients/kotlin, C# clients/csharp (each has tests); tests cli, cli-docker, client, typegen                                                                                                                                                                                                                                                | Studio doesn't manage local dev (CLI only), which is expected.                                                                                                                                                                                                                                                             |
| 7   | Org/team/project permissions, scoped tokens        | PARTIAL                 | Per-project roles owner/admin/developer/security/read_only/billing (src/admin/access.ts `ROLES`); PATs with scopes + expiry; members, invites, member SSO (src/admin/members.ts, member-sso.ts); Studio `#/access`, `#/settings/~team`, `#/account/~tokens`; tests access, team-access, members, api-access                                                                                                                                                                                                                            | No organisation layer above projects (members and roles are per project, nothing is shared across projects). Roles are fixed: no custom roles, no resource-level grants (e.g. one bucket or schema).                                                                                                                       |
| 8   | Auth: email, OAuth, MFA, passkeys, SSO/SAML, phone | BUILT                   | src/auth/*: password/OTP/magic link, 21 OAuth providers (providers.ts: github, google, apple, azure, gitlab, slack, linkedin, discord, bitbucket, facebook, figma, kakao, keycloak, notion, spotify, twitch, twitter, workos, zoom, + legacy), mfa.ts (TOTP), passkeys.ts, sso.ts (SAML 2.0 SP-initiated), sms.ts/otp.ts, web3.ts, oauth-server.ts; tests auth-flows, oauth-providers, mfa, passkeys, sso, phone, oidc; Studio `#/auth`, `#/auth/~sso`, `#/auth/~security`                                                             | —                                                                                                                                                                                                                                                                                                                          |
| 9   | S3 protocol + image transforms                     | BUILT                   | src/storage/s3-api.ts, s3-chunked.ts (SigV4); src/images/{service,worker,video}.ts (resize/format/quality, video thumbnails); tests storage-s3, unit/s3-sigv4, images, unit/images, storage-media; Studio `#/storage`, `#/storage/~presets`                                                                                                                                                                                                                                                                                            | —                                                                                                                                                                                                                                                                                                                          |
| 10  | Realtime: changes, broadcast, presence             | BUILT                   | src/realtime/{index,phoenix,channels}.ts (`/realtime/v1/websocket`, `POST /realtime/v1/api/broadcast`); tests channels, realtime-feed, realtime-ops, supabase-compat; Studio `#/realtime`, `#/realtime/inspector`, `#/realtime/policies`                                                                                                                                                                                                                                                                                               | —                                                                                                                                                                                                                                                                                                                          |
| 11  | Edge Functions runtimes                            | BUILT (Deno only)       | src/functions/runtime.ts (`findDeno`, Deno subprocess, lockfile, CPU budgets, warm pool), runtime/harness.js; previews/promote/tests; tests functions, function-ops, function-limits, function-invocations; Studio `#/functions`                                                                                                                                                                                                                                                                                                       | Only Deno. No Node, WASM, Python or container runtimes.                                                                                                                                                                                                                                                                    |
| 12  | Vector / AI data                                   | PARTIAL                 | Vector buckets API `/storage/v1/vector/*` (src/storage/vectors.ts; pgvector HNSW when installed, plain-SQL fallback); test storage-buckets-keys; Studio `#/storage/~vectors`; pgvector shown as an extension                                                                                                                                                                                                                                                                                                                           | No embedding generation (no embedding model or pipeline anywhere in src). No pgvector-specific advisors.                                                                                                                                                                                                                   |
| 13  | Durable queues + cron                              | BUILT                   | pgmq-compatible queues created by migrations/0021_vault_queues.sql (defers to real pgmq when installed); `/admin/v1/queues*` (src/admin/vault-queues.ts); SQL cron `/admin/v1/database/cron*` (src/schema/database-depth.ts, bauta.cron_jobs/cron_runs) + function schedules (src/functions/scheduler.ts, cron.ts); tests vault-queues, database-depth, functions, unit/cron; Studio `#/database/~queues`, `#/database/~cron`                                                                                                          | No dead-letter queue or consumer view for queues (send/read/purge only).                                                                                                                                                                                                                                                   |
| 14  | Database webhooks + event orchestration            | PARTIAL                 | DB webhooks with signed delivery, SSRF guard, retries, dead-letter, replay (src/webhooks/index.ts); project-event webhooks (Standard Webhooks) (src/admin/project-webhooks.ts); tests webhooks, unit/webhooks; Studio `#/webhooks`, `#/api/~webhooks`                                                                                                                                                                                                                                                                                  | No orchestration: no workflow or step engine, fan-out rules or event bus connecting webhooks, queues, cron and functions.                                                                                                                                                                                                  |
| 15  | Sentinel enforcement, OPALAVA                      | BUILT                   | src/sentinel/* (WAF rules, anomaly score `blockScore`, rate limits, brute force, IP blocks, signed rule feed, incidents, config drift); src/opalava/{connector,enforce,protocol,routes}.ts (signed decisions: block_ip, rate_limit, revoke_session, require_mfa, suspend_export, quarantine_object; held/inbox/apply/dismiss); CLI `bauta opalava *`; tests sentinel-ops, sentinel-uploads, unit/rules, unit/sentinel-step1, opalava-connector; Studio `#/security`, `#/security/~rules/incidents/history`, `#/decisions`, `#/opalava` | —                                                                                                                                                                                                                                                                                                                          |
| 16  | RLS / policy analysis                              | BUILT                   | Lints in src/schema/lints.ts + advisor.ts: rls_disabled, rls_no_policies, rls_policy_always_true, policy_exists_rls_disabled, multiple_permissive_policies, auth_rls_initplan, rls_references_user_metadata, api_role_bypasses_rls, etc.; policy tester (src/ai/policies.ts, runs cases as roles inside a rolled-back transaction); tests advisor, advisors, advisor-rules, ai; Studio `#/advisors/~security`, `#/database/~policies`, `#/realtime/policies`                                                                           | No coverage/what-if matrix (who can read or write which tables, per role) beyond the lints and tests you write by hand.                                                                                                                                                                                                    |
| 17  | Secrets vault, key management                      | PARTIAL                 | Vault (pgcrypto, VAULT_KEY) `/admin/v1/vault*`, Studio `#/database/~vault`; function secrets; JWT/vault key rotation (src/ops/secret-rotation.ts); storage encryption with local keys or AWS KMS (src/storage/crypto.ts, STORAGE_KMS_KEY_ID; test unit/storage-crypto); secret scanning (src/admin/secret-scanning.ts); tests vault-queues, secret-rotation, leaked-keys                                                                                                                                                               | KMS is only used for storage objects. Vault, JWT and backup keys are env-var secrets: no external KMS/HSM/Vault for the root keys, and no key inventory UI.                                                                                                                                                                |
| 18  | Privileged access (break-glass, approvals, JIT)    | MISSING                 | Closest pieces: time-limited, read-only-capable impersonation (src/context.ts, banner in main.js); MFA step-up for risky sessions (src/auth/session.ts); token expiry                                                                                                                                                                                                                                                                                                                                                                  | No break-glass accounts, no approval workflow, no just-in-time role elevation, no two-person rule.                                                                                                                                                                                                                         |
| 19  | Runtime threat / anomaly detection                 | PARTIAL                 | Request-level: Sentinel WAF, scan_detected, token_guessing, brute force (src/sentinel/index.ts); auth risk engine with decaying factor scores and containment (src/auth/risk.ts, test risk-engine, Studio `#/auth/~risk`); malware quarantine with clamd (src/storage/quarantine.ts, test storage-quarantine); threshold alerts (src/observability/alerts.ts)                                                                                                                                                                          | No behavioural baselines: the only baseline is `realtime_changes_spike` (src/schema/health-lints.ts). No anomaly detection on SQL, data access volume, exports, admin actions or egress.                                                                                                                                   |
| 20  | Tamper-evident audit trail                         | BUILT                   | sha256 hash chain computed in DB (migration 0056) and re-verified in src/sentinel/audit-chain.ts; Ed25519-signed exports/archives (src/sentinel/audit-proof.ts); `/sentinel/v1/audit-log/{chain,verify,export,signing-key}`; CLI `bauta audit verify [--export]`; tests audit-chain, audit-controls; Studio `#/logs`                                                                                                                                                                                                                   | No external anchoring (e.g. transparency log or WORM storage). Anchors are kept by hand (`--anchor`).                                                                                                                                                                                                                      |
| 21  | Backup integrity, restore tests, PITR              | BUILT                   | src/backup/{service,pitr,crypto,offsite}.ts; `/admin/v1/backups/:id/verify`, automatic test restores with measured RTO, `/backups/pitr/{recover,restore,drill}`; tests backups, backups-owner, pitr, unit/backup-crypto, e2e/pitr; Studio `#/backups` (+ pitr.js)                                                                                                                                                                                                                                                                      | —                                                                                                                                                                                                                                                                                                                          |
| 22  | DB performance intelligence                        | PARTIAL                 | `/admin/v1/database/query-performance` (pg_stat_statements), `/admin/v1/database/explain` (plan tree, `#/database/~explain`), `/admin/v1/observability/performance` (slow queries, seq scans, unindexed FKs with CREATE INDEX SQL), lints unused_index, duplicate_index, never_analyzed; tests database-depth, database-coverage, observability; Studio `#/database/~performance`, `#/advisors/~performance`                                                                                                                           | No workload-based index advisor (no hypopg or what-if indexes); recommendations come only from heuristics. No regression detection over time per query, and no workload classification.                                                                                                                                    |
| 23  | Capacity planning / forecasting                    | MISSING (raw data only) | Data exists: disk_free_percent, db_connections, pool metrics (src/observability/sampler.ts → bauta.metric_points); storage growth from storage.usage_daily (src/storage/logs.ts); lints sequence_exhaustion, connections_near_limit                                                                                                                                                                                                                                                                                                    | No projection anywhere (no "days until disk full", connection or growth forecasts). grep for forecast/projection finds nothing.                                                                                                                                                                                            |
| 24  | Read replicas, failover, multi-region              | PARTIAL                 | Read replicas with lag checks and REST read routing (src/db/replicas.ts, `/admin/v1/replicas*`, test replicas, Studio `#/database/~replicas`); timeline-based failover/switchover (src/db/failover.ts, `/admin/v1/database/failover`, test failover, `#/database/~failover`); `deploy add-standby`, `deploy add-app-server` (tests deploy-standby, deploy-app-server)                                                                                                                                                                  | No multi-region: no region concept, geo-routing or cross-region replication management. BautaBase doesn't create replicas itself (you point it at existing standbys).                                                                                                                                                      |
| 25  | Infrastructure topology view                       | MISSING                 | Only lists: Observability → Servers tab (`#/observability/~infrastructure`, nodes table from sentinel.nodes), replica and failover pages                                                                                                                                                                                                                                                                                                                                                                                               | No visual map of services, nodes, DB primary/standbys, pooler, replicas and their health. All the data needed is available (see the endpoints below).                                                                                                                                                                      |
| 26  | Cost and resource view                             | PARTIAL                 | `GET /admin/v1/usage?month=` (requests, egress/ingress, function invocations and seconds, webhook deliveries, peak realtime connections, DB size, MAU, storage) (src/observability/analytics.ts `usageReport`); Studio `#/observability/~usage`, `#/storage/~usage`                                                                                                                                                                                                                                                                    | No cost model (no prices, no per-resource cost, no budgets). Usage is per project only.                                                                                                                                                                                                                                    |
| 27  | Studio Overview                                    | BUILT (real data)       | studio/app/pages/overview.js calls `/admin/v1/overview`, `/admin/v1/health`, `/admin/v1/getting-started`, `/sentinel/v1/audit-log?limit=12`                                                                                                                                                                                                                                                                                                                                                                                            | All shown values are real; see the section below. It has no time-series, request rate, error-rate or latency chart (those are on `#/observability`), and CPU and memory are for the BautaBase process on this server only.                                                                                                 |
| 28  | Command palette, AI assistant, MCP                 | BUILT                   | studio/app/cmdk.js (Ctrl+K, tables/pages/actions; tested in e2e/studio, studio-depth); AI assistant src/ai/{assistant,routes,policies}.ts (Anthropic SDK; modes sql/security/policies/schema/optimize), test ai.test.ts, Studio `#/assistant`; MCP server at `/mcp` (Streamable HTTP + OAuth, src/mcp/{server,oauth}.ts), test mcp.test.ts, consent `#/mcp-consent`                                                                                                                                                                    | —                                                                                                                                                                                                                                                                                                                          |
| 29  | GitHub/CI, IaC, preview deployments                | PARTIAL                 | GitHub app-less integration: PR → preview branch `pr-<n>` with migrations, push → deploy, commit statuses (src/integrations/github.ts, test github-connection, Studio `#/integrations/github`); `bauta ci github\|gitlab [--preview-branches]` (src/cli/ci.ts, templates.ts); declarative schema `bauta/schema/*.sql` + `migration generate`; settings file export/diff (`/admin/v1/settings/export`, `/settings/diff`, test project-general); function previews and promote                                                           | Settings-as-code has export and diff but no apply endpoint or CLI. There is no single declarative project file covering auth, storage, functions and settings (bauta/config.json holds only name and ports). No Terraform provider. Previews are database branches and function previews; no frontend app preview hosting. |
| 30  | Interactive API explorer / OpenAPI                 | PARTIAL                 | `/openapi.json` (src/openapi.ts, test platform.test.ts); per-table generated API docs with curl and JS snippets (`#/api/~docs`, pages/api.js docsPage); GraphQL explorer that runs queries (`#/api/~graphql`)                                                                                                                                                                                                                                                                                                                          | No "try it" request runner for REST and admin endpoints, and no Swagger/Scalar-style UI over openapi.json (the Studio only links to the raw JSON).                                                                                                                                                                         |

### Studio navigation (studio/app/main.js `NAV_GROUPS`)

- **Project**: Overview `#/overview` · Connect `#/connect` · Projects `#/projects`
- **Database**: Table editor `#/tables` · SQL editor `#/sql` · Notebooks `#/notebooks` · Database `#/database` · Branches `#/branches` · Assistant `#/assistant`
- **Services**: Authentication `#/auth` · Storage `#/storage` · Edge Functions `#/functions` · Webhooks `#/webhooks` · Realtime `#/realtime` · Integrations `#/integrations`
- **Operate**: Issues `#/issues` · Advisors `#/advisors` · Sentinel security `#/security` · Security decisions `#/decisions` · Observability `#/observability` · Backups `#/backups` · Audit log `#/logs`
- **Settings**: Project settings `#/settings` · API `#/api` · Access `#/access` · Licence `#/licence` · OPALAVA `#/opalava` · Compliance `#/compliance`
- Not in the sidebar: `#/account` (tokens, activity, shortcuts), `#/mcp-consent`, `#/cli-login`. There is also a branch switcher in the sidebar.

Each item is gated by a permission (4th tuple element, e.g. `metrics:read`).

Sub-tabs:

- **Database** (`#/database/~x`): schema, advisor, policies, functions, triggers, event-triggers, indexes, views, types, extensions, roles, publications, replication, replicas, failover, storage (Size), statistics, performance, connections, explain, migrations, vault, queues, cron, settings
- **Observability**: overview, logs, query, reports, api, auth, database, functions, realtime, webhooks, infrastructure (Servers), alerts, drains, usage, diagnostics
- **Advisors**: security, performance, health, rules
- **Auth**: settings, security, hooks, templates, oauth-apps, sso, audit, import, data, risk
- **Storage**: access, analytics, downloads, imports, lifecycle, logs, policies, presets, quarantine, usage, vectors
- **Settings**: general, database, backups, team, api, network, storage, realtime, logs, ai
- **API**: keys, docs, graphql, events, webhooks
- **Security**: rules, incidents, history
- **Integrations**: wrappers, stripe-sync, github, pipelines

### Studio Overview today (studio/app/pages/overview.js)

Every value comes from real server state. None is mocked.

- **Header**: version, env and PostgreSQL version, from `/admin/v1/overview`.
- **Quick actions and Get started checklist**: `/admin/v1/getting-started` (src/admin/connect.ts:131). The checklist is computed from the project's real state.
- **Infrastructure card** (`getting-started.infrastructure`):
  - CPU % and memory: the latest sample in bauta.metric_points, i.e. the Node process only, with host total memory from os.totalmem.
  - Disk free %: minimum across sampled dirs.
  - DB connections used/max: pg_stat_activity and max_connections.
  - Last migration (bauta.schema_migrations) and last backup.
- **Project health score / 100**: `/admin/v1/health` (src/observability/health.ts `healthReport`). Covers open alert incidents, error rate, latency, backups, security, database, diagnostics, disk, db-connections, failover, servers and webhooks. Only checks that are not ok are listed.
- **Stats**:
  - Users, new users (7d) and active sessions: auth.users and auth.refresh_tokens.
  - Tables: schema cache.
  - Files and bytes: storage.objects.
  - DB size: pg_database_size.
- **Security card**:
  - Posture: the auditor's last findings by level.
  - Security events (24h): sentinel.events.
  - Blocked IPs: Sentinel in memory.
  - Last audit time.
- **Configuration card**: email confirmation, mail mode, anonymous sign-in, OAuth providers, webhooks and dead deliveries, DB name, last backup with its restore-test status.
- **Recent activity**: `/sentinel/v1/audit-log?limit=12`.
- **Not shown**:
  - No request, error or latency trends (no charts at all).
  - Nothing on realtime, functions, pooler, replicas or failover, beyond what the health checks mention.
  - No multi-node view.

### Telemetry / observability endpoints (for a command-centre Overview)

All take `?range=`/from/to/step where noted (parseRange, src/observability/analytics.ts). Most need `metrics:read`.

**Overall health and readiness**

| Path                                           | Returns                                                                                                                                                                                                                                                                                |
| ---------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `GET /admin/v1/overview`                       | Counts (users, users_7d, sessions, buckets, objects, storage_bytes, tables); DB version, size and name; security (events_24h, serious, active_blocks, findings by level, last_audit); webhooks (hooks, dead_deliveries); backups (schedule, last_success_at, last_verify); auth config |
| `GET /admin/v1/getting-started`                | Checklist plus infrastructure: cpu_percent, memory_bytes, system_memory_bytes, disks[] free %, db_connections and max, last_migration(_at), last_backup_at                                                                                                                             |
| `GET /admin/v1/health`                         | score 0–100, open incidents[], checks[] {id, status ok/warn/fail, title, link}                                                                                                                                                                                                         |
| `GET /health`, `/health/live`, `/health/ready` | Liveness; readiness {database, realtime} (503 when not ready)                                                                                                                                                                                                                          |
| `GET /status.json`, `/status`                  | Public status page (when enabled)                                                                                                                                                                                                                                                      |
| `GET /metrics`                                 | Prometheus text exposition (src/metrics.ts)                                                                                                                                                                                                                                            |
| `GET /admin/v1/diagnostics`                    | Installation diagnostics (src/ops/diagnostics.ts)                                                                                                                                                                                                                                      |
| `GET /admin/v1/support-bundle`                 | tar.gz of diagnostics, health and logs                                                                                                                                                                                                                                                 |

**Request and service dashboards**

| Path                                                                              | Returns                                                                                                                                                           |
| --------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `GET /admin/v1/observability/overview`                                            | Request totals for the range and the previous range, time series, per-service totals (api, auth, storage, realtime, functions, admin, security, webhooks, system) |
| `GET /admin/v1/observability/services/:service`                                   | Series, routes with latency percentiles, status codes for one service                                                                                             |
| `GET /admin/v1/observability/{auth,database,functions,realtime,webhooks,storage}` | Per-area dashboards (series and top lists)                                                                                                                        |

**Infrastructure and metrics**

| Path                                         | Returns                                                                                                                                                                                                                                          |
| -------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `GET /admin/v1/observability/infrastructure` | nodes[] (id, hostname, version, started_at, last_seen, alive, sync_error); per-node series for process_cpu_percent, process_memory_rss_bytes, event_loop_delay_p99_ms, db_pool_waiting, disk_free_percent; latest value of every metric per node |
| `GET /admin/v1/observability/metrics`        | With no name: the metric catalogue (name, sources, last_at). With `name`, `by_node`, `agg`, `labels`: a time series for that metric. Sampled metrics are listed below this table.                                                                |

Metrics the sampler records (src/observability/sampler.ts):

- **Process**: process_cpu_percent, process_memory_rss_bytes, process_heap_used_bytes, event_loop_delay_p99_ms
- **DB pool and connections**: db_pool_total, db_pool_idle, db_pool_waiting, db_connections{state}, db_connections_total, db_connections_by_client
- **Disk**: disk_free_bytes, disk_free_percent
- **Realtime**: realtime_connections, realtime_subscriptions, realtime_messages_in_per_min, realtime_messages_out_per_min, realtime_joins_per_min, realtime_errors_per_min, realtime_connects_per_min, realtime_changes_per_min, realtime_connections_percent, realtime_authz_*
- **Functions**: function_instances
- **Pooler**: pooler_clients, pooler_transactions_per_min, pooler_wait_timeouts_per_min and others

**Database and performance**

| Path                                            | Returns                                                            |
| ----------------------------------------------- | ------------------------------------------------------------------ |
| `GET /admin/v1/observability/performance`       | Slow statements, seq-scan tables, unindexed FKs with suggested SQL |
| `GET /admin/v1/database/query-performance`      | pg_stat_statements rows (sortable)                                 |
| `GET /admin/v1/database/connections`            | Live connections (pg_stat_activity)                                |
| `GET /admin/v1/database/statistics`             | Table statistics                                                   |
| `GET /admin/v1/database/storage`                | Database and table sizes                                           |
| `GET /admin/v1/database/pooler`, `/pooler/bans` | Pooler stats per pool; banned IPs                                  |
| `GET /admin/v1/replicas`, `/replicas/:name`     | Replicas with lag and state                                        |
| `GET /admin/v1/database/failover`               | Primary/standby status and timeline                                |

**Usage**

| Path                                | Returns                                                                                                                                                                        |
| ----------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `GET /admin/v1/usage?month=YYYY-MM` | Requests, egress/ingress bytes, function invocations and seconds, webhook deliveries, peak realtime connections, DB bytes, MAU, new users and total, storage bytes and objects |
| `GET /admin/v1/storage/analytics`   | Storage traffic per day, top buckets, statuses, cache, growth, quotas, top users                                                                                               |

**Realtime**

| Path                                                                                     | Returns                                                                  |
| ---------------------------------------------------------------------------------------- | ------------------------------------------------------------------------ |
| `GET /admin/v1/realtime`, `/realtime/channels`, `/realtime/connections`, `/realtime/log` | Live realtime server state: connections, subscriptions, channels, limits |

**Functions**

| Path                                           | Returns                             |
| ---------------------------------------------- | ----------------------------------- |
| `GET /admin/v1/functions/:name/stats`, `/logs` | Per-function invocations and errors |

**Logs, alerts and drains**

| Path                                                                                 | Returns                                                        |
| ------------------------------------------------------------------------------------ | -------------------------------------------------------------- |
| `GET /admin/v1/logs`, `/logs/histogram`, `/logs/top`, `/logs/sources`, `/traces/:id` | Unified log search, histogram, top-N, sources, trace waterfall |
| `GET /admin/v1/alerts/incidents`, `/alerts/rules`                                    | Firing and resolved alert incidents; rule definitions          |
| `GET /admin/v1/log-drains`                                                           | Drains and their delivery status                               |

**Advisors**

| Path                                         | Returns                                                          |
| -------------------------------------------- | ---------------------------------------------------------------- |
| `GET /admin/v1/advisors`, `/admin/v1/issues` | Advisor lints (security, performance, health) and the issue list |

**Security and audit**

| Path                                                                                         | Returns                                                                              |
| -------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------ |
| `GET /sentinel/v1/report`, `/events`, `/incidents`, `/blocks`, `/coverage`, `/audit/history` | Security posture report, events, incidents, active blocks, rule coverage, audit runs |
| `GET /sentinel/v1/audit-log`, `/audit-log/chain`, `/audit-log/verify`                        | Audit entries, chain head, integrity check                                           |
| `GET /admin/v1/opalava`, `/opalava/decisions`                                                | OPALAVA connection state and decisions                                               |
| `GET /admin/v1/backups`, `/backups/pitr`                                                     | Backup list with verify results; PITR window                                         |

### Genuinely missing or weakest (ranked by impact)

1. **Privileged access management (#18)**: no break-glass, approval workflow, JIT elevation or two-person rule. This is a large gap for a security-focused product.
2. **Topology view (#25)** and **capacity forecasting (#23)**: the data is all there (nodes, replicas, failover, pooler, metric_points, usage_daily), but there is no map and no projection.
3. **Organisation layer (#1/#7)**: no org above projects, and no cross-project control plane or RBAC. Roles are fixed per project.
4. **Anomaly detection (#19)**: only rule- and threshold-based detection. No baselines for SQL, data access, exports or admin behaviour.
5. **Performance intelligence (#22)**: heuristics only. No hypothetical-index advisor and no regression tracking per query over time.
6. **Overview (#27)**: no trend charts, no request/error/latency KPIs, no multi-node or replica/pooler status. CPU and memory are process-local.
7. **Key management (#17)**: root keys (JWT, vault, backup) live in env vars. KMS covers storage objects only.
8. **Event orchestration (#14)**: webhooks, queues and cron exist but are not connected into workflows.
9. **IaC (#29)**: settings export/diff exists but there is no apply, no single declarative project file and no Terraform.
10. **API explorer (#30)**: no REST "try it" and no rendered OpenAPI UI.
11. **Multi-region (#24)**, **cost model (#26)**, **non-Deno function runtimes (#11)** and **embedding generation (#12)** are all absent.
