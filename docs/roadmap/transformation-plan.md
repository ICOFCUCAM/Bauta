# Bautabase transformation plan

Based on the strategy "Bautabase — the architectural transformation strategy" and the capability
audit in [transformation-audit.md](transformation-audit.md) (30 capabilities: 14 built, 13 partial, 3 missing).

Rules for every phase:

- Existing production features are extended, not rewritten to fit the roadmap.
- Every number, score and status colour in Studio comes from real telemetry. Nothing decorative.
- No new npm packages, Docker images or apt packages without the owner's approval.
- OPALAVA stays a separate architecture that Bauta connects to.
- Each phase ships with tests, docs, release notes, and screenshots checked in a browser.

## Phase A — Command centre (Studio, uses data Bauta already collects)

1. **Overview as a command centre.** Backend health, request volume, error rate and latency (p50/p95)
   with 24-hour trends; database connections and pooler saturation; auth activity; storage use;
   function invocations and failures; realtime connections; backup freshness and restore-test result;
   Sentinel and OPALAVA posture; recent deployments, migrations and settings changes. Sources:
   `/admin/v1/observability/*`, `/admin/v1/health`, `/admin/v1/usage`, `/admin/v1/database/*`,
   `/sentinel/v1/*`, the audit log.
2. **Infrastructure topology.** A live map of this installation: the API gateway, REST, GraphQL, Auth,
   Storage, Realtime, Functions, the pooler, the primary database and replicas, Redis, backup targets
   and the servers running Bauta, each with its real health and traffic, and links to its page.
3. **Capacity forecasts.** Projections from the metric history already stored: days until the disk,
   the database size limit or `max_connections` is reached, with the trend shown and the method stated.

## Phase B — Privileged access (security, currently missing)

4. **Approvals for dangerous operations** (two-person rule): dropping tables, restoring backups,
   rotating keys, deleting projects, turning off RLS. One member asks, another approves; both audited.
5. **Just-in-time elevation**: a member asks for a higher role for a set time, with a reason; it expires by itself.
6. **Break-glass access**: an emergency path that always works, raises an alert to every owner and is
   recorded in the tamper-evident audit log.

## Phase C — Intelligence

7. **Workload index advisor**: index suggestions from `pg_stat_statements` and query plans, with the
   expected gain and the migration to apply it.
8. **Behavioural baselines** for Sentinel: per-key and per-route norms, with alerts on deviation (beyond fixed thresholds).

## Phase D — Organisation layer

9. **Organisations above projects**, with members and roles that apply across projects.
10. **Custom roles** built from Bauta's existing permission list.

## Phase E — Developer platform

11. **Declarative project config** (`bauta.config` in the repository): `bauta config plan/apply` for settings,
    auth providers, buckets, cron jobs and webhooks.
12. **REST API explorer** with "try it" against the project's own OpenAPI.
13. **Workflows**: one view tying webhooks, queues, cron and functions into a pipeline with run history.

## Phase F — Studio information architecture

14. **New navigation**: Command (Overview, Topology, Health) · Build (Databases, Auth & IAM, Storage,
    Functions, Realtime & events, APIs) · Intelligence (Database, Security & OPALAVA, Observability,
    Assistant) · Operations (Branches, Migrations, Backup & recovery, Settings). Every existing
    route keeps working. Done after Phase A, so the new Command pages exist.

## Needs the owner's approval before it can start

- Other Edge Function runtimes besides Deno (new runtime images).
- External key management (OpenBao / a cloud KMS for the root keys).
- Embedding generation for vector data (a model provider).
- Multi-region deployment (more servers).
- A Terraform provider.
