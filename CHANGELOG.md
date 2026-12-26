# Changelog

All notable changes to this project are documented here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and the project uses
[Semantic Versioning](https://semver.org/).

## [Unreleased]

### The product is called BautaBase

- The product's name is now **BautaBase**, and its dashboard **BautaBase Studio**: the website, Studio (sign-in, title, navigation), the CLI's messages, emails and the documentation.
- Nothing you configure or call is renamed. The `bauta` command, `BAUTA_*` settings, `X-Bauta-*` and `Bauta-*` headers, the `bauta` database schema and role, token issuers, the client libraries (`Bauta` in Swift, Kotlin, Dart and .NET; `bauta` in Python), the `bauta-container` AppArmor profile and its published hashes, and the repository address all stay as they are. Entries below this one keep the name they were written with.

### Edge Functions sandbox in Docker: the Bauta container profiles

- Bauta has its own AppArmor (`bauta-container`) and seccomp profiles for its container: Docker's defaults plus only what bubblewrap needs to build a function's sandbox, so the OS sandbox works in Docker on Ubuntu 24.04 hosts without turning off `kernel.apparmor_restrict_unprivileged_userns` or touching any other container. They are opt-in (`BAUTA_APPARMOR_PROFILE`, `BAUTA_SECCOMP_PROFILE`); unset, the compose files use Docker's defaults as before. See [docs/functions.md](docs/functions.md#in-docker-the-bauta-container-profiles) and the [security review](docs/audit/2026-12-function-sandbox-profiles.md).
- Each function now also gets a seccomp filter of its own: no namespaces, mounts, `pivot_root` or `chroot`. And it gets no `/proc` at all (before, it saw its own processes there).
- `bauta sandbox profile <apparmor|seccomp>` prints the profiles for the host; `bauta sandbox verify`, run in the Bauta container, checks the profiles and the sandbox end to end.

### Sentinel and OPALAVA for security staff only

- Sentinel and OPALAVA have their own permissions: `sentinel:read` / `sentinel:write` and `opalava:read` / `opalava:write`. Owners, admins and the `security` role have them; developers, read-only and billing members don't. Before, every role with `security:read` (including developers and read-only members) could view both.
- Studio hides Sentinel's pages, Security decisions and OPALAVA without them (Privileged access stays under Security for everyone who had it). The server leaves Sentinel's figures out of the Overview (`security: null`), the Sentinel and OPALAVA parts out of the topology map, and Sentinel's audit findings and incidents out of the Issues inbox.
- `security:read` / `security:write` still cover security settings, signing keys, diagnostics and deployment gates. Access tokens and custom roles that should keep Sentinel or OPALAVA need the new permissions added.

### Sentinel needs a licence on self-hosted installations

- Sentinel (signature rules, behavioural detection, IP blocks, upload inspection and virus scanning, the posture audit and its workspace) runs on a self-hosted installation only while a licence is active, expiring or in its grace period. The check is on the server: the Sentinel API answers `403 sentinel_unlicensed` without one.
- Bauta's built-in protections never depend on a licence: rate limits per address and on sign-in, account lockout, limits per key and user, row level security, API key checks, upload limits, the SSRF guard and the audit log.
- Advanced Sentinel (`advanced_sentinel`) adds the signed rule feed and custom rules. Licences of the new cloud edition get full Sentinel.
- An installation upgraded from an earlier version keeps Sentinel for 30 days after the upgrade; new installations have no such period.
- Administrators are told in the issues inbox, the release gates and the server log; every change is recorded in the licence history. Studio shows the reason and the built-in protections in place of the Sentinel pages, and Settings → Licence shows Sentinel's status.

### Platform depth (master mandate, phase M6)

Seventeen platform items (`docs/roadmap/MASTER-MANDATE.md`, M6). New settings are off or keep today's behaviour unless set; one storage behaviour changes on purpose and is marked below.

- **API impact of schema changes** (M6.1): schema previews, `POST /admin/v1/database/diff`, branch diffs and the migrations dry run report what a change does to REST, GraphQL and RPC clients: breaking (something removed, a value newly required, a changed JSON shape or function signature), types only, or additions. `bauta migration validate` fails on a breaking change unless `--allow-breaking` is given, so CI can gate on it.
- **Deprecation headers** (M6.1): a table, view or function whose comment holds `@deprecated <date> [sunset=<date>] [link=<url>]` answers with `Deprecation`, `Sunset` and `Link` headers (readable by browsers) and is marked deprecated in the OpenAPI document.
- **Index advisor never builds from a GET** (M6.2): with hypopg it measures with hypothetical indexes; without it, a GET suggests without measuring and `POST {"measure": true}` measures with trial indexes, which Studio explains lock writes while they build.
- **Resource limits and pinned images** (M6.3): every generated stack (`deploy init`, `add-project`, `add-standby`, `add-app-server`) sets memory, CPU and process limits, each overridable in `.env`. `bauta deploy pin` writes the digests of the PostgreSQL, Caddy and ClamAV images the server has into `.env`, so Compose runs exactly those builds. The root `docker-compose.yml` takes `POSTGRES_IMAGE` and still defaults to PostgreSQL 16, because changing the default would stop an existing 16 data volume.
- **Upgrading several servers** (M6.4): `bauta upgrade --to X --all-servers` upgrades this server, then each app server over SSH in turn, with a preflight first; a failure puts that server back on its version and stops. New CI job: two projects behind one Caddy that can't reach each other's database, a standby that follows its primary, and `remove-project` with its final dump. The deploy contracts are documented for deployment tools.
- **More reads on replicas** (M6.5): RPC calls with GET and GraphQL queries go to a healthy read replica, with the primary as fallback; GraphQL to-many relations over a one-column foreign key are fetched in one query per relation instead of one per parent row.
- **Typed schema changes and role-aware plans** (M6.6): `POST /admin/v1/database/ddl` takes operations (create, rename, alter and drop tables, columns and indexes; row level security) instead of SQL text, quotes every name, builds indexes concurrently and applies with a lock timeout. `POST /admin/v1/database/explain` can plan a query as `anon` or `authenticated` with given claims, so policies show in the plan; Studio's Explain tab has "Plan as".
- **Branch data masking** (M6.7): rules replace chosen columns in a data branch's copy before anyone can use it (null, redact, email, phone, hash, zero). Studio suggests columns that look personal. Hashing doesn't protect short or guessable values, and the docs say so.
- **Rate limits by caller** (M6.8): `RATE_LIMIT_PER_KEY`, `RATE_LIMIT_PER_USER` and `RATE_LIMIT_GROUPS` (for example `rest:600,storage:120`), off unless set, shared across servers, answering `429` with `Retry-After` and `RateLimit-*` headers.
- **Locks follow object versions** (M6.9): an archived version keeps its retention and legal hold, and can't be deleted while they apply; S3 `ListObjectVersions` and `versionId`; `max_versions` per bucket. **Changed behaviour:** in a versioned bucket, overwriting or deleting a locked object now succeeds, because its locked contents are kept as a locked version (the S3 Object Lock model). Unversioned buckets behave as before.
- **Image cache limit** (M6.10): `IMAGE_CACHE_MAX_BYTES` (default 1 GB); the least recently used variants are removed, and rendered again from the original when asked for.
- **Ordered realtime changes** (M6.11): each server delivers database changes one at a time in commit order, and checks row level security once per group of subscribers with the same claims instead of once per subscription. Tested on two servers.
- **Plain function variables** (M6.12): non-secret variables for Edge Functions next to secrets, limited to chosen functions, managed with the functions permissions.
- **Vector indexes built in the background** (M6.13): HNSW indexes are built concurrently, so writes continue during the build and queries use exact search until the index is ready.
- **Fewer round trips** (M6.14): the per-request settings go in one message, so a REST read takes three queries instead of six. `Prefer: count=planned` and `count=estimated` work as in PostgREST.
- **SCIM and SAML** (M6.15): SCIM 2.0 provisioning of users and of Studio members, with group-to-role mappings (never to owner); SAML sign-in for Studio members; SAML Single Logout and encrypted assertions.
- **Semantic search** (M6.16): see the section below.
- **Control plane design** (M6.17): the design for the Bautabase cloud, reviewed and approved by the owner.

### Semantic search (master mandate, M6.16)

- **Search indexes** (Database → Semantic search, `/admin/v1/embeddings`): pick a table and a text column, and every row gets an embedding from a local model. A trigger queues new and changed rows in the same transaction; a deleted row loses its vector at once. Inserts, updates and deletes never wait for or depend on the model.
- A worker embeds queued rows in batches under a lease (a crashed worker's rows are taken again), backs off when the model fails (5 seconds up to 10 minutes, never dropping a row), and embeds again a row that changed while it was being worked on.
- **`POST /search/v1/<index>`** ranks rows by meaning (cosine similarity) and by words (PostgreSQL full-text, with a language of your choice) and merges the two with Reciprocal Rank Fusion. Rows are read with the caller's role, so row level security applies. When the model is down, search answers by words alone and says so.
- Only close matches count by meaning: each index has a close-match threshold (cosine similarity, `EMBEDDINGS_MIN_SIMILARITY`, 0.8 to start; changeable per index and per request), and every result shows its similarity. Rows containing the search words still count.
- Tables with a primary key of several columns work (the key is a JSON array of the values); rows are looked up through the primary key's index.
- Large tables: a GIN index on the column's full-text expression is built in the background, and with pgvector an HNSW index makes ranking by meaning approximate nearest-neighbour search; Studio shows which one an index uses.
- The model is Hugging Face Text Embeddings Inference with `intfloat/multilingual-e5-small` (Norwegian, English and about 100 other languages, 384 dimensions, CPU, about 1 GB): `bauta deploy init --embeddings` adds it as an optional, unpublished container. e5's `query:` and `passage:` prefixes are added for you, and every vector's size is checked. No new npm dependency.

### Studio shell and interaction

- A workspace with six pages or fewer (Overview, Webhooks, Realtime, Edge Functions, Logs, Project settings and others) shows them as tabs above the page instead of a second column; larger ones (Database, Authentication, Storage, Security) keep their menu.
- Settings no longer use a third column: their sections are a row of pills above the form, with the sign-in providers folded into one group that says how many are on. Each setting shows its plain name; **Variable names** shows the environment variable behind it.
- Overview leads with service health, then **Needs attention** (failing checks, open incidents and urgent findings, each linking to its fix) beside a shorter **Get started** that lists what is left first. Project details and the server sit side by side, and the quick actions are in the page header.
- Sign-in: the form beside a panel that says what Bauta is. Security pages share the light workspace; the Sentinel identity is the dark-green header band.
- Interaction: a pointer and a hover state on everything clickable, link cards that lift, a press on buttons, a focus ring on fields, rows that answer the pointer, pages and dialogs that ease in (all off with reduced motion). Toasts carry an icon and can hold an action such as Undo. One empty state on every page, and long page descriptions fold to two lines with **More**.
- Keyboard: **G** then a letter goes to a workspace (O Overview, T Table editor, S SQL editor, D Database, A Authentication, B Storage, F Edge Functions, I Issues, L Logs, M Monitoring, X Security, P Project settings). It can be turned off or bound to another key under Account → Keyboard shortcuts.
- The workspace list fades at the bottom when there is more to scroll to.

### Studio engine

- Studio loads each page's code the first time it opens (and starts when its link is hovered): before the first screen it fetches about 180 KB of JavaScript instead of 1.6 MB.
- A component engine for Studio pages: Preact with Signals, written as htm templates, with no build step (about 12 KB compressed; MIT and Apache-2.0, licences in `studio/app/vendor/licenses/`). It comes with one data cache for admin API calls (shared requests, background refresh, refresh on tab focus, edits shown at once and rolled back if refused, emptied at sign-out), a virtualised list and a per-part error boundary with retry.
- The **Audit log** is the first page on it: older entries load as you scroll (only the rows in view are drawn, so thousands stay smooth), details open in a panel, a deleted saved search disappears at once, and the anchor checks refresh only their panel.

### Studio look

- A new design system: neutral surfaces with one forest-green accent, and a dark theme designed on its own (near-black, panels stepping up in lightness, hairline borders). All text meets WCAG AA contrast in both themes.
- Buttons with depth and a press effect; one heading row in every card; figures inside a card separated by hairlines instead of boxed; a translucent header; tighter navigation rows.
- Pages load with a placeholder shaped like the page instead of "Loading…", and fade in (both off with reduced motion). The sign-in card is centred on the screen.
- Overview: Project and Get started side by side, Services next to Project health, a clearer step list. Fixed: badges in tables (log levels) could be squeezed to one letter a line.

### Studio navigation

- The navigation shows every workspace by name, in five groups that fold: Project, Build, Develop, Observe and Platform (36 rail icons became 23 workspaces). It still folds down to icons.
- **Database** is one workspace: the table and SQL editors, notebooks, schema, migrations, branches, performance, operations, backups, security and configuration. Every workspace menu opens with its icon, name, purpose and live figures; Edge Functions has Secrets, Variables and its report.
- **Connect** is a full-width integration centre with five large tabs: Framework, Server, Direct, ORM and MCP. Client libraries and the CLI are under API.
- Addresses are unchanged. Fixed: a chart tooltip could stay on screen after leaving a page, and breadcrumbs repeated a tab's name.

### Fixed

- Studio sign-in: after a session ended (idle timeout, or signed out on another device), signing in again could fail with "This access token or session is invalid, expired or revoked" until the browser was closed, because the old session cookie was checked before the password. Sign-in, password reset, invitations and the single sign-on hand-off now ignore it, and the new sign-in replaces it.
- Point-in-time recovery: if the archive's `key.json` went missing while WAL was being archived, Bauta wrote a new salt there while still encrypting with the old key, so recovery read the archive as garbage ("incorrect header check"), and an off-site restore kept the wrong local file instead of fetching the right one. It now puts back the salt in use.
- Notebooks: "Saved" could show while a text cell's change was still waiting to be sent, so leaving the page then lost it. Done now saves at once.
- The OpenAPI document now lists the SCIM endpoints (`/scim/v2` and `/admin/scim/v2`), with their own SCIM token scheme.
- Bauta no longer refuses to start, with `DATABASE_SQL_URL` set, when a table belongs to a role it can't grant for: it grants table by table and logs the tables it left out.
- The standby scripts work on Debian-based PostgreSQL images (`gosu`). `bauta deploy add-standby --refresh-scripts` rewrites an existing standby's scripts with the new version's and changes nothing else.

### Developer experience (master mandate, phase M5)

Five developer-experience items (`docs/roadmap/MASTER-MANDATE.md`, M5). Every change is additive: no endpoint, response or default changed for valid requests.

- **Supabase compatibility** (M5.1): `supabase-js` tests for `functions.invoke`, presence, OAuth with PKCE, MFA, one-time codes, resumable (TUS) uploads, image transforms, and a real `supabase/migrations` folder through `bauta migration up --dir`. Two known differences are listed in `docs/supabase-comparison.md`.
- **Framework smoke apps** (M5.2): Next.js, React, Vue, SvelteKit, Astro, Nuxt and Angular apps install the client from the checkout, build, and run the Connect snippet against a test server; one CI job per framework. The SvelteKit snippet now targets SvelteKit 3; an Angular target was added to Connect.
- **Examples** (M5.3): `examples/` with tested starters: a Next.js todo app (server actions, HttpOnly session cookies, row level security, checked in a browser as two users), a Python command-line app (ruff, mypy strict, pytest) and a Flutter app whose Dart core is analysed and tested in CI.
- **Types for more languages** (M5.4): `GET /rest/v1/_types?lang=python|dart|swift|kotlin|csharp` and `bauta types --lang`. Names from the schema are escaped per language and made unique. Golden files in `test/golden/types/` are compiled in CI with each client's toolchain.
- **Request validation** (M5.5): bodies of the admin groups are checked against `/openapi.json` before the handler runs; a body of the wrong shape gets `400 validation_failed` naming the field. Three spec entries were corrected to match their handlers (custom member roles, `expires_in_days: "never"`, function secret scopes).
- **OpenAPI for your tables** (M5.5): `GET /rest/v1/` with `Accept: application/openapi+json` returns OpenAPI 3.1 for the tables, views and functions, with JSON Schema rows; tests check that returned rows match it.
- **Fixed: WAL archiving paused during scheduled base backups** (found while checking M5): the point-in-time recovery loop waited for a scheduled base backup to finish, so on a large database finished WAL segments were neither archived nor copied off-site until it did. The scheduled backup now runs in the background, as off-site copies already did. The multipart path of off-site uploads (files over 16 MB) is now tested.

### Studio (master mandate, phase M4)

The Studio redesign: one application shell with specialised working areas per module (`docs/roadmap/MASTER-MANDATE.md`, M4; `docs/roadmap/STUDIO-CONSOLE.md`). No page address, API or permission was removed; old addresses still open their pages.

- **Shell and navigation** (M4.1, M4.C2): a header with the project, organisation, environment, branch, search, connection status, notifications, help and profile; a module rail grouped Project, Database, Services, Developer tools, Operations and Platform; a contextual sidebar per module from one navigation definition, which also builds the breadcrumb. Loading and error states per route.
- **Design tokens** (M4.2): spacing, type, elevation and motion scales, one dark-theme block, reduced motion, distinct icons.
- **Module workspaces** (M4.C3): Database, Authentication, Storage, Functions, Realtime, Webhooks, Integrations, Monitoring, Security and Settings each keep the shared shell with working areas of their own; a Client libraries page.
- **Connect centre** (M4.C4): Framework, Server, Direct, ORM and MCP, in guided steps, with commands, environment and files, the package manager of your choice, copy-all, syntax highlighting and a check against this server. An MCP page.
- **Charts** (M4.3): y-axes with gridlines, legends, multi-series lines, stacked bars and a latency histogram; tooltips on hover and keyboard focus; a table view for each chart.
- **Overview** (M4.4): grouped into Project, Service health, Infrastructure, Developer activity and Operational status, with service tiles for functions, realtime, events, authentication and the database from `GET /admin/v1/observability/kpis` (measured figures only; what is not measured says so).
- **Topology** (M4.5): client applications, background jobs and external services as nodes from real data; an inspector with metrics, a 24-hour trend and connections; arrow-key movement, a layer filter, rates on busy links and a 30-second refresh.
- **Deployments and environments** (M4.6, migration 0091): a deployment history from server starts, `bauta upgrade`, deployers that report in (`POST /admin/v1/deployments`, for DeployPro) and GitHub deploy runs. Linked projects can be labelled with the environment they serve; the header's environment chip then becomes a selector (`GET /admin/v1/environments`).
- **Function tabs** (M4.7): a function's page has tabs with their own addresses; the editor, test and invocations stay together.
- **Validation** (M4.C6): browser tests for every rail and sidebar entry, the new pages in both themes and at 390 px, a read-only token's view of Deployments, and the pages that had none (Projects, Organisation, OPALAVA, Security decisions, Compliance).

### Observability (master mandate, phase M3)

Seven items from the observability and operations register (`docs/roadmap/MASTER-MANDATE.md`, M3).

- **SLOs and error budgets** (M3.1, migration 0086): availability and latency objectives per service, measured from the request counts, with the budget left, burn rates over 1 hour, 6 hours and 3 days, and one-click fast and slow burn-rate alerts (`slo_burn_rate`). Observability → SLOs.
- **Incident handling** (M3.1): acknowledge, assign, add notes, resolve; a runbook link from the rule. Incidents open in a dialog with their timeline.
- **Error tracking** (M3.2, migration 0087): server 5xx errors and Edge Function errors are grouped by a fingerprint of their stack (in-app frames, without line numbers or install paths), with first and last seen, counts per hour and release, the last trace, and regressions when a resolved group comes back. Secrets are scrubbed before storing. Observability → Errors; alert kind `error_groups_new`.
- **More alert kinds and silences** (M3.3, migration 0088): `queue_backlog`, `queue_oldest_age_seconds`, `workflow_failure_rate`, `cdn_purges_failing`. Silences mute a rule for up to 30 days with a reason; an incident still firing when the silence ends is notified then.
- **Traces carried further, and exported** (M3.4, migration 0089): `traceparent` is allowed and exposed by CORS; a request's transaction sets `application_name` to its traceparent (visible in `pg_stat_activity` and the Postgres log); webhook deliveries send `traceparent` and are spans in the trace; Realtime joins are spans. Stored spans can be sent to an OpenTelemetry collector with the standard `OTEL_EXPORTER_OTLP_*` variables (`GET /admin/v1/observability/trace-export`).
- **Database server metrics and API breakdown** (M3.5, migration 0090): WAL, checkpoints, disk I/O, temporary files, transaction ID age and dead rows on the Database dashboard, with alert kinds `db_xid_wraparound_percent`, `db_dead_rows_percent` and `db_temp_bytes_per_min`. Requests broken down by table, credential and client (`GET /admin/v1/observability/breakdown`). Each Edge Function invocation records its peak memory, and stats split cold from warm runs.
- **The assistant reads operations data** (M3.6): read-only `search_logs`, `get_trace`, `list_error_groups` and `list_incidents` tools, for administrators who may read them, with personal data and secrets removed before anything reaches the model.
- **New telemetry tables are split by day** (M3.7, D-18): SLO samples, error events and the API breakdown; retention drops whole days. Existing tables are unchanged.
- **In-place restores work with partitioned tables** (M3.7): a `--clean` restore no longer tries to drop what a partition inherits from its table (its copy of the primary key, its attached indexes), which Postgres refuses. When psql stops on an error, pg_restore is now stopped too, so a failed restore reports the error instead of waiting forever.

Fixed along the way:

- The caller's span id in an incoming `traceparent` was dropped, so a request appeared as a new root in outside tracers. It is now the request span's parent.

### Reliability (master mandate, phase M2)

Nine items from the recovery and reliability register (`docs/roadmap/MASTER-MANDATE.md`, M2).

- **The PITR archive goes off-site** (M2.1): WAL segments and base backups are copied to the backup bucket (`BACKUP_S3_*`) as they are made, and a recovery fetches what the server no longer has.
- **Recovery drills on a schedule** (M2.2): `PITR_DRILL_SCHEDULE` (weekly by default) recovers into a scratch database and checks it. New alert kinds: `pitr_streaming`, `wal_slot_retained_bytes`, `replica_lag_bytes`, `drill_age_days`.
- **Off-site copies are read back and checked on a schedule** (M2.3, migration 0083): `BACKUP_OFFSITE_VERIFY_SCHEDULE` (weekly) checks every file against its recorded SHA-256; damage raises a posture finding. `POST /admin/v1/backups/offsite/verify` runs it now.
- **Disaster recovery plan** (M2.4): `docs/operations/disaster-recovery.md`, with scenarios, what to keep outside the host and a drill cadence. The Backups page shows the recovery objectives measured from real drills.
- **Queue dead-letter policies** (M2.5, migration 0082): a maximum read count and a dead-letter queue per queue; depth and oldest-message age are sampled.
- **Migrations use a lock timeout** (M2.6): `MIGRATION_LOCK_TIMEOUT` (10 s), so a migration behind a long transaction fails fast instead of blocking every query.
- **Retries for scheduled functions and SQL cron** (M2.7, migration 0084): up to 10 retries with backoff, per schedule. Each scheduled run carries an idempotency key (`idempotency-key` header, `bauta.cron_idempotency_key` setting), and so do workflow function and HTTP steps. `GET /admin/v1/schedules` and Studio's "Every schedule" list everything that runs by itself. Delivery guarantees are documented per subsystem (docs/functions.md).
- **Edge Functions run in an OS sandbox** (M2.8, D-10): bubblewrap namespaces with a read-only file system holding only what the function needs, as another user (65534) when the server runs as root, with limits on open files, file size and core dumps. `FUNCTIONS_SANDBOX=auto` uses it when the host allows user namespaces and says so in the posture audit when it cannot. The Docker image installs bubblewrap.
- **Audit anchors** (M2.9, D-20, migration 0085): both audit chains' heads, signed, written hourly to a bucket with S3 Object Lock (`AUDIT_ANCHOR_S3_*`) and checked daily against the database. A rebuilt or shortened chain raises a critical finding.

Fixed along the way:

- **Edge Functions run the dependency versions their lockfile pins.** They ran without the lockfile recorded and verified at deploy (`--no-lock`), so when another function brought a newer version of the same package into the shared cache, a function could run that version instead, or fail to start. They now run with their lockfile, frozen.
- Scheduled off-site checks (M2.3) never started, because a schedule that had never run was never due.
- The CI files `bauta` generates asked for a token with `sql:write`; applying migrations needs `sql:owner` since M1.13.

### Security (master mandate, phase M1)

Seventeen fixes from the security and correctness audit (`docs/roadmap/MASTER-MANDATE.md`, register M1).

- **SQL editor** (M1.1): its own connection pool; every connection's session settings are reset when it goes back; only the rows shown (1,000) are read from the server.
- **AI policy tester** (M1.2): setup SQL from the assistant is limited to policies, RLS, table grants, policy comments and test rows, and runs on the connection without the vault key; with `AI_ALLOW_DATA=false` database errors that can quote data reach the model as their SQLSTATE only; the `ai.chat` audit entry records every statement the model ran.
- **Edge Functions can't call the management API or MCP** (M1.3), including through the project's own address.
- **HTTPS auth hooks** (M1.4) go through the same address guard as webhooks and don't follow redirects.
- **Broadcasts larger than 8,000 bytes are delivered** (M1.5): the payload is stored and only its id is sent through `NOTIFY` (migration 0075).
- **Generated deployments trust only Caddy** to say who the client is (M1.6): `TRUST_PROXY_SECRET`, sent by Caddy; other containers on the shared network can't choose a client address.
- **Database webhook signing secrets and headers are sealed at rest** (M1.7, migration 0076); the plain columns stay until you drop them.
- **Schema changes reach every server's schema cache** (M1.8), including changes made outside Bauta (`SCHEMA_CHECK_INTERVAL`).
- **Failed queue messages go to a dead-letter queue** (M1.9): when a queue-triggered workflow run fails for good, its message moves to `<queue>_dlq` (or a queue you name; `false` keeps the old delete) with the run's error.
- **Privileged access** (M1.10): SQL writes to `bauta.*`, user erasure, releasing a legal hold and full-access tokens can need a second person, bound to the exact request body (`body_sha256`, migration 0077). Service-key sign-ins to Studio are audited; posture findings for them and for legacy JWT keys.
- **Files that couldn't be virus-scanned** (over the scan size, or during a scanner outage) are held as pending, readable only by their owner and the service key, and rescanned (M1.11, migration 0078); in production uploads are refused while the scanner is down (D-5). `bauta deploy init --clamav` adds ClamAV.
- **End users** (M1.12, migration 0079): MFA recovery codes (10 one-time codes, stored hashed); linking another sign-in method by hand (`AUTH_MANUAL_LINKING=true`, off by default); identities carry `identity_id` and `user_id`, as `unlinkIdentity()` expects.
- **Developers can no longer become owners** (M1.13, D-4): `sql:write` now runs on a restricted database role (`bauta_sql`, `DATABASE_SQL_URL`); full SQL is the new `sql:owner`; Edge Functions with the service key need the new `functions:privileged`. Neither can be put in a custom role. New deployments protect the dangerous operations by default.
- **Studio** (M1.14, D-11): member sessions live in an `HttpOnly`, `SameSite=Strict` cookie, not in `sessionStorage`; in production a browser can't use the service key for the management API unless break-glass is open; new deployments start with legacy JWT keys off (`API_LEGACY_KEYS_ENABLED=false`).
- **Edge Function secrets get their own key** (M1.15, D-15): `FUNCTION_SECRETS_KEY` (generated for new deployments), with `FUNCTION_SECRETS_KEY_PREVIOUS` for rotation and re-sealing on start. Every secret setting can be read from a file (`NAME_FILE`).
- **CI** (M1.16, D-21): secret scanning (gitleaks) over files and commits, image scanning (Trivy; critical findings with a fix fail), dependency review on pull requests, and every action pinned to a commit. The runtime image no longer contains npm, npx or corepack.
- **The Auth audit trail is append-only and hash-chained** (M1.17, migration 0081), with `GET /auth/v1/admin/audit/verify`; erasure and retention keep it verifiable.

### Changed (master mandate, phase M1)

- `sql:write` means the restricted SQL role; members who need owner SQL need `sql:owner` (owners and admins have it). Existing deployments need the `bauta_sql` role to give `sql:write` anything ([how](docs/deployment.md#the-sql-role-for-developers)).
- In production (`NODE_ENV=production`), Studio refuses a service-key sign-in from a browser (`service_key_interactive_disabled`); sign in as a team member. The CLI and server-to-server calls are unchanged.
- Retention never deletes the newest Auth audit entry.

### Added

- **Studio navigation** (transformation plan, phase F). The sidebar is now Command · Build · Intelligence · Operations; every page keeps its address. The command menu reaches the new pages (API explorer, index suggestions, capacity, topology, baselines, approvals, custom roles, workflows, organisation), and related pages link to each other (API docs → Try it, Functions and Webhooks → Workflows, Access → Privileged access and Organisation).
- **Review fixes for phases D–F.** The API explorer sends requests only to this project's own APIs (`/rest`, `/storage`, `/graphql`, `/functions`, `/auth`), so a crafted link can't send your Studio key to another site. A workflow run keeps its lease while it runs, and a run taken over by another server can no longer be recorded twice; one taken over with no attempts left ends as failed. Deleting a workflow removes its database trigger even if the table was renamed. HTTP step headers are never shown (saving the form unchanged keeps them). Custom roles can't hold `sql:write`, since SQL runs as the database owner. `bauta config plan` hides the login and query of URLs, and `--check` no longer counts secrets and webhook headers (which can't be compared) as drift. Every new route is in the OpenAPI document.
- **Workflows** (transformation plan, phase E3). A trigger (manual, schedule, table change or queue message) and ordered steps (Edge Function, SQL, HTTP, queue), with every run's step results, retries that resume from the failed step, and Studio → Workflows. See [functions.md](docs/functions.md#workflows).
- **API explorer** (transformation plan, phase E2). Studio → API → Try it sends REST requests as the public, as one of your users (read-only, audited) or with full access, with presets for every table and function, and shows the response and the curl equivalent.
- **Project as code** (transformation plan, phase E1). `bauta config plan | apply | export` with `bauta.config.json`: settings, buckets, cron jobs and webhooks, compared field by field and applied through the audited admin API. Secrets come from `${env:NAME}`; nothing is deleted unless the file asks. See [cli.md](docs/cli.md#project-as-code).
- **Organisation** (transformation plan, phase D1). A project can be the organisation the others trust for Studio sign-in: it is an OpenID Connect provider for its members (`/org/v1`), each other project points its member single sign-on at it, and members approve each sign-in in the organisation's Studio. Only a five-minute signed statement of who is signing in crosses; each project keeps its own roles, sessions and audit log. Studio → Organisation. See [access.md](docs/access.md#organisation).
- **Custom roles** (transformation plan, phase D2): roles built from Bauta's permission list, assigned to members and offered when inviting like the built-in ones; they can't hold `access:manage` or `licence:manage`. Studio → Access → Custom roles. See [access.md](docs/access.md#custom-roles).
- **Index advisor** (transformation plan, phase C1). Advisors → Indexes plans the slowest statements from `pg_stat_statements` (or a query you paste), finds full scans of filtered tables and proposes an index, with the gain measured by building it in a rolled-back transaction and planning again. Statements with parameters are planned generically (on PostgreSQL 14 and 15 through a prepared statement). See [observability.md](docs/observability.md#index-advisor).
- **Behavioural baselines** (phase C2). Requests are now counted per credential; Bauta learns each route's and credential's usual volume and error share over 7 days and flags bursts, error spikes and busy new tokens as `security.behaviour_anomaly` events. Studio → Baselines. See [observability.md](docs/observability.md#behavioural-baselines).
- **Privileged access** (transformation plan, phase B). Owners and admins choose which dangerous operations are **protected** (backup and point-in-time restores, failover, major upgrades, database password and key changes, member role changes and removal, queue purges and more): each then needs another owner or admin to approve that exact operation on that exact path, used once within an hour (`X-Bauta-Approval`); Studio offers to ask when an operation is refused and adds the approval by itself. Removing protection is itself a two-person decision. Members can ask for a **role for a while** (up to 8 hours, approved by someone else, ending by itself). **Break-glass**: an owner or the service key opens an emergency window of up to 60 minutes, every owner is emailed, a `security.break_glass` log entry can page, and every use is audited. Studio → Privileged access. See [access.md](docs/access.md#privileged-access).
- **Command centre** (transformation plan, phase A). The Overview starts with requests, server and client error rates and p95 latency over 24 hours against the 24 hours before, requests per 15 minutes, every part of the installation with its measured status, and resources heading for a limit. **Topology** (`GET /admin/v1/topology`) is a live map of the installation: the gateway and each service with their traffic, the pooler, the primary database and read replicas, Redis, the object store, backups, PITR and the off-site copy, Sentinel, OPALAVA and the servers, each with a status computed from what Bauta measured; a part with no measurement says "Not measured", and a service with no traffic is "Idle". **Capacity** (`GET /admin/v1/capacity`) forecasts free disk, database connections, database size, stored files, users and realtime connections from the stored metric history (a least-squares line, at least 24 hours of history), with the days left before a limit. Both need `metrics:read`. See [observability.md](docs/observability.md#topology).
- **A QR code for setting up two-factor authentication.** Studio's two-factor setup shows a QR code to scan with an authenticator app; the key is still there under "Can't scan it?", with a note that it uses only the letters A–Z and the digits 2–7. `POST /auth/v1/factors` returns `totp.qr_code` (an SVG `data:` URL, as Supabase returns it) and `POST /admin/v1/me/mfa` returns `qr_code`. The encoder is part of Bauta (`src/auth/qr.ts`), with no new dependency. Studio's sign-in cards no longer scroll inside themselves, so the code box and button are always in view.
- **Projects in Studio, and deleting a project for real** (items 488, 503, 460, 526): `bauta deploy add-project` writes the deployment's project list (`registry/projects.json`: names, domains, versions, no secrets) and mounts it read-only into each project; Studio shows a project picker in the sidebar and a **Projects** page (status and version from each project's public health), and switching opens the other project's Studio, where you sign in there (`GET /admin/v1/projects`, `project:read`). `--unlisted` keeps a project out of the list. **`bauta deploy remove-project <name> --yes`** refuses without the name typed, the last project without `--last`, and `main` always; it takes a final backup to `removed/` (database, roles, files, functions, backups, env files) unless `--no-backup`, then removes the project's containers, volumes, folder and Caddy site and reloads Caddy. Settings → General → Delete project gives the exact command; Projects → New project builds the `add-project` command. Studio never runs Docker.
- **Connect snippets are run by a test** (`test/integration/connect-snippets.test.ts`): the JavaScript install on a fresh clone (then ESM and CommonJS imports querying the server), Node.js `pg`, PHP PDO, .NET Npgsql, psycopg, SQLAlchemy, Flask with the Python client, Prisma, Drizzle and Refine against a running server, and the MCP configurations against `/mcp`.
- **Studio depth (gap batch 11).** Every "New …" form has a deep link (`#/tables/~new`, `#/database/~indexes?new=true` and the same for functions, enum types, triggers, roles and RLS policies, `#/auth?new=true`, `#/auth/~oauth-apps?new=true`, buckets, Edge Functions, database and event webhooks) and a command palette entry. **Authentication → Hooks** picks a hook and points it at a Postgres function or an HTTPS endpoint with its signing secret (`#/auth/~hooks?hook=send_sms`), saved as a runtime setting; new SQL templates for the send-email and send-SMS hooks write to outbox tables, and `#/sql?template=<id>` opens a template. `DB_POOL_MAX` now applies without a restart, and the new **`AUTH_DB_POOL_MAX`** gives Auth its own connections. The backup schedule and retention (and the PITR base schedule and window) are runtime settings (Backups → Change schedule); with PITR off, the Backups page checks the database and lists the exact steps to turn it on, which stays an environment setting. **API → JWT secret** re-seals stored secrets after a secret change, like `rotate-jwt-secret` (owners, typed confirmation, audited as `jwt_secret.reseal`). Each event webhook has its own page with its deliveries (`#/api/~webhooks/<id>`, `GET /admin/v1/project-webhooks/:id`). Members' theme is kept on their account. The licence and policy documents are served by the installation itself (`GET /admin/v1/documents`), so offline installs can open them. Two deprecated sign-ins, off unless configured: **Twitter (OAuth 1.0a)** as `twitter_legacy`, with HMAC-SHA1 request signing in Node's crypto, and **legacy Slack** as `slack_legacy`; Studio marks both "Deprecated" with the provider to prefer. See [Studio](docs/studio.md), [hooks](docs/oauth-server-sso-web3.md#setting-up-hooks-in-studio), [deprecated providers](docs/login-providers.md#deprecated-providers), [backups](docs/backups.md) and [rotating the JWT secret](docs/security.md#rotating-the-jwt-secret).
- **Logs and reports**: a **Go to logs** button on the API & services, Auth, Database, Functions, Realtime and Webhooks dashboards (the Logs tab for that service and range); a **Storage report** on the storage dashboard (bytes and objects per bucket, upload and download volume, error rate, operations, image transformation cache hits; `GET /admin/v1/observability/storage`); two log query templates, **5xx responses** and **REST requests** (only `/rest/v1` traffic); 28 days in the range pickers; links to logs and other Studio pages in advisor findings and issues are now clickable. See [observability.md](docs/observability.md#dashboards).
- **Database and alert advisor rules**: _Database process is down_, _Database not usable_ and _Infrastructure alerts firing_ are advisor rules under Advisors → Health and Rules, raising issues and switchable like the others (the Health tab keeps its checks). While the database does not answer, Issues shows the outage from the advisor's memory; it is kept as a resolved finding when the database is back. See [the database advisor](docs/database.md#the-database-advisor).
- **Edge Functions: which server ran each invocation** (migration 0069): `function_logs.node`, a server filter on a function's metrics and invocations when more than one server ran it, `node` in `GET /admin/v1/functions/<name>/stats` and `/logs`. See [functions.md](docs/functions.md).
- **25 more Sentinel signatures (51 in all)**, written for the attack classes of the OWASP Core Rule Set that Bauta didn't catch: more SQL injection forms (UNION probes of `pg_catalog` and `information_schema`, stacked `DROP`/`COPY … PROGRAM`, boolean and error-based blind, catalog probing), any HTML event handler and obfuscated `javascript:` URLs, local and remote file inclusion, PHP, Java, .NET and Node deserialization, XXE and XInclude, request smuggling and Unicode header injection, LDAP and XPath injection, server-side includes, Shellshock, session fixation, null bytes and overlong UTF-8. A clear SQL injection now blocks on its own; ambiguous forms are still only logged. The false-positive corpus grew to 55 realistic benign requests (PostgREST queries, auth, Markdown and code in JSON). See [Sentinel detection layers](docs/security.md#sentinel-detection-layers).
- **`SENTINEL_REQUIRE_SHARED_STORE`** (off by default): a server refuses to start when other servers are running and `SENTINEL_STORE=memory` keeps counters per server.

### Changed

- Connect's JavaScript install works on a fresh clone: it installs TypeScript into the clone before `npm pack` (the pack builds the client). The client builds with TypeScript 5.9, 6 and 7.
- Connect's MCP setup for Factory, Antigravity, Devin Desktop, Kimi Code, Grok and Warp uses each client's own documented file and format (direct HTTP with the token header, or Kimi Code's `bearerTokenEnvVar`) instead of the `mcp-remote` bridge and placeholder file names.
- Connect's Prisma snippet is for Prisma 7 (`prisma.config.ts` and the `pg` adapter); the Drizzle snippet's `drizzle-kit pull` names the dialect and URL; the .NET snippet says which Npgsql version older .NET versions need.
- The SQL editor's template gallery marks the templates this database server can't run (dbdev without the `http` and `pg_tle` extensions; the query statistics templates without `pg_stat_statements` in `shared_preload_libraries`) and doesn't open them. `GET /admin/v1/database/extensions` also returns `shared_preload_libraries`.
- New publications are planned by the server (`POST /admin/v1/database/publications/sql`): bare table names are in `public`, unknown tables and unknown operations are refused. Studio uses it.
- Sentinel: with more than one server running, counters that aren't shared (`SENTINEL_STORE=memory`) are a critical posture finding and fail the `sentinel` deployment gate (they were a high finding and passed the gate).
- Sentinel's `sqli-time` rule no longer blocks a bare `sleep(…)` in JSON bodies (code in notes and snippets was blocked); `sleep()` and `benchmark()` count only after `AND`, `OR`, `SELECT`, `UNION` or `||`. `pg_sleep` still blocks.
- The security and deployment docs say plainly that Sentinel is an application-level guard and recommend a network-level DDoS provider in front of the server.

- **User and session risk, adaptive MFA and automated containment** (SEC-08, SEC-09, SEC-11, SEC-12; `AUTH_RISK_MODE`, off by default, `monitor` records only): a 0–100 risk score per user from explainable, decaying factors (failed sign-ins, new devices and IP networks, network, browser or device changes within a session, refresh-token reuse, MFA removed, a password reset then a new device, Sentinel events), a risk per session re-judged on every refresh, MFA step-up and `aal2` for sensitive actions above configurable thresholds with a policy for users without a factor, and opt-in containment (revoke sessions, lock, force a password reset), rate-capped and never for protected accounts. Studio → Authentication → User risk, `/admin/v1/auth/risk`, `AUTH_RISK_*` settings. No geolocation: networks are IP prefixes. See [security.md](docs/security.md#user-and-session-risk-adaptive-mfa-and-containment).
- **Audit retention and audit controls** (BEFORE-STRIPE P5): each audit stream (admin audit log, auth audit trail, Sentinel events, OPALAVA decisions) has its own retention, set in Studio (Security → Retention) or `PUT /admin/v1/retention/policies/:stream`, up to 100 years, with `AUDIT_LOG_RETENTION_DAYS` and `OPALAVA_DECISION_RETENTION_DAYS` as defaults (both keep forever). A legal hold pauses every deletion from the audit streams. The admin audit log is pruned only through signed, hash-linked archives (written, read back and verified, copied off-site with the backups), and `bauta audit verify` checks the chain across them (`--archives` checks the files too). Audit log search adds address (CIDR) and outcome filters and saved searches. Exports (CSV and NDJSON) end with a signed proof of their range, checked offline by `bauta audit verify --export <file>`; each export is audited with its range. New alert rule kind `audit_actions` (any `member.role.*`, more than N `user.delete` in M minutes) through the alert channels. Migration 0063.
- **Compliance evidence packs.** One signed `.tar.gz` of facts collected from the running installation for a period, for auditors: the security gates (every pass, fail, warn and unknown) and the posture audit; the audit log's chain verification and head; members and roles, access tokens, API keys and their rotation (metadata only), two-factor, session and single sign-on settings; row level security for every exposed table, encryption, backups, the last passed restore test and point-in-time recovery; Sentinel's configuration, rule set and feed versions and events by kind; migrations, versions and configuration changes from the audit log; and a CycloneDX SBOM of Bauta's dependencies. Each file is mapped to SOC 2, ISO/IEC 27001:2022 and GDPR Article 32 controls as evidence relevant to them, never as a statement of compliance. A manifest lists every file's SHA-256 and is signed with an Ed25519 key sealed in the vault; `bauta evidence verify` (or openssl and sha256sum) checks a pack offline. Packs hold no secrets, personal data or rows: every file is scanned before signing. Owners and admins, audited: Studio → Settings → Compliance, `bauta evidence export`, `POST /admin/v1/compliance/evidence`. See [compliance.md](docs/compliance.md).
- **Signed updates and update authorisation** (BEFORE-STRIPE L6, L10): `bauta upgrade` verifies the release's signed `release.json` against release keys pinned in the binary, pulls the image by its signed digest (`image@sha256:…`) and checks what was fetched, runs it pinned (`BAUTA_IMAGE_DIGEST`), and refuses unsigned or altered releases and downgrades (`--allow-downgrade`; `--allow-unsigned` for development deployments only). On production deployments the licence must authorise updates: read from the deployment and verified locally, with a cached copy when it can't be read, never failing open, and sending nothing. New `scripts/sign-release.mjs` (`npm run sign-release`) and a signing step in the release workflow; Studio → Settings → Licence → **Check for updates** shows the latest signed release, whether your licence authorises it and the key fingerprint (`GET /admin/v1/licence/updates`, `UPDATE_CHECK_URL`). See [security.md](docs/security.md#signed-updates).

- **OPALAVA connector** (protocol `bauta-opalava/1`, off until an owner connects): Bauta sends metadata-only security events (pseudonymous users, no bodies, tokens, emails or file names) and fetches decisions signed by OPALAVA, which it checks, stores and applies only for classes an owner made automatic, or from the new **Security decisions** inbox, never before the owner has confirmed OPALAVA's key fingerprints. Blocks, rate limits, session revocation, MFA step-up, suspended exports and file quarantine, each capped, refusing protected addresses and accounts, and expiring on their own; disconnecting lifts them all. Studio → Settings → OPALAVA, `bauta opalava`, `/admin/v1/opalava`, `OPALAVA_*` settings. See [security.md](docs/security.md#opalava-connector).
- **OPALAVA protocol clarifications** (`bauta-opalava/1`, wire format unchanged, shared files re-pinned in both repositories): a decision signed by a pinned but unconfirmed key is held, then checked again once the key is confirmed; a malformed common field (an uppercase or missing `decisionId`, a `sequence` that is not a positive integer, a timestamp that is not a real millisecond UTC instant, a `reason` or `caseRef` out of length) is now rejected as `protocol_mismatch`, and such a decision no longer stops the fetch; a valid decision whose `notBefore` is still ahead waits until then before it is applied or offered; restrictions keep expiring after OPALAVA revokes the connection; event `count` is never 0, addresses carry no IPv6 zone, and `detail` never carries a key naming an email, password, token, cookie, header, body, query or name, nor a value shaped like an email address or a JWT.

### Changed

- **Exporting the audit log needs the new `audit:export` permission** (owners, admins and the security role). Developers can still read and search the log. NDJSON exports end with a proof line (`proof=false` leaves it out); `at` now has microseconds, and CSV `detail` is the stored `jsonb` text.
- **Stopalava is now called Bauta.** The name changed everywhere: the website, Studio, docs, messages, the `bauta` command, packages and client libraries (`@bauta/client`, Python `bauta`, Dart, Swift, Kotlin), the Docker image, settings (`BAUTA_*`), API headers (`x-bauta-*`), the database schema (`bauta`) and the licence format.
  - **Existing installations need no changes.** On the first start, the database's `stopalava` schema, and the functions, triggers and constraints that name it, are renamed to `bauta` in one transaction; migrations already applied are recognised, not run again.
  - **Settings named `STOPALAVA_*` keep working.** The server logs which ones to rename to `BAUTA_*`.
  - **Keys and links already issued stay valid** until they expire: API keys, access tokens and signed storage URLs. Encrypted data (two-factor secrets, signing keys, vault secrets) is unaffected.
  - The GitHub repository keeps its address (`ICOFCUCAM/Bauta`) until it is renamed.

### Added

- **Tamper-evident audit log.** Every audit log entry is hash-chained to the one before it (SHA-256, computed by a database trigger, with concurrent writers serialized), and existing entries are chained by migration 0056. `GET /sentinel/v1/audit-log/verify`, `bauta audit verify` and Studio's Audit log page recompute the chain and name the first entry that was changed or removed. The newest hash is an anchor to keep elsewhere: it is shown in Studio, at `/sentinel/v1/audit-log/chain`, and every entry sent by an audit log drain or export carries its hash; `--anchor id:hash` checks one. See [tamper-evident audit log](docs/security.md#tamper-evident-audit-log).
- **Devices and sign-in risk.** Each sign-in records its device (by the app's `X-Device-Id` header, or its user agent when there is none; only an HMAC is stored) with first and last seen, IP address and user agent. Users list and sign out devices with `GET`/`DELETE /auth/v1/devices`, admins under Authentication → a user → Devices; signing a device out ends its sessions. A sign-in from a new device, a new IP network or after recent failed attempts is a Sentinel `risky_sign_in` event, and `AUTH_SIGNIN_RISK_ACTION` can also email the user (an editable "new sign-in" template) or require MFA (`aal2`) before the session works. Tokens carry `device_id`, and `new_device` on a device's first sign-in. Supabase clients that send no device id work as before. See [devices and sign-in risk](docs/security.md#devices-and-sign-in-risk).
- **Storage quarantine and download records.**
  - **Quarantine** (`SENTINEL_UPLOAD_QUARANTINE=true`, off by default): files Sentinel refuses for malware or for content that contradicts their type are kept where no API user can read them, instead of being deleted. Storage → **Quarantine** shows their metadata and releases a file into its bucket or deletes it; the new `storage:quarantine` permission guards it, and every step is in the audit log. See [quarantine](docs/storage.md#quarantine).
  - **Download records**: buckets can record every download (user, file, bytes, how, IP, time), kept `STORAGE_DOWNLOAD_RETENTION_DAYS`, in Storage → **Downloads**. Sentinel logs `mass_download` when one user downloads `SENTINEL_MASS_DOWNLOAD_THRESHOLD` files within `SENTINEL_MASS_DOWNLOAD_WINDOW` seconds. See [download records](docs/storage.md#download-records).
- **Edge Function CPU limits and explicit outbound policy.** Each invocation is measured for CPU time and stopped at its limit (`cpu_ms`, default `FUNCTIONS_CPU_MS` 2000 ms) with `546 function_cpu_limit` and a Sentinel `function_cpu_limit` event, long before its timeout. An optional per-function budget per minute (`cpu_ms_per_minute`, `FUNCTIONS_CPU_MS_PER_MINUTE`) answers `429` with `Retry-After` once spent. Every invocation is logged with its CPU time, and the function's page in Studio shows CPU totals, a chart, runs stopped at the limit and this minute's usage. Each function's outbound policy is now explicit (`egress`: `default`, `none` or `allow_list`), editable in Studio, shown in the list and recorded with each version. See [CPU limits](docs/functions.md#cpu-limits) and [outbound policy](docs/functions.md#outbound-policy).
- **A guided migration from Supabase.** `bauta migrate inspect | plan | auth | database | storage | validate | cutover` reads a Supabase project over its Postgres connection (read-only sessions only) and moves it step by step: the app's schemas with their data, functions, triggers, RLS policies and grants in one transaction; users with the existing import; buckets, storage policies and files through Supabase's S3 endpoint, resumable. A policy or grant that can't be reproduced stops the copy and is reported, unless `--allow-gaps` is passed; `validate` compares rows, policies, functions, grants and files and exits non-zero on a difference; `cutover` lists the final delta and the URLs and keys to switch. See [a guided migration](docs/supabase-comparison.md#a-guided-migration-bauta-migrate).
- **Deployment security gates.** `bauta gates` and `GET /admin/v1/gates` answer "is this installation ready for production?" as a stable JSON document for deployment tools: ten gates (non-superuser database role, database network exposure, advisor security errors, secrets in recent logs and configuration dumps, HTTPS certificate, default or weak credentials, backups with a passing restore test, Sentinel, the API login role, the append-only audit log), each pass, fail, warn or unknown, with its evidence and fix. The exit code is 1 when a gate fails. See [deployment security gates](docs/security.md#deployment-security-gates).
- **User data export and erasure.** Authentication → user → **Export data** downloads what Bauta holds about one user: their account (without secrets), login providers, factors, sessions, audit trail entries, files and the rows in your tables that reference them, as JSON or as an archive with the files. **Erase user** shows a dry run of every change, asks for the user's email, then deletes or anonymises their rows as mapped under Authentication → **Data requests** (columns with a foreign key to `auth.users` are found without a mapping), deletes their files, ends their sessions and deletes the user, in one transaction. The erasure record holds an erasure id and counts, not the user's details. Optional self-service export for signed-in users (`AUTH_SELF_EXPORT`, off by default). Backups and logs keep old data until they expire; see [what it covers](docs/security.md#user-data-export-and-erasure).
- **Tenant isolation hardening.**
  - **A second login role for API requests.** Signed-in and anonymous requests log in as `bauta_api` (`DATABASE_API_URL`), which owns nothing and can only become `anon` or `authenticated`. SQL injected into one of your functions (`set_config('role', …)`) used to reach the project owner, and every table; now it reaches a role that can read nothing. New deployments create the role; existing ones can add it with two SQL statements. Bauta refuses to start if the role can do more. See [tenant isolation](docs/security.md#tenant-isolation).
  - **Advisor checks** for API roles that can become a superuser or a role with `BYPASSRLS`, for tables owned by an API role, and for API-callable functions that build SQL from strings.
  - **Force RLS** button in Database → Policies.
  - **A cross-tenant attack suite** that tries every API path to reach another user's rows and files.
- **A second app server.** `bauta deploy add-app-server --app-ip …` prepares a folder for another server that runs Bauta against the same database over the private network, and makes Caddy balance requests over both servers, with health checks on `/health/live` and retries on the other server. It refuses while files are on the local disk. Jobs that must run once (retention, housekeeping, branch expiry, the recorded posture audit) now run on one server, elected through a PostgreSQL advisory lock. See [a second app server](docs/deployment.md#a-second-app-server).
- **Database failover.** `bauta deploy add-standby` adds a streaming standby, on the same server or a second one over a private network. Bauta always uses the primary on the newest timeline, so every server follows a failover and none goes back to an old primary. Database → Failover offers a planned switchover that loses nothing and a promotion for when the primary is down. Automatic failover is opt-in (`DATABASE_FAILOVER_AUTO`) and only promotes a standby that has lost the primary too. New deployments grant Bauta's role what failover needs. See [failover](docs/database.md#failover).
- **Several projects on one server.** `bauta deploy add-project <name> --domain …` adds a project with its own PostgreSQL, Bauta, secrets, backups and memory limits behind one shared Caddy; `bauta deploy projects` lists them. A `deploy init` server takes more projects the same way. Each project folder works with `bauta upgrade`, `link` and `doctor` as before. See [several projects on one server](docs/deployment.md#several-projects-on-one-server).
- **Move users from Supabase.** Authentication → **Import** in Studio, `bauta auth import-supabase` and `POST /admin/v1/auth/imports` read a Supabase project's `auth` schema and copy its users with their ids, passwords, login provider links, verified TOTP and phone MFA, and (optionally) signed-in sessions. Supabase's bcrypt password hashes are checked as they are and replaced with scrypt at each user's first sign-in, so nobody has to reset a password. A dry run reports what would happen and every conflict; runs can be repeated. See [moving users](docs/supabase-comparison.md#moving-users).
- **Fixes from a third recheck of the 604 Supabase dashboard items** ([gaps](docs/audit/2026-12-supabase-dashboard-gaps.md)):
  - **Realtime presence policies work.** Private channels are authorized per extension: a policy on `'presence'` rows decides who sees and tracks presence, one on `'broadcast'` rows who receives and sends broadcasts. Studio's presence templates granted nothing before. **Check your policies:** one that limits itself to `extension = 'broadcast'` no longer grants presence, as in Supabase; add a presence policy, or drop the condition, where clients track presence.
  - **Custom domain** in Settings → General: steps, a DNS and HTTPS check that the domain reaches this installation, and a button that makes it the address apps are given (`CONNECT_API_URL`, now also a setting).
  - **Observability → Diagnostics** lists every `bauta doctor` check with its fix; the Health tab's diagnostics link opened nothing before.
  - **Advisor rule "Point-in-time recovery is off".** Rules whose findings take their level from what was found (unindexed foreign keys, sequential scans, dead rows, slow routes, the connection budget, SSL not enforced) default to **By finding**, and a fixed level now applies to every finding.
  - **Storage settings apply without a restart:** the resumable upload size limit, access log retention, and turning the access log on.
  - **Branch switcher:** Size and Roles follow the branch, Database tabs that stay on main say so, and acting as a user keeps the branch.
  - **Fixes:** role edits send only the attributes that changed (non-superusers could not edit roles); a new publication refuses unknown table names instead of publishing every table; role-wide database settings show where they apply and reset there; the built-in pooler's connection strings ask for TLS only when it has a certificate; the Expo install command installs the client from the repository.
- **A branch switcher in Studio's sidebar.** Pick a branch and the SQL editor, Table editor, Database pages and migrations work on that branch's database, with a strip above every page naming it; Auth, Storage, Functions, settings and the audit log stay on main. Branch pages gain _Work on this branch_. Over the API, administrators send `x-bauta-branch`; anyone else naming a branch is refused ([database.md](docs/database.md#branches)).
- **Fixes from a recheck of the 604 Supabase dashboard items** ([gaps](docs/audit/2026-12-supabase-dashboard-gaps.md)):
  - **The SQL editor runs `CREATE INDEX CONCURRENTLY`, `DROP INDEX CONCURRENTLY`, `REINDEX CONCURRENTLY` and `VACUUM`,** which PostgreSQL refuses inside a transaction: such SQL runs one statement at a time. Studio's index forms, whose default is CONCURRENTLY, failed before.
  - **The SQL quickstarts work from apps:** each grants the API roles access to its tables (before, client calls got 403), and in the chat quickstart a channel's creator can now join and add members.
  - **The custom access token hook can be an HTTPS endpoint,** signed like the other HTTP hooks, and is on the Authentication → Hooks card.
  - **Banned IPs:** the pooler card lists addresses blocked after failed logins, with Unban. The pooler logs client connections, refusals, database errors and reconnects; `pooler` is a Logs explorer and log drain service, with a `pooler_logs` view.
  - **Send your own events into the logs** (`POST /admin/v1/logs/events`) and query them with SQL (`custom_logs`). Auth audit logs are readable with SQL too (`auth_audit`).
  - **Health rules run every minute,** and when the Health tab opens, so an outage between hourly runs shows and clears. The health report and the Health tab say the database is down instead of failing.
  - The advisor flags a pooler that accepts clients without TLS, and a public bucket listed through an anonymous policy that doesn't mention `bucket_id`.
  - **Pause the project** (`MAINTENANCE_MODE`, Settings → General): apps get 503 while Studio and admin credentials keep working; the same card walks through decommissioning without Studio deleting anything.
  - **Connect** hands out a publishable key once one exists, installs the clients from the repository (as their READMEs say), gives Flutter a real secure session store, and no longer contradicts itself on prepared statements behind the built-in pooler.
  - **Owners with two-factor authentication can reveal the legacy service_role key** (audited); admins and access tokens can't.
  - **Documents and support** on the Licence page, with a `SUPPORT_URL` setting for your own support contact.
  - **New tables get grants** for the Data API roles (API access: signed-in users, also anonymous reads, or none), so the app can reach them as soon as they exist.
  - **The database password** can be typed or generated; **removing an enum value** converts array columns and defaults too; `#/integrations/pipelines/new` opens the New pipeline dialog.
  - **Connections by role and application** and **pooler metrics** are sampled every minute and shown on Observability → Database; the health report lists up to 100 unindexed foreign keys and 50 unused indexes; three advisor rules now show the level they report at.
  - **Secure email change** (`AUTH_SECURE_EMAIL_CHANGE`, on by default as in Supabase): a confirmed address is changed only after both the current and the new address confirm.
  - **The email provider can be switched off** (`AUTH_EMAIL_ENABLED`), and **test phone numbers** have fixed codes and get no SMS (`AUTH_SMS_TEST_OTP`, with an optional end date).
  - **`DB_POOL_MAX` is a setting** in Project settings → Database, and the advisor warns when every server's pools together can exceed `max_connections` (`db_connection_budget`). Fix texts now name Attack protection, Realtime → Policies and the built-in pooler.
  - The Large objects SQL template lists the largest tables, indexes and materialized views (it read `pg_largeobject`, which needs a superuser). The API & services dashboard no longer offers services without request charts, which returned 400.

- **Sentinel checks uploaded files on every write path:** the Storage API, signed upload URLs, resumable (TUS) and S3 uploads, and imports ([docs](docs/security.md#sentinel-detection-layers)).
  - **Content checks** (`SENTINEL_UPLOAD_CHECKS`, `block` by default) refuse programs disguised as images, documents or pages, and pages disguised as images, with 422 `content_rejected`. SVGs containing script are flagged.
  - **Optional ClamAV scan** (`SENTINEL_CLAMAV`): files stream to `clamd` as they are written, and malware is refused with 422 `malware_detected` before it is committed. `SENTINEL_CLAMAV_ON_ERROR` decides what happens when the scan can't run.
  - Every refusal and flag appears in the security log. The posture audit reports a scanner that is down, checks switched off, and production without a virus scan.
- **Sentinel inspects request bodies whole**, up to `SENTINEL_INSPECT_BYTES` (256 KiB, previously a fixed 64 KiB), so padding no longer hides a payload. Longer bodies have their start and end inspected and are logged; `SENTINEL_LARGE_BODIES=reject` refuses them (the default for `high-risk`).
- **`TRUST_PROXY` takes proxy addresses and CIDR ranges, or a hop count,** besides `true` and `false`. The posture audit flags traffic from a proxy Bauta doesn't trust, and a `TRUST_PROXY=true` that clients on the internet can reach.
- **A C# and .NET client** in `clients/csharp` ([docs](clients/csharp/README.md)): one library for .NET 8+ (ASP.NET Core, Blazor, MAUI) and .NET Standard 2.1 (Unity 2021.2+). It uses only HttpClient, ClientWebSocket and System.Text.Json.
  - **Database:** filters, ordering, ranges, counts, single rows, upsert, CSV, schemas and RPC, with typed rows (`UserId` ↔ `user_id`).
  - **Auth:** password, codes, anonymous, ID tokens, OAuth with PKCE, MFA and admin, with automatic refresh, pluggable session storage and state-change listeners.
  - **Storage:** transforms, signed and streamed uploads and downloads. **Edge Functions:** streamed output as `IAsyncEnumerable`.
  - **Realtime:** row changes, Broadcast and Presence over one WebSocket that reconnects, rejoins and tracks again by itself.
  - **For Unity and UI apps,** callbacks run on the thread that registered them. **For ASP.NET Core,** `WithAccessToken` queries as the user who called the endpoint.
  - Project settings → Connect gains **.NET (C#)**, and its ASP.NET Core & Blazor and Unity snippets now use the client.
- **Postgres major upgrades.** Project settings → Database → Postgres version shows the server and client-tool versions and every upgrade with its log ([docs](docs/database.md#postgres-major-upgrades)).
  - **Copy to a newer server:** a check first (reachable, newer, empty, extensions, encoding, tools, roles, slots), then roles, this database and every branch database are copied with the old ones read-only, every table's rows and every sequence compared, and statistics rebuilt. The log streams into Studio; cancel at any time. A failed, cancelled or interrupted copy makes the old databases writable again.
  - **In place:** `bauta pg-upgrade --data-dir --new-data-dir` runs `initdb`, `pg_upgrade --check` and `pg_upgrade` (copy, `--link` or `--clone`). The image now includes the PostgreSQL 16 and 17 servers.
  - `bauta pg-upgrade --to <url>` does the copy from the command line, and the API is under `/admin/v1/database/upgrade` (`backups:restore`, audited).
- **Access tokens on your account.** Your account → Access tokens lists your tokens, shown masked with their last four characters, with a filter and links to the API and CLI docs.
  - **Two steps to make one:** Configure, then Review. Expiry is 7 days (recommended), 30 to 365 days, an exact date, or never (owners only, and flagged by the advisors).
  - **Scoped or full access.** A scoped token starts with no access; you set each permission group to None, Read or Write, or tick single permissions. Full access follows the member's role and is marked as legacy, with a notice you can dismiss.
  - **From each token's ⋮ menu:** rename it, limit it to IP addresses or CIDR ranges (checked on every request), see its requests per day and address plus its audited changes, regenerate it with the old value working for up to a week, or revoke it.
  - The advisors also warn about tokens in use that expire within 7 days.
- **A connection pooler built into Bauta.** Set `POOLER_PORT` (transaction mode, 6543 in Docker Compose) and `POOLER_SESSION_PORT` (session mode) and the Bauta server itself accepts Postgres connections and shares a small pool of database connections among many clients, with no extra image. It speaks the Postgres wire protocol: SCRAM-SHA-256 logins checked against the database's own passwords, TLS (`POOLER_TLS_CERT`, `POOLER_TLS_KEY`, `POOLER_REQUIRE_TLS`), query cancel, and named prepared statements in transaction mode (rewritten per server connection, so drivers need no `prepare: false`). Pools are per role and database; the network restrictions apply; repeated failed logins from one address are blocked. Settings → Database shows clients, server connections, waits and timeouts per pool with a reconnect button, Connection pooling changes pool size and timeouts without a restart, and Connect offers the pooler strings.
- **Rotating the JWT secret.** Set the new secret in `BAUTA_JWT_SECRET` and the old one in `BAUTA_JWT_SECRET_PREVIOUS`: old tokens, signed URLs and sealed values keep working while `node dist/index.js rotate-jwt-secret` re-seals every stored secret (19 stores, the vault and each branch database) with the new key, one transaction per database. `--dry-run` does it all and rolls back; a value that opens with neither secret stops the run; `--status` and `check` say what is left and when the grace period ends. A test fails if code seals a value the rotation does not know about.
- Pipelines to warehouses: a pipeline can now send a publication's tables to an **analytics bucket** (Apache Iceberg tables in Bauta's own catalog, with Parquet files written by Bauta and readable by DuckDB, Spark, Trino and PyIceberg) or to **BigQuery** (a changelog table, partitioned by day and clustered by key, plus a view of the current rows). Both keep every change as a row with its operation, LSN, position and commit time. Analytics buckets deliver each change once per table, merge small manifests, expire old snapshots and delete the files nothing needs. Column types map exactly where the warehouse has a match; Studio shows the mapping. Every pipeline now reports per-table inserts, updates, deletes, truncates and commit-to-delivery lag.

- GitHub connection (Integrations → GitHub): connect a repository with a token, and Bauta (optionally) adds the webhook. Every pull request from the repository gets a preview branch `pr-<number>` with its migrations applied, refreshed on each push and deleted when the pull request closes. Pushes to the production branch deploy the new migrations to the database. Both report back as the commit statuses `bauta/preview` and `bauta/deploy`. Signed webhooks, one delivery handled once, runs in order, and an activity list in Studio.

- Stripe Sync Engine (Integrations → Stripe Sync Engine): installs a schema with a table for each kind of Stripe object (customers, subscriptions and their items, invoices, charges, payment intents and methods, refunds, disputes, prices, products, coupons, checkout sessions and more), backfills it from the Stripe API in resumable pages, and keeps it current from Stripe's signed webhooks at `/stripe/v1/webhook`. Each event is applied once, older events never replace newer data, and the whole object is kept in `raw` with the common fields as generated columns. Keys are sealed on the server.

- Branches carry Edge Functions, function secrets and stored settings: they are copied when a branch is made or reset, changed on the branch only (Studio's branch page, `/admin/v1/branches/:name/functions|secrets|settings`, `bauta branch deploy` and `bauta branch secret`), compared with main (function source and settings side by side, secret values never shown), brought in by sync, and merged into main through main's own admin API after every check passes. Deleting a function or secret needs `allow_danger`; a branch with no schema changes merges without a migration name.

- **Services through Supabase Wrappers.** Integrations → Services sets up Stripe, Firebase, S3, S3 Vectors, ClickHouse, BigQuery, Airtable, Logflare, Auth0, Cognito, Redis, Iceberg, Paddle, Snowflake, Cal.com, Calendly, Clerk, Notion, Slack, Cloudflare D1, HubSpot and Orb from a form each. The `wrappers` extension and the service's wrapper are created on first use, keys are kept in the vault, wasm packages are pinned by checksum, and tables are made from each service's objects or imported.
- **Leaked secret keys.** A secret key sent from another site's browser page, or reported by a secret scanner (`POST /secret-scanning/v1/report`, signed with `SECRET_SCANNING_SECRET`, in GitHub's report shape), is marked leaked and raised once: a `security.secret_key_leaked` log entry, the audit log, the advisors and a **Leaked** badge on the API keys page. The `leaked_secret_keys` alert rule opens an incident. **Rotate** makes a replacement and revokes the old key now or later. `API_KEYS_REVOKE_LEAKED` revokes reported keys at once.
- **Keyboard shortcuts you choose.** Your account → Keyboard shortcuts turns each Studio shortcut off or binds it to other keys (the command menu, light/dark, running and saving queries, completion). Members keep them on their account (`/admin/v1/me/preferences`); press `?` to open the list.
- **Auth and user management docs in Studio.** API → API docs has an Authentication page (sign up; sign in by password, code, magic link, phone, OAuth with the providers turned on, anonymously or with a passkey; sessions; the signed-in user; two-factor) and a User management page (the admin API with a secret key), in JavaScript or curl, with your URL and key filled in.
- **Claude.ai, ChatGPT, fx and omp in Connect.** Steps to add Bauta as a custom connector in Claude.ai and ChatGPT, and configuration files for fx and omp. All four sign in through Studio with OAuth, without a token.
- **More in the logs.** Pipelines and read replicas write their events to the unified log (services `pipelines` and `replicas`): starts and stops, status changes, every batch, copies, errors and retries, replicas falling behind or becoming unreachable. Statement lines from the PostgreSQL log carry their SQL command, and replication messages are recognised. Requests record the client's country from your CDN's header (`LOG_COUNTRY_HEADER`), and storage downloads their cache status.
- **Nine more log query templates:** commits, commits by user, statements by command, error count by user, requests by geography, storage top cache misses, pipeline events, pipeline throughput and replication events. SQL over logs can read `pipeline_logs`, `replica_logs` and `storage_access`.

- **Team access settings.** Project settings → Team access turns two-factor authentication on or off for owners and admins and lists who hasn't set it up, sets the Studio session length (`ADMIN_SESSION_HOURS`) and idle timeout (`ADMIN_SESSION_IDLE_MINUTES`), and sets up member single sign-on without a restart. **Test identity provider…** checks the provider's discovery document first (`POST /admin/v1/settings/test-sso`).
- **Your profile and activity.** Members change their own name, and their email address with a link sent to the new address (the old one is told; every session ends when it changes). A theme preference. **Your activity** lists what you did, from the audit log (`GET /admin/v1/me/audit`).
- **OAuth apps.** Access → OAuth apps registers your own applications with redirect URIs, a client secret (shown once) and the permissions they may ask for. Members approve them on the consent screen; narrowing an app's permissions applies to its live tokens, a new secret replaces the old one, and deleting an app ends its connections. `/admin/v1/oauth-apps`.
- **`bauta login`.** The CLI shows a code and a Studio link; a member checks the code, chooses the permissions and expiry, and approves. The CLI receives an access token once, saves it, and links the project.
- **The audit log as a log drain.** A drain can ship the audit log instead of logs, limited to action prefixes, for a SIEM or an archive. It needs `audit:read`.
- **Saved assistant conversations.** Conversations are kept per person with their own link, listed under Past conversations, and can be deleted.

- **Table editor in any schema.** A schema picker opens your own schemas beyond the ones the API serves, and the platform schemas read-only. Studio reads and edits their rows through `/rest/v1` with `Accept-Profile` or `Content-Profile`, which for schemas outside the API takes the service role with `sql:read` (browse) or `sql:write` (change rows) and runs as the database owner. App users' requests are unchanged. `GET /admin/v1/schema` takes `?schema=` and lists the schemas.
- **More advisor rules.** Short passwords and passwords with no required characters; tables listed in GraphQL to signed-in users; a secret API key sent from a browser (the refusal is now recorded); PostgreSQL patch releases behind the newest known, and majors past end of life (PostgreSQL 14 and older).
- **Built-in health rules.** Persistent error rates for the Data API, Auth, Storage and Edge Functions, slow realtime authorization, sharp rises in Postgres Changes and realtime connections near the limit appear in the Health advisor without setting up an alert. Observability → Realtime charts Postgres Changes per minute and flags a sharp rise.
- **Issues by category, and a page per issue.** Issues are security, performance or health, with a filter for each, and every issue opens on a page with its history and earlier occurrences.
- **New tables from a column grid.** Name, type, array, default, primary key, required, unique and a reference for each column, with the SQL shown as you type.
- **Function invocation history.** Each function's page lists its invocations with filters for time, status (2xx–5xx, errors or a code), trigger (HTTP, schedule, preview) and a search over path, error, request id and console output, with Load more. `GET /admin/v1/functions/<name>/logs` takes `since`, `until`, `status`, `trigger`, `version`, `q` and `before_id`, and sets `x-next-before-id` when there are more.
- **Storage policies by bucket.** Storage → Policies groups the policies on `storage.objects` by the bucket they name, with templates for public downloads, signed-in uploads, a folder per user (`storage.foldername(name)`), files users uploaded, and images only.
- **Realtime policies and settings.** Realtime → Policies lists the policies on `realtime.messages` with templates for broadcasts, presence, a user's own topic and room members, optionally limited to topics matching a pattern. New settings: private channels only (`REALTIME_PRIVATE_ONLY`), broadcasts and presence updates per client per second (`REALTIME_MAX_EVENTS_PER_SECOND`, `REALTIME_MAX_PRESENCE_EVENTS_PER_SECOND`) and the largest broadcast payload (`REALTIME_MAX_PAYLOAD_BYTES`), all changeable without a restart.
- **Auth rate limits per endpoint.** Token refreshes, code and link verifications, sign-ups and sign-ins, anonymous sign-ins and Web3 sign-ins each have a limit per client IP, shared by every server, set under Authentication → Settings → Rate limits (`AUTH_RATE_LIMIT_*`). Over a limit, the answer is 429 `over_request_rate_limit`.
- **Auth audit trail.** Sign-ups, sign-ins, session refreshes, account and password changes, password-reset requests, second-factor and provider changes, sign-outs, and what admins do to accounts are written to `auth.audit_log_entries` (the table Supabase uses), in the same transaction as the change. Authentication → Audit logs filters and pages them, and each user's page shows their activity. `GET /auth/v1/admin/audit`; `AUTH_AUDIT_LOG` and `AUTH_AUDIT_LOG_RETENTION_DAYS` (90 days by default).
- **Data API settings.** Project settings → API sets the most rows a read returns (`API_MAX_ROWS`), extra schemas on the search path (`API_EXTRA_SEARCH_PATH`, for unqualified names in functions), and can turn the Data API off for everyone but the service role (`API_ENABLED`). All apply at once.
- **Project settings → General.** A project name shown in Studio's sidebar and browser tab (`PROJECT_NAME`), the installation id, and **Restart**: every server drains its requests and restarts in turn, or only the one answering. Offered with `SERVER_RESTART_ENABLED=true`, which the Compose file now sets together with `restart: unless-stopped`.
- **Settings as a file.** Export the settings in effect as `bauta-settings.json` (secret values never included), compare a file with a running project, and apply only the differences (`GET /admin/v1/settings/export`, `POST /admin/v1/settings/diff`).
- **Project settings → Database.** Require TLS as a setting (refused while Bauta's own connection is unencrypted), the certificate the database presents as a download for `sslmode=verify-full`, and **Reset database password** for the role Bauta connects as: tested on a new connection before it is kept (put back otherwise) and kept in `DATABASE_PASSWORD_FILE`, which replaces the password in `DATABASE_URL`.
- **Restore to a moment in one step.** Point-in-time recovery can restore into a new database, or in place after a safety backup and in one transaction, instead of only preparing a folder to switch over by hand (`POST /admin/v1/backups/pitr/restore`). Needs same-version PostgreSQL server binaries, as drills do.
- **Revoke the legacy JWT secret for user tokens.** Once a signing key signs every new access token, `AUTH_LEGACY_SECRET_USER_TOKENS=false` (Project settings → API) refuses user tokens signed with `BAUTA_JWT_SECRET`; sessions continue with a refresh.
- **Templates.** SQL templates for a password verification hook that locks an account after five wrong passwords and an MFA verification hook that spaces out code attempts, and for installing the database.dev package manager; a WebSocket function starter.

### Fixed

- **`bauta upgrade`:** when its own server rate-limits it ("429 Too many requests") while it waits for the safety backup or the rehearsal, it now waits and asks again instead of aborting the upgrade.
- **Backups:** a backup's manifest is written atomically. A status request that arrived while it was being written read half a file and answered 500, which made `bauta upgrade` abort its safety backup.
- **Edge Functions WebSockets:** a message a function sent as soon as the connection opened (a "hello") could be lost, because it arrived before the connection was bridged to the client. Such messages, and an early close, are now held until the bridge is ready.
- On PostgreSQL 14 the advisor's fix for a view that runs with its owner's rights was `ALTER VIEW … SET (security_invoker = true)`, which PostgreSQL 14 doesn't have (it came in 15): there it now suggests revoking the view from `anon` and `authenticated`, or forcing row level security on the tables underneath. The SQL editor's _Add view_ template is marked as needing PostgreSQL 15.
- Migrating from Supabase (`bauta migrate database`) failed on a PostgreSQL 16 or older server with "unrecognized configuration parameter transaction_timeout" when the tools were version 17: the restore now drops settings the target doesn't know, as backups already did.
- Event webhooks: a delivery run asked for while the background one was still running returned at once and sent nothing; it now waits for that run and then sends what is due.
- Studio's template cards (SQL, functions, integrations) wrap long descriptions again instead of running into the next card.
- The "Most frequently invoked", "Most time consuming", "Slowest execution time" and "Reset query statistics" SQL templates failed on a database without `pg_stat_statements` installed: they now create the extension first, as the report template does.
- The "Stream text with Claude" and "Structured output with Claude" function starters crashed at start: the SDK reads optional environment variables, and a variable the function wasn't given threw instead of reading as unset.
- The advisor's "Users have no second factor" rule ignored phone codes: with an SMS provider and phone MFA on, it is no longer reported.
- GraphQL: a to-one relationship is now nullable, even over a `NOT NULL` foreign key. Row level security can hide the related row, which used to fail the whole query.
- Two Sentinel signatures (`xss-handler` and `ssti`) were slow on input crafted from repeated `<` or `{` characters: 1 MiB took a second. They now look for the event or template keyword first, and match the same attacks in a few milliseconds.
- The email templates page names all thirteen emails, and shows the variables security notices use.
- The Integrations page no longer says pipelines copy to analytics buckets: they copy to PostgreSQL or an HTTPS endpoint.

### Added (earlier in this release)

- **Branches page.** Branches have their own place in Studio's navigation. Each branch's page shows its changes, what changed on main since, conflicts, the merge migration and how to connect, with new actions: **sync from main** brings main's changes into the branch and keeps its own (refused on conflicts), and **reset** makes it again from main. **Merge requests** put a branch up for review with a title and Markdown notes before it is merged.
- **Notebooks.** Markdown and SQL cells in one document, each SQL cell keeping its last result. Cells run read-only unless allowed to write; notebooks are private or shared with the team, save themselves, refuse to overwrite a newer save, and export as Markdown. See `/admin/v1/notebooks`.
- **Read replicas.** Register PostgreSQL standbys under Database → Read replicas: Bauta checks they are standbys of this database, measures their lag every 5 seconds, and sends REST reads to the healthy ones, saying which database answered in `x-bauta-served-by`. Reads go back to the primary when a replica lags past its limit, can't be reached or can't answer a query, and when a client sends `x-bauta-read-from: primary`. See `/admin/v1/replicas` and `READ_REPLICAS_ENABLED`.
- **Pipelines.** Keep a copy of a publication's tables in another PostgreSQL database or at an HTTP endpoint: Bauta copies what is there, then streams every insert, update, delete and truncate from the write-ahead log, at least once and in commit order. HTTP batches are signed and carry an idempotency key; Studio shows each pipeline's status, lag, tables and log, and pauses, resumes, resyncs and deletes them. See `/admin/v1/pipelines` and `PIPELINES_ENABLED`. The Compose file now starts PostgreSQL with `wal_level=logical`.
- **Wrappers.** Query tables in another PostgreSQL, MySQL, SQL Server, Oracle or SQLite database, or a CSV file, as foreign tables: connect, test, browse the remote tables and import them from Studio's new Integrations page, or through `/admin/v1/wrappers`. Passwords are never shown again, and foreign tables stay off the API until granted.

- **WebSockets in Edge Functions.** A function accepts a WebSocket with `Deno.upgradeWebSocket`, as in Supabase, and can refuse it with an ordinary response. Browsers pass their key in the URL.
- **Function metrics.** Each function's page charts invocations, errors, 95th-percentile duration and cold starts, with counts by status code (`GET /admin/v1/functions/<name>/stats`).
- **Realtime inspector.** Studio joins any channel as the anon role, a chosen user or the service role, and shows its broadcasts, presence and database changes live, with broadcasts and presence of your own.

- **Vector buckets.** Indexes of embeddings with metadata, searched by similarity with metadata filters, through the same API as Supabase's vector buckets (`/storage/v1/vector/*`). Queries use an HNSW index when pgvector is installed and exact SQL otherwise. Studio browses indexes and finds similar vectors.
- **Analytics buckets.** An Apache Iceberg REST catalog at `/storage/v1/iceberg`, over a private bucket: DuckDB, Spark, Trino and PyIceberg create tables, write Parquet files through the S3 API and commit atomically. Studio lists tables with their columns, rows and snapshots, and shows how to connect.
- **URL signing keys.** Signed download, image and upload URLs are signed with keys that can be rotated, and revoked to cancel every link a key signed (Storage → S3 & delivery).

- **Publishable and secret API keys** (`bauta_publishable_…`, `bauta_secret_…`): named, revocable one at a time, with when each was last used. A secret key is shown once and refused from other sites' browser pages. The legacy anon and service_role JWTs can be turned off (`API_LEGACY_KEYS_ENABLED`). Edge Functions get `BAUTA_PUBLISHABLE_KEY` and `BAUTA_SECRET_KEY`.
- **Event webhooks for the project**: every audited action is an event, by name, group (`member.*`) or all. Deliveries are signed the Standard Webhooks way, retried with backoff and logged, and can be tested and sent again.
- **Audit log search and export**: filters for action group, actor, target, text and time, paging, and CSV or JSON export (each export is itself audited).
- **Studio API pages**: API keys, docs generated from your tables and functions with JavaScript and curl examples, and a GraphQL explorer with a schema browser.
- **Team member sign-in**: password reset by email, 10 one-time recovery codes in place of the authenticator app, and single sign-on through the company's OpenID Connect provider limited to its email domains (`ADMIN_SSO_*`).
- **Sign-in for AI apps on the MCP server**: Claude.ai, ChatGPT and other MCP clients discover the server, register themselves and get a member's approval in Studio (full or read-only access). Tokens refresh and rotate. Members see and disconnect their apps. See [docs/api-access.md](docs/api-access.md).
- **Bauta as an OAuth 2.1 / OpenID Connect provider**: other apps, including MCP clients, sign their users in with your project's accounts.
  - Authorization code flow with PKCE, a consent screen on your site, ID tokens signed with the project's asymmetric key, and userinfo and discovery endpoints.
  - Optional dynamic client registration.
  - Users can see and revoke their grants.
  - OAuth apps can be managed in Studio or at `/auth/v1/admin/oauth/clients`.
- **SAML 2.0 single sign-on**: identity providers registered by metadata (pasted or fetched) and email domain.
  - Sign-in starts with `POST /auth/v1/sso`. Responses must be signed and answer a request Bauta made, and each one is accepted once.
  - Addresses are trusted only within the provider's domains.
  - Providers can be managed in Studio → Authentication → SSO.
- **Web3 sign-in** with an Ethereum (Sign-In with Ethereum, EIP-4361) or Solana wallet: `grant_type=web3`. Messages must name your site and are accepted once.
- **11 more login providers**: Bitbucket, Facebook, Figma, Kakao, Keycloak, Notion, Spotify, Twitch, X (Twitter), WorkOS and Zoom.
- **SMS as a second factor** (`AUTH_MFA_PHONE_ENABLED`).
- **Reauthentication** (`POST /auth/v1/reauthenticate`), and **secure password change**, which asks for a code once a sign-in is 24 hours old.
- **Security emails** when a password, email, phone, linked identity or second factor changes. Each has an editable template.
- **Hooks**: send SMS, password verification attempt (can refuse and sign the user out) and MFA verification attempt.
- New dependencies, pinned to exact versions:
  - `@node-saml/node-saml` and `@xmldom/xmldom` for SAML;
  - `@noble/curves` and `@noble/hashes` for wallet signatures;
  - `xml-crypto`, for tests only.

- **SQL over logs**: Observability → Log queries runs read-only SQL over log views (`bauta_logs`) as a role that can read nothing else, with 18 templates, saved queries and charts (`POST /admin/v1/logs/sql`).
- **PostgreSQL's server log** in the unified log (service `postgres`): errors, slow statements, connections, checkpoints and autovacuum, read from a shared directory or through SQL (`POSTGRES_LOG_SOURCE`, `POSTGRES_LOG_DIR`).
- **Reports**: saved pages of charts from traffic, metrics and log queries, viewed over any period (`/admin/v1/reports`).
- **Logs explorer**: a volume and errors chart, top values of a field, a minimum duration, slowest-first sorting, and more time ranges (10m, 30m, 3h, 14d, 28d, or any from/to).
- **Realtime authorization metrics** (checks, refusals, p95 time) and connections as a % of the limit, with charts and alert kinds; alert kinds `database_unavailable` and `cron_failures`; a database check in Health.
- **Scheduled function runs** are recorded: Edge Functions → schedule → Runs (`GET /admin/v1/function-schedules/{id}/runs`).
- **Database depth**: a Policies tab for every RLS policy in every schema, with templates, editing and a test-as-a-role runner; event triggers; column privileges; database and per-role settings (timeouts, memory, logging...); query performance from `pg_stat_statements` with sorting, reset, cache hit rates and index use; replication slots, replicas and large objects; role editing, renaming, dropping and new passwords (sent as SCRAM verifiers); enum values renamed and removed; triggers with `UPDATE OF` and `WHEN`; publication operations.
- **SQL cron jobs**: SQL on a schedule with timeouts, run-now and a run history (`/admin/v1/database/cron`), one server per occurrence.
- **Network restrictions**: `NETWORK_ALLOWLIST` (also in Project settings) limits which IPs or CIDR ranges reach the project; a list that would lock out the person saving it is refused. A new advisor check flags production projects without one.

- **Advisors**: Security, Performance and Health advisors with error / warning / info levels and filters, and 23 new checks: policies on tables with RLS off, policies trusting `user_metadata`, always-true write policies, per-row `auth.uid()` calls in policies, overlapping permissive policies, views over `auth.users`, security definer views, materialized views and foreign tables in the API, callable `SECURITY DEFINER` functions, mutable function `search_path`, extensions in `public`, exposed sensitive columns, GraphQL exposure, listable public buckets, `reg*` columns, policies anonymous users pass, a single administrator, unencrypted database connections, and auth settings (leaked passwords, long link expiry, no MFA option). Row level security off on an exposed table is now an error.
- **Advisor rules**: turn any check off or change its level (`/admin/v1/advisors/rules`).
- **Issues inbox**: advisor findings, firing alerts, Sentinel audit findings and security incidents in one list (`GET /admin/v1/issues`).

- **Settings from Studio**: Authentication → Settings (sign-ups, URL configuration, emails with a test email, SMS, sessions, attack protection, MFA, passkeys, auth hooks, third-party auth and each sign-in provider) and Settings → Project settings (API, Storage, Realtime, logs, AI assistant). Values are stored on top of the environment, checked together before they are saved, applied on every server without a restart (a few are marked "restart"), audited, and secrets are encrypted and never returned. `GET`/`PATCH /admin/v1/settings`, `POST /admin/v1/settings/test-email`; `SETTINGS_EDITABLE=false` keeps the environment the only source.
- Sign-ups can be turned off (`AUTH_SIGNUP_ENABLED`); administrators can still create users.
- Password rules: minimum length, required character classes and a leaked-password check against Have I Been Pwned (k-anonymity).
- One-time code length (6–10 digits), session time-box, inactivity timeout and single session per user, switching TOTP enrolment off and the factor limit per user.

- **Supabase dashboard gap analysis** (`docs/audit/2026-12-supabase-dashboard-gaps.md`). All 604 clickable items of Supabase's dashboard were checked against Bauta:
  - 179 are done, 197 partial and 174 missing; 54 only apply to a hosted service.
  - The report includes an eight-batch plan to close the gaps.
- **Template galleries (gap batch 1):**
  - **SQL editor → Templates & quickstarts.** About 40 scripts, searchable and grouped:
    - **Schema:** tables, views, columns, comments, `updated_at` triggers, counters, foreign keys, full-text search, soft delete, Realtime.
    - **Inspect:** extensions, version, connections, long-running and blocked queries, unused indexes, hit rates, large objects, replication.
    - **Performance:** `pg_stat_statements` reports.
    - **Auth:** sign-up reports, and examples of the custom-claims and sign-up allow-list hooks.
    - **Quickstarts:** todo list, user management with avatars, chat, Stripe subscriptions, the Auth.js schema, vector search, a LangChain store, colors, instruments.
    - Each opens in a new tab. `#/sql?templates=<group>` opens the gallery on one group.
  - **Edge Functions → New function: ten starters** to pick from, with a preview: hello world, database access as the caller, storage upload, Node built-ins, an HTTP router, streaming and structured output with Claude, a verified Stripe webhook, sending email and image resizing. Starters that need secrets say so. The dialog also shows the command-line way to create a function.
- **Connect page:**
  - **24 more targets:**
    - **Frameworks:** Next.js App Router with cookie sessions and middleware, Next.js Pages Router, React Router/Remix, Create React App, Nuxt, Astro, Solid, TanStack Start, Refine, Flask, ASP.NET Core/Blazor.
    - **Mobile:** Expo, Ionic React, Ionic Angular, Unity.
    - **Direct drivers:** Node `pg`, `psycopg`, Go `pgx`, JDBC and Npgsql (connection strings converted for you), PHP PDO.
  - **The three connection methods side by side:** direct, transaction pooler and session pooler. A session pooler can now be configured with the new `DATABASE_POOLER_SESSION_URL`.
  - **MCP setup for 18 clients,** picked from a list: Claude Code, Cursor, VS Code, GitHub Copilot, Codex, Gemini CLI, OpenCode, Windsurf, Goose, Claude Desktop, Kiro, Factory, Antigravity, Devin, Kimi, Grok, Warp, and any other.

- **The live hard-drive platter drawing is on the Self-hosting page** (`/platform/self-hosting`), beside "Your infrastructure. Your data.":
  - **What it is:** the working drawing from the former homepage hero, not a picture. Its disc spins slowly, light travels along the wires, the read/write arm rests on the tracks, and it leans toward the pointer.
  - **Where it sits:** beside the headline on wide screens and under it on smaller ones. Phones get the drawing's own stacked layout.
  - **Accessibility:** all motion is decorative and stops for visitors who ask for reduced motion.
  - **Implementation:** its code is the archived hero (`design/hero-platter/`), scoped as `hp-*` in `scripts/site-platter.html` and `site/site.css`.
- **Licensing** (`docs/licence.md`, published at `/docs/licence`):
  - **Licence files:** self-hosted licences are signed files (Ed25519) that each installation verifies itself. Activation works offline, sends nothing anywhere and gives no one access.
  - **Installation identity:** every installation has an id, created once in its database, that survives restores and upgrades. Licences are bound to these ids.
  - **Status:** unlicensed (fine for development), not yet valid, active, expiring, in a grace period, or expired. None of them ever stops the backend. Expiry only ends authorised updates, security patches and support.
  - **Activate, renew and remove:** in Studio (**Settings → Licence**), with `PUT`/`DELETE /admin/v1/licence` (new permission `licence:manage`), or on the server with `node dist/index.js licence activate <file>`. `licence status`, `licence installation-id` and `licence deactivate` are also available.
  - **History:** every activation, renewal, removal, expiry warning, grace period and expiry is recorded (`GET /admin/v1/licence/events`), and activations and removals also go in the audit log.
  - **Licensor tools (internal):** `scripts/licence-issuer.ts` generates the licensor's signing key outside the repository and issues licences from the plan catalogue (`docs/commercial/LICENCE-ISSUING.md`). No licensor key is listed yet, so every installation currently reports "unlicensed".
- **Website inner pages** at `/platform` and `/platform/{database,auth,storage,realtime,functions,webhooks,sentinel,self-hosting}`, generated by `scripts/site-pages.mjs` (`npm run site:pages`):
  - Each page has a hero with its feature illustration, a "How it works" diagram, capabilities, a working example and links to the other services. The overview page lists every service.
  - The pages share the homepage's header, footer, stylesheet and strict CSP.
  - The homepage menus and footer now link to them.
  - Alt text comes from each SVG's own title.
  - On phones, wide diagrams keep a readable size and scroll inside their frame.
  - A test checks that the pages are current, every link resolves, there are no inline styles or scripts, and each page is served with the site CSP.

### Added

- **Pricing page** at `/pricing`, linked from the header and footer, with the owner's commercial catalogue (`docs/commercial/STRATEGY.md`):
  - **Layout:** one decision at a time. A switch chooses Bauta Cloud or Self-Hosted, and another chooses monthly or annual billing (annual is two months free).
  - **Plan cards:** each shows its price and four key points.
  - **Cloud:** Free $0, Developer $19, Pro $49, Scale $149 and Business $399.
  - **Self-Hosted:** Developer $49, Professional $149 and Business $399.
  - **Full detail on request:** the allowances and features for each model sit behind "Compare all features".
  - **Also on the page:** an Enterprise band (from $1,500 a month) and questions that expand when clicked.
  - **Professional services:** each service has a fixed price, its unit and what is measured, and opens to show what's included and what's quoted separately:
    - installation $499;
    - migration from $750;
    - managed upgrades $99 a month;
    - monitoring $149 a month;
    - additional production deployment $49 a month;
    - premium support $199 a month;
    - training $500 a session.
  - **Quoted work:** enterprise deployment and custom integration show what is measured and a three-step quotation process.
  - **Never charged twice:** a box lists what every plan already includes, so it is never sold as a service.
  - **Accessibility:** the switches are keyboard accessible (arrow keys between tabs). Without JavaScript, both models are shown with both prices.
  - What must be finished before Stripe is fully configured is in `docs/roadmap/BEFORE-STRIPE.md`.
- **The hard-drive platter hero is archived** in `design/hero-platter/` (markup, stylesheet, screenshot and how to bring it back), next to the stepped foundation.

### Changed

- **No more links to the private repository:** the header's GitHub button and the footer's "View the source on GitHub", GitHub, Roadmap, Support, Contributing and License links are removed (they led to GitHub's 404 page now that the repository is private), and the screenshots note no longer links the capture script.
- **Documentation on the website** at `/docs`: 26 pages generated from the repository's Markdown by `scripts/site-pages.mjs` (with a small built-in Markdown renderer, `scripts/markdown.mjs`, that never passes raw HTML through):
  - the quick start, every guide in `docs/`, the five client libraries, the security policy and the changelog;
  - a sidebar by topic (collapsible on phones) and an "On this page" list;
  - the same header, footer, stylesheet and strict CSP as the rest of the site;
  - links between documents point to the website pages, and links to unpublished material (roadmap, design notes, release procedure) are shown as text.
- **The homepage and platform pages link to the website's documentation** instead of files in the GitHub repository, which is now private. The site test checks that links to a heading on another page reach a heading that exists.
- **The four-tier architecture drawing is on the platform overview** (`/platform`, new "Architecture" section): applications, Sentinel and PostgreSQL on the stepped foundation (services, Sentinel security, your infrastructure), the former homepage hero. A caption says it is a logical view: in a standard deployment the services and Sentinel run together in one server. Its five service ports are the five real services; its motion is decorative and off with reduced motion; on phones it stacks.
- **Homepage hero: back to the framed-card design** (from commit `e49298e`): applications, Sentinel and PostgreSQL in a card with the five services and "your infrastructure". The stepped-foundation hero that replaced it is kept in `design/hero-foundation/` (markup, stylesheet, screenshot and how to restore it).
- **Bauta is no longer described as open source** on the website, in the README or in the package description.

- **Homepage hero: proportion and balance pass.**
  - The architecture is 87% of its previous size, scaled as one drawing, so the headline leads and the drawing has room at the edges.
  - The foundation is more compact: the base is 12% narrower and the tiers 13% shorter, with dimmer rims.
  - PostgreSQL's frame is deep forest green with emerald edges instead of silver, on desktop and mobile.
  - The green field behind the drawing is about 40% quieter, and Sentinel and the lines lose their neon halos.
  - Service cards are one size with lighter shadows.
  - On tablets, the Applications card no longer touches the feature row.
- **Architecture visual system in three levels, from one generator** (`scripts/brand-art.mjs`, `npm run brand:art`):
  - Hero: the full architecture on the homepage.
  - Feature: one component in the hero's materials, in the homepage's Platform, Database, Sentinel and Self-hosting sections, and in the empty states of Studio's Auth, Storage, Realtime, Functions and Webhooks pages.
  - Diagram: flat diagrams in the docs (architecture, database, Sentinel, auth, storage, realtime, functions, webhooks, self-hosting), drawn from the real request paths.
  - A test fails if the committed artwork differs from the generator's output or a docs link breaks.
- **Homepage hero redesigned to the benchmark design.**
  - A serif headline, "Your backend. Your infrastructure. Your control."
  - The platform drawn as a connected diagram: applications, then Sentinel, then PostgreSQL, with Auth, Storage, Realtime, Edge Functions and Webhooks inside your infrastructure.
  - A header with Platform and Developers menus.
  - A shield brand mark matching Studio.
  - The diagram stacks on phones, and its moving request pulses stop with reduced motion.
  - The new font, DM Serif Display (SIL OFL), is bundled, so the page still makes no third-party requests.

### Security

- **Platform-wide audit:** 63 defects were fixed: 2 P0, 10 P1, 28 P2 and 23 P3. Each one has a test that fails without its fix. The details, what was and wasn't verified, and the open items are in [docs/audit/2026-11-platform-remediation.md](docs/audit/2026-11-platform-remediation.md). The most serious fixes:
  - Signed upload URLs with `x-upsert` can no longer overwrite other users' objects.
  - Read-only SQL can no longer be escaped into writes.
  - Unsigned `x-amz-*` headers are refused on presigned S3 requests.
  - Account pre-hijacking through a pre-set password or an unverified provider email is closed.
  - Impersonation can no longer change the user's credentials.
  - Fixes to Sentinel decoding, preflight requests and the `/auth` limit.
  - Realtime DELETE events go only to roles that can read the table, and connections close when their token expires.
- **Migration `0030_token_purpose`** adds a `purpose` column to one-time tokens. It is additive and needs no downtime.

### Fixed

- **The `team` and `chat` starter templates no longer expose their policy helpers as API functions.** `is_member`, `is_owner` and `in_room` now live in a `private` schema that the API does not serve, so they can no longer be called through `/rest/v1/rpc`. `create_team` runs with the caller's rights, and a trigger makes the creator the team's owner.
- **The security advisor only flags `SECURITY DEFINER` functions that can actually be called through the API**: those in `API_SCHEMAS`, and never trigger functions.
- **A server that fails to start because object storage is unusable no longer leaves database connections and timers running.**

## [0.26.0] - 2026-11-24

### Added

- **Webhooks you can operate.**
  - A retry policy per webhook: attempts, backoff and timeout.
  - Replay dead deliveries in bulk; replaying ones that already succeeded needs confirmation.
  - A stable `x-bauta-idempotency-key` on every delivery, so receivers can deduplicate retries and replays.
  - A payload preview that shows exactly what is sent, and test events.
- **Sentinel operations.**
  - Rule stages (observe, enforce, off) with rollback, and a simulator that runs a rule over recorded traffic.
  - False positives: mark an event as "not an attack" and add a narrow exception for one path or address.
  - Incidents with evidence, notes, containment and export.
  - Security events export as JSON lines or CSV.
  - Posture-score history, rule-feed health, and a coverage corpus run in every audit.
- **Realtime.**
  - Configurable quotas per server, IP, user and connection.
  - Slow clients no longer make the server buffer without limit: their messages are dropped, then they are disconnected.
  - A channel debugger (Studio → Realtime) and a load-test tool (`npm run bench:realtime`).
- **Edge Functions.**
  - Dependencies locked with integrity hashes at deploy and enforced everywhere.
  - Previews that run beside production, saved request tests, and promotion only after the tests pass (`functions test`, `deploy --as-preview`, `functions promote`).
  - Secrets with descriptions, versions you can restore, and per-function scope.
- **Act as a user** (`users:impersonate`): see Studio as a user sees it.
  - Lasts up to an hour and is read-only unless you allow changes; every change is audited.
  - It can be ended at once, and a banner shows while it lasts.
- **Login provider diagnostics:** test a provider's settings, callback URL, endpoints, keys and credentials without signing in.
- **Table editor:** add, edit, rename and drop columns, and manage unique, check and foreign key constraints. Every change is reviewed as SQL first.
- **Overview:** recent activity from the audit log.
- **Database connection encryption:** see whether connections use TLS (Database → Connections). `DATABASE_REQUIRE_TLS` refuses to start without it.

### Changed

- **Function secrets** are listed with more fields (`description`, `version`, `functions`, `last_used_at`, `previous_versions`).
- **Webhook deliveries** carry an `x-bauta-idempotency-key` header.
- **Realtime limits** are configuration (`REALTIME_MAX_*`); the defaults are unchanged except a new limit of 20 connections per signed-in user.

## [0.25.0] - 2026-11-24

### Added

- **Instant sign-out.** Signing out, ending a session, banning or deleting a user stops that session's access tokens at once, on every server (`401 session_revoked`). Before, they worked until they expired.
- **Asymmetric signing keys.** ES256 or RS256 keys, published at `/auth/v1/.well-known/jwks.json`, with rotation that signs nobody out (create, activate, revoke the old key later). Private keys are encrypted at rest.
- **Third-party sign-in** (`AUTH_THIRD_PARTY_ISSUERS`): accept access tokens from Clerk, Auth0, Firebase and other issuers, always as `authenticated`.
- **Auth hooks:** before user created, before user login, and send email, as a SQL function or a signed HTTPS endpoint, with Supabase's event and error shapes.
- **Custom auth email templates** for sign-up, magic link, recovery, invitation and email change, with Supabase-style variables and a Studio editor with live preview.
- **CAPTCHA** (hCaptcha or Turnstile) on sign-up, password sign-in, recovery and one-time codes.
- **User sessions in Studio:** device, browser, IP and last use, and end any session instantly. Also in the API (`GET`/`DELETE /auth/v1/admin/users/{id}/sessions`).
- **Security profiles** (`SECURITY_PROFILE`: standard, public, internal, enterprise, high-risk) with hardened defaults; the strict ones refuse weak settings in production.
- **Configuration drift.** Approve the security settings as a baseline; later changes appear in Studio, the API and the posture audit.
- **Retention** of security events (with optional gzip archive) and webhook delivery history, applied hourly, with status and run-now in Studio.
- **Function versions and rollback.** Every deploy is kept with its source and settings; roll back from the API or Studio.
- **Table editor:** AND/OR condition groups, CSV/TSV import with preview, and foreign-key suggestions when editing rows.

- **Homepage, second design pass.**
  - A full-screen hero: "Your backend. Your infrastructure. Your control."
  - The architecture is the centrepiece: a layered console with the real service endpoints, Sentinel's rule names, PostgreSQL and the infrastructure boundary, and animated request flow (off with reduced motion).
  - A new header and layered brand mark, with the section in view highlighted.
  - A wider frame, firmer type, and the architecture section moved directly under the hero.
- **Homepage** at `/` (`HOMEPAGE_ENABLED`, on by default): what Bauta is, its services, Sentinel, self-hosting, the developer workflow and the architecture.
  - Every claim on the page is a shipped feature, and links go to the repository's docs.
  - Links to Studio and the status page appear only when those are turned on.
  - The page is static, under a strict Content Security Policy, with no third-party requests (fonts are bundled).
  - It works without JavaScript and respects reduced-motion settings.
  - Studio and Sentinel are shown with real screenshots: example data, real attack requests and Sentinel's own events, captured from a running server by `scripts/site-screenshots.ts`.

- **Studio, redesigned.**
  - A design system on the Bauta brand, with light and dark themes; Sentinel security has its own dark workspace.
  - Grouped, collapsible navigation; breadcrumbs; and a project block showing the server, environment and version.
  - Search with Ctrl K or ⌘K.
  - An account menu that explains what the current credential can do and never shows a key.
  - A drawer navigation on phones.
- **Table editor, rebuilt.**
  - A table explorer, and a table header with its state and actions.
  - Six tabs: data, structure, relationships, policies, indexes, triggers.
  - A typed grid: columns sized by type, resizable and never wrapping, with sticky header and key columns.
  - Selection and bulk delete; column visibility; full-text search across text columns; page size; CSV export.
  - A record inspector with copy, edit, delete and links to referenced rows.

### Changed

- **Functions can't call outside hosts by default in production.** A function without `allowed_hosts` now reaches only this project's own API when `NODE_ENV=production` (`FUNCTIONS_DEFAULT_OUTBOUND=none`). List the hosts each function needs, or set `FUNCTIONS_DEFAULT_OUTBOUND=any` to keep the old behaviour.
- **`CORS_ORIGINS=*` is refused in production** with the `public`, `enterprise` and `high-risk` profiles. The default `standard` profile is unchanged.
- **`auth.uid()` returns NULL** for a token whose `sub` isn't a UUID (third-party tokens) instead of raising an error.

### Fixed

- **REST:** `date` columns are returned as the calendar date (`"2026-11-27"`), as in PostgREST, instead of a timestamp at midnight UTC, which could show the wrong day.
- **Sentinel** now inspects the User-Agent header for Log4Shell lookups (`jndi-injection`, `expr-lookup`), the most common place they are sent.
- **Schema diff and generated migrations** no longer include extensions installed in Bauta's own schemas. Since 0.24.0, pgcrypto in `vault` made a generated migration fail on databases without the vault.
- **Docs:** SQL comments used as spaces (`UNION/**/SELECT`) are normalized before matching. A keyword split by a comment (`UN/**/ION`) is not, and the docs no longer say it is.

## [0.24.0] - 2026-11-24

AI assistants, MCP, GraphQL, branches, vault and queues, and Supabase compatibility: see [design 10](docs/roadmap/designs/10-ai-graphql-branches.md).

### Added

- **AI assistant (Studio → Assistant, `/admin/v1/ai/chat`):** Claude, grounded in the real schema, statistics and plans. See [ai.md](docs/ai.md).
  - Modes: questions, SQL, security review, policy builder, schema design, documentation, performance.
  - Read-only tools; changes come back as proposals that go through Studio's review dialog.
  - Row values are never sent unless `AI_ALLOW_DATA=true`.
  - At most 60 requests an hour per person; each one is audited.
  - "Ask AI" from the SQL editor.
- **Policy tester (`POST /admin/v1/database/policies/test`):** runs setup SQL and test cases as `anon`, `authenticated` or `service_role` in a transaction that is always rolled back, and checks expectations. The policy builder uses it to prove its policies.
- **MCP server (`/mcp`)** for AI coding agents (Claude Code, Cursor, VS Code):
  - tools for schema, SQL, plans, migrations, advisors, logs, types and config, plus four recipe prompts;
  - every call goes through the caller's token, scopes and audit;
  - writes are off unless `MCP_ALLOW_WRITES`;
  - setup with a read-only token from Studio → Connect.
- **GraphQL API (`/graphql/v1`)**, shaped like pg_graphql:
  - collections with filters, ordering and cursors, relationships, `node(nodeId)`;
  - mutations with `atMost`, all or nothing per request;
  - runs under RLS.
- **Database branches** (`bauta branch`, Studio → Database → Branches, `/admin/v1/branches`):
  - copies of the schema, optionally with app data;
  - three-way diff with conflict detection;
  - merge as a recorded migration written to the repository;
  - expiry and limits (`BRANCH_MAX`, `BRANCH_DEFAULT_HOURS`).
- **Vault:** encrypted secrets readable from SQL on Bauta's connections only (`vault.create_secret`, `vault.decrypted_secrets`; `VAULT_KEY`). Managed in Studio → Database → Vault.
- **Queues:** pgmq's SQL API (`pgmq.create`, `send`, `read`, `pop`, `archive`, `delete`, `metrics`) and `pgmq_public` for clients. Managed in Studio → Database → Queues.
- **Supabase compatibility:**
  - CI runs `@supabase/supabase-js` against Bauta: auth, queries, RPC, storage, auth admin, broadcast, database changes;
  - realtime speaks Supabase's Phoenix protocol;
  - the `supabase_realtime` publication enables the change feed;
  - `storage.foldername()`, `filename()` and `extension()` work in policies;
  - multipart form uploads.
- **`bauta compat`:** scans a Supabase project and reports how each feature it uses works on Bauta.
- **Templates and starters:**
  - `bauta init --template todo|blog|team|chat` creates projects with RLS and seed data;
  - `--framework nextjs|react|vue|sveltekit|node|flutter|python` writes the client file and example env;
  - `bauta templates` lists both.
- **CI pipelines:** `bauta ci github|gitlab [--preview-branches]`.
- **Client:** server-side rendering helpers `createServerClient`, `createBrowserClient`, `cookieStorage` and `serializeCookie`.

### Changed

- **Numbers:** REST and the realtime change feed return `bigint` and `numeric` values as JSON numbers, as PostgREST does. Integers beyond 2^53 stay strings. Code that compared these values as strings must compare numbers.
- **Error bodies** also carry PostgREST's `code` (SQLSTATE or `PGRST…`), `details` and `hint`.
- **Empty JSON bodies** are accepted.
- **Requests from Supabase clients** (`X-Client-Info: supabase-…`) get Supabase's storage listing semantics (one level, relative names, `metadata`) and signed URLs relative to `/storage/v1`. Other clients are unchanged.
- **Buckets** include a `name` field.
- **Migrations:** `0020` to `0022` add branches, the vault, queues, the `supabase_realtime` publication and the storage helpers.

## [0.23.0] - 2026-11-24

Database insight, connecting apps, and the SQL workspace: see [design 09](docs/roadmap/designs/09-insight-connect-workspace.md).

### Added

- **REST API:**
  - Several exposed schemas (`API_SCHEMAS`), chosen per request with `Accept-Profile` and `Content-Profile`, as in PostgREST (`supabase-js` `.schema()`).
  - Aggregates in `select`: `count()`, and `column.sum()`, `.avg()`, `.min()` and `.max()`, grouped by the other columns (`API_AGGREGATES`).
  - CSV responses (`Accept: text/csv`).
  - `Range` request headers, with `206` and `416` when the total is known.
- **Database advisor (Studio → Database → Advisor, `/admin/v1/database/advisor`):** performance, schema, security and configuration findings, with the SQL that fixes them.
  - An hourly **autopilot** (`ADVISOR_INTERVAL_MINUTES`) tracks findings as new, resolved or dismissed.
  - New warnings are logged as `advisor.finding`.
  - It can optionally analyze tables that lack statistics (`ADVISOR_AUTO_ANALYZE`).
- **Studio → Connect:**
  - install, environment and code for Next.js, React, Vue, SvelteKit, Node, Flutter, Kotlin, Swift, Python, Prisma, Drizzle, SQLAlchemy and psql;
  - database connection strings (direct, pooled, SSL) without the password;
  - setup per environment, and copying all configuration at once;
  - instructions for AI coding assistants (AGENTS.md).
  - The pooler and public host are set with `DATABASE_POOLER_URL` and `CONNECT_DATABASE_HOST`.
- **Studio → Overview:**
  - quick actions;
  - a getting-started checklist computed from the project's state;
  - an infrastructure card: CPU, memory, disk, database connections, project URL, last migration, last backup.
- **SQL workspace:**
  - tabs;
  - saved queries, private or shared with the team, with folders, tags, favorites and links (`/admin/v1/sql/snippets`);
  - a schema sidebar and autocomplete;
  - history search over the last 100 queries;
  - charts of results.
- **CLI:**
  - `bauta users list|create|invite|link|ban|unban|delete`;
  - `bauta auth status`.

### Changed

- Indexes on the platform's own foreign keys (`auth.identities`, `auth.refresh_tokens`, `auth.flow_state`, `auth.mfa_challenges`, `auth.webauthn_challenges`, `bauta.access_tokens`, `storage.lifecycle_rules`, `storage.uploads`; migration 0018). The advisor found them; deleting users, members and buckets no longer scans these tables.
- The performance advisor no longer reports Bauta's own tables.

## [0.22.0] - 2026-11-24

Database tools: see [docs/database.md](docs/database.md) and [design 08](docs/roadmap/designs/08-database-tools.md).

### Added

- **The schema as data:** `GET /admin/v1/database/snapshot` describes every user table, column, constraint (foreign keys with their targets), index, policy, trigger, view, function, enum, sequence and extension, with comments.
- **Schema documentation:**
  - Exports: `GET /admin/v1/database/export?format=markdown|mermaid|dbml|json`, and `bauta schema export`.
  - Descriptions: `PUT /admin/v1/database/comment`.
- **Studio → Database:**
  - an entity-relationship diagram;
  - a table explorer with relationships both ways, descriptions and vacuum;
  - managers for functions, triggers, indexes, views, types, extensions, roles (privileges, grants) and publications;
  - size by table; statistics with vacuum and analyze;
  - connections with cancel and terminate;
  - Explain with a plan tree and insights;
  - migration history with rollback.
- **The change risk engine:**
  - `POST /admin/v1/database/check` rates each statement as safe, caution or danger, with the reasons.
  - `POST /admin/v1/database/preview` runs SQL on a scratch copy of the schema, or live in a rolled-back transaction with `lock_timeout`. It reports the schema changes, rows touched, locks taken and the first error.
  - Every change made in Studio goes through this review.
- **Schema diff:**
  - `POST /admin/v1/database/diff` compares two snapshots and returns rated, ordered changes and a migration with its down migration.
  - New CLI commands:
    - `migration drift`, or `schema diff`: the drift as rated changes.
    - `migration pull <description>`: writes changes made in Studio or SQL as a migration, and records it as applied where the changes already are (`record_only`).
    - `migration generate <description>`: writes a migration from declarative `bauta/schema/*.sql`.
- **Migration recovery:**
  - Down migrations (`NNNN_name.down.sql`) are stored when the migration is applied.
  - `migration down --yes` and `POST /admin/v1/migrations/rollback` roll back the last migration in one transaction.
  - `-- bauta:no-transaction` migrations allow statements like `CREATE INDEX CONCURRENTLY`.
  - Migrations now record who applied them and how long they took (migration `0017_database_tools.sql`).
- **Dangerous migrations are refused** (`409 migration_dangerous`) unless `allow_danger` is set (`migration up --allow-danger`). The response lists each pending migration with its risk.
- **Explain:** `POST /admin/v1/database/explain` returns the plan with insights: where the time goes, full scans that an index would avoid, misestimates, spills and repeated loops. With `analyze`, the query runs in a transaction that is rolled back.
- **Operations:** `GET /admin/v1/database/{storage,statistics,connections}`, `POST /admin/v1/database/maintenance`, and `POST /admin/v1/database/connections/{pid}/{cancel|terminate}`.
- **SQL editor:** download results as CSV (formula cells neutralised) or JSON; warnings and a confirmation before destructive statements; an Explain button.

### Fixed

- Studio downloads that use `blob:` links: generated types, log exports, the support bundle, the storage log and file downloads. The DOM helper dropped those links.

## [0.21.0] - 2026-11-24

Observability: see [docs/observability.md](docs/observability.md) and [design 07](docs/roadmap/designs/07-observability.md).

### Added

- **One log for every service** (`bauta.logs`):
  - It records requests (status, timing, bytes, user, role, IP, user agent; credentials redacted), sign-in events, security events, function invocations (including cold starts), webhook deliveries, and alerts.
  - Written in batches, so requests pay no extra round trip.
  - The explorer filters by time, service, level, event, status, request, trace, user, IP and text, with live tail and CSV/NDJSON export.
- **Traces** with W3C `traceparent`:
  - Database queries and Edge Function invocations are recorded as spans.
  - Functions receive the trace context.
  - Spans are kept for errors, slow requests, sampled requests and administrator requests (`X-Bauta-Trace: 1`), and Studio shows them as a waterfall.
- **Dashboards** with time ranges and comparison to the previous period:
  - Overview, and each service and route, with p50/p90/p95/p99 latency.
  - Auth: sign-ups, sign-ins by method, failures, the account funnel, active users.
  - Database: connections, throughput, cache, locks, running and blocked queries, top statements.
  - Functions, realtime, webhooks (success, latency and retries per destination; the queue), and servers.
- **Request statistics** per minute with latency histograms, so dashboards stay fast over months.
- **Metrics** sampled every minute (CPU, memory, event loop, disks, pools, database, realtime, functions), and a metrics API.
- **Alerts:**
  - 19 kinds of rules: errors, latency, failed sign-ins, security events, function errors, webhooks, disk, database saturation, backup age, servers down, usage limits, and log matches.
  - Rules open and resolve incidents.
  - Channels: e-mail, signed webhooks, Slack, Discord, Microsoft Teams, PagerDuty.
- **Log drains** to any HTTP endpoint (signed NDJSON), Datadog, Grafana Loki, OpenTelemetry (OTLP) and S3, with cursors: no gaps or duplicates across failures and restarts.
- **Health score** with reasons and links, an advisor for services failing more than usual, and a **performance advisor**: slow queries, unindexed foreign keys with the `CREATE INDEX` to run, full scans, unused indexes, dead rows.
- Optional **public status page** (`STATUS_PAGE=true`).
- Monthly **usage report**.
- Sanitized **support bundle**: secrets redacted and IP addresses hashed.
- **Studio:** an Observability section, plus a health card on the Overview page.
- **Permissions:** `logs:read` (logs and traces contain user ids and IPs) and `alerts:write`.

### Changed

- `metrics:read` now also covers dashboards, health, usage and reading alert rules.

## [0.20.0] - 2026-11-24

The storage platform: see [docs/storage.md](docs/storage.md) and [design 06](docs/roadmap/designs/06-storage-platform.md).

### Added

- **S3-compatible API** at `/storage/v1/s3`, for the AWS CLI and SDKs, rclone and other S3 tools.
  - S3 access keys can be read-only, limited to some buckets, and revoked at once. A user's own session works too, under RLS.
  - Supported: buckets, objects, listing (V1/V2, delimiters, paging), copies, batch deletes, multipart uploads and presigned URLs.
  - Signed chunked bodies and checksum trailers are verified.
  - Tested against the official AWS SDK.
- **Resumable uploads** (TUS 1.0) at `/storage/v1/upload/resumable`, compatible with tus-js-client and Uppy, up to `STORAGE_MAX_RESUMABLE_BYTES` (50 GB). Any server can continue an upload.
- **Versioning:** replaced and deleted files are kept. List, download, restore and delete versions.
- **Retention:** governance and compliance locks, and legal holds, enforced in the database (`423 Locked`).
- **Quotas** per bucket (bytes, number of files) and per user.
- **Lifecycle rules:** delete or move old files, and expire old versions, with a preview.
- **Encryption** by Bauta: per-file keys, AES-256-GCM in 64 KiB segments (ranges still work), local keys with rotation or AWS KMS. Also S3 server-side encryption (`S3_SSE`).
- **Per-bucket CORS** and default cache settings.
- **Downloads:** ranges, `304` revalidation, `Last-Modified`, CDN cache tags, and bulk signed URLs.
- **CDN purges** when public files change: Cloudflare, Fastly, Bunny, or a signed webhook.
- **Replication** of chosen buckets to a second store (S3 or disk).
- **Images:** `format=auto` (AVIF/WebP by `Accept`), named presets (buckets can be limited to them), video thumbnails and media metadata with ffmpeg (now in the Docker image).
- **Imports** from URLs, any S3 bucket, or a whole Supabase project (buckets, settings and files). Imports can be re-run, and credentials are never stored.
- **Storage request log** with search and CSV export, and **analytics**: traffic, bandwidth, growth, cache hit rate, quotas and top users.
- **Access policy debugger:** why a user can or can't read, upload, replace or delete a file, policy by policy, confirmed by a rolled-back attempt.
- **Listing:** folders, search, type filter and sorting, plus bulk delete.
- **Off-site backups** (`BACKUP_S3_*`): every backup is copied to an S3-compatible bucket and checked. Copies can be listed, fetched back after losing the server's disk, and are pruned with the local backups.
- **Studio:** the bucket browser has search, filters, sorting, bulk actions, resumable uploads with progress, file history and a signed URL generator. New Storage tabs: Usage, Logs, Lifecycle, Access, S3 & delivery, Image presets, Imports.
- **CLI:** `bauta storage buckets | bucket create|delete | ls | cp | rm` (`ss:///bucket/path`).
- **Diagnostics:** the replica and off-site bucket are reachable; off-site copies are encrypted; ffmpeg is available.

### Changed

- New contents get a new id on every upload, so replacing a file is atomic. An object's `Id` therefore changes when it is replaced.
- `copy-storage` also copies previous versions.

## [0.19.0] - 2026-11-23

### Added

- **Files in an S3-compatible bucket** (`STORAGE_BACKEND=s3`): AWS S3, Cloudflare R2, Backblaze B2, Wasabi, and self-hosted services such as Garage, SeaweedFS or Ceph RGW. File names, owners, checksums and policies stay in PostgreSQL; only the contents move. See [docs/configuration.md](docs/configuration.md#files-in-an-s3-compatible-bucket) and [design 05](docs/roadmap/designs/05-object-storage.md).
  - The whole storage API, image transformations, backups and restores work the same with either backend. Copies and moves happen inside the bucket.
  - A built-in Signature V4 client (no SDK), checked against AWS's test vectors.
  - The server checks the bucket before it starts, and refuses to start, saying why, when it can't use it. Diagnostics report it (`object-storage`).
- Backups stream the bucket's files into `storage.tar`, so a backup stays complete if the bucket is lost. An in-place restore puts the bucket back exactly.
- `node dist/index.js copy-storage <fs|s3> <fs|s3>` moves existing files between backends, checking each file's SHA-256 before and after; it can be re-run and never changes the source.
- CI runs the storage tests against a third-party S3 implementation (Adobe S3Mock).

### Fixed

- The diagnostics test ignored the PostgreSQL client tools configured for CI (`PG_BIN_DIR`).

## [0.18.0] - 2026-11-23

### Added

- **`bauta deploy init`**: a secure single-server deployment.
  - PostgreSQL stays private; Caddy provides automatic HTTPS; Bauta runs read-only, without Linux capabilities, as a non-superuser database role.
  - Secrets are generated and split, so the app never sees the superuser password.
  - Encrypted daily backups and required MFA by default.
- **Diagnostics:** `GET /admin/v1/diagnostics`, `bauta doctor` (also offline with `--env-file`), and `node dist/index.js check`. They cover configuration, database, migrations, HTTPS, disks, tools and services, each failure with its fix.
- **`bauta upgrade`:** safety backup with restore test; a rehearsal of the new version's migrations on a restored copy; switch; automatic rollback, with an exact restore as the last resort. `--rollback` undoes it on request. See [docs/deployment.md](docs/deployment.md#upgrades).
- Server commands: `migrate`, `check`, `invite-owner <email>`, `restore-backup <id>` (an exact database replacement that keeps the replaced database).
- `/health` reports `release` (`BAUTA_RELEASE`, the deployed image tag).
- The backup restore API takes `skip_files` (restore only the database).
- CI deploys the stack with Docker Compose, checks HTTPS and the diagnostics, and runs a real upgrade.

### Fixed

- An invalid `SITE_URL` made configuration loading crash instead of being listed with the other problems.
- Backup and PITR status files are written atomically: a read during a write could see half a file (`500`).
- A point-in-time recovery or drill could not be looked up right after it was started (`404`): its record is now written before the id is returned, and marked failed if it never starts.
- Generated deployments: Caddy waits for Bauta to be healthy and checks it every 5 seconds, so the first requests after a start no longer get `503`.

## [0.17.0] - 2026-11-23

### Added

- **npm packages ready to publish:**
  - `@bauta/client` now ships ES module and CommonJS builds, with type declarations for both, plus package metadata and provenance settings;
  - `bauta` (the server and the `bauta` CLI) is publishable, so `npx bauta init` works once published.
- The release workflow publishes both to npm with provenance when the `NPM_TOKEN` secret is set (see [docs/releasing.md](docs/releasing.md)).
- `scripts/check-packages.mjs` installs the packed packages into a fresh project and checks ESM, CommonJS and TypeScript (`node16` and `bundler`) and the CLI. It runs in CI with publint and Are the types wrong?.
- `scripts/version.mjs` sets and checks the version everywhere; releases fail if the tag doesn't match.
- [docs/roadmap/QUEUE.md](docs/roadmap/QUEUE.md): every remaining register item, numbered in build order, generated with the register.

## [0.16.0] - 2026-11-23

### Added

- **The `bauta` CLI** (`bin: bauta`). See [docs/cli.md](docs/cli.md).
  - `init`: a `bauta/` project folder.
  - `start`: the whole stack locally, with PostgreSQL in Docker or your own, the seed on the first start, and functions redeployed as you save them. Also `stop`, `status`, `db reset | seed | url`.
  - `migration new | list | up | validate | diff`: dry runs on the real target in a rolled-back transaction; drift detection between a database and the migrations.
  - `functions new | list | deploy | invoke | logs` and `secrets list | set | unset`.
  - `link` to a server with a scoped access token, stored outside the repository; `--remote`, or `BAUTA_URL` and `BAUTA_TOKEN` for CI. Also `types`, `keys`, `whoami`.
- `GET/POST /admin/v1/migrations`: list applied migrations; apply the project's migrations or dry-run them.
- Migration errors name the line that failed.

## [0.15.0] - 2026-11-23

### Added

- **Security limits shared between servers.** Rate limits, auth limits, password-guess lockouts, reputation and scan and token-guessing detection now count requests on every server, through Postgres (default) or Redis (`SENTINEL_STORE=redis`, `REDIS_URL`). Limits no longer multiply with the number of servers. See [design 03](docs/roadmap/designs/03-distributed-coordination.md).
- **Instant propagation** over Postgres `LISTEN`/`NOTIFY`: IP blocks and unblocks, custom rules, and revoked access tokens and ended sessions apply on every server within a second (blocks used to take up to 30 seconds, rules a restart, revocations up to 10 seconds).
- Server heartbeats: the threat report, Studio's Security page and `bauta_sentinel_servers` show the servers running. `bauta_sentinel_sync_failures_total` counts failed syncs.
- Posture findings for per-server counters with several servers running, and for syncs failing over a minute.
- `SENTINEL_SYNC_MS`, `SENTINEL_STORE` and `REDIS_URL` settings. CI also runs the multi-server tests against Redis.

### Changed

- Login lockouts use 15-minute fixed windows (they were sliding), so `Retry-After` is the time until the window ends.

## [0.14.0] - 2026-11-23

### Added

- **Team members**: invite people by email (or a one-time link), each with their own password, **two-factor authentication** (TOTP) and **role** (owner, admin, developer, security, read_only, billing). See [docs/access.md](docs/access.md).
- Studio sign-in with email, password and a code; invitation and MFA-setup screens; a Members section on the Access page; an Account page (password, 2FA, sessions).
- `ADMIN_REQUIRE_MFA` (on by default in production): owners and admins must set up and use TOTP.
- Members create and revoke their own access tokens, limited to their role.
- Posture finding for owners and admins without two-factor authentication.

### Security

- Member sessions are hashed, end after 1 hour idle or 12 hours, and are revocable. A password change ends the other sessions. Sign-in has account and IP lockout. TOTP codes are single-use, with an attempt limit.
- Only owners manage owners, nobody can change their own role, and the last active owner is protected. Role changes, disabling and removal take effect at once on sessions and on the member's tokens.
- Studio signs out locally before ending the session on the server, so a reload can't reuse it.

## [0.13.0] - 2026-11-23

### Added

- **Access tokens** (`stp_pat_…`): scoped, expiring, individually revocable credentials for people and automation. They work wherever the service key does, are hashed at rest, are shown once, and are named in the audit log. See [docs/access.md](docs/access.md).
- **Permissions and roles**: 23 permissions (`data:read`, `backups:restore`, `access:manage`…) and role presets (owner, admin, developer, security, read_only, billing). One route policy maps every endpoint to one permission and denies anything without a rule.
- `GET /admin/v1/me`, `GET/POST /admin/v1/tokens`, `DELETE /admin/v1/tokens/{id}`.
- Studio: sign in with an access token, navigation follows its permissions, a "Not allowed" page instead of signing out on `403`, and an **Access** page.
- Posture findings for unused tokens and tokens with every permission. Sentinel events for rejected tokens.

### Security

- A token can't create a token with more permissions than its own, and no permission reveals the service key.
- Admin tokens are never forwarded to Edge Function code.

### Fixed

- Point-in-time recovery: a recovery target given with microseconds (or less than a millisecond after a commit) is now kept exactly; it was rounded to the millisecond and could leave out a commit made just before it.
- Recovery drills failed to start PostgreSQL when `BACKUP_DIR` was a long path (Unix socket paths are limited to 107 bytes); the socket now gets its own short folder.

## [0.12.0] - 2026-11-23

### Added

- **Point-in-time recovery** (`PITR_ENABLED`): continuous WAL streaming through a replication slot, an encrypted WAL archive, scheduled base backups, and recovery to any second. Bauta prepares a complete PostgreSQL data directory that replays to the chosen moment, without touching anything running. See [docs/backups.md](docs/backups.md#point-in-time-recovery).
- **Restore points**: name a moment ("before the pricing migration") and recover to just before it.
- **Recovery drills**: recover to a moment between two writes 50 ms apart, start the copy, and prove the first write is there and the second isn't, measuring how long recovery takes.
- Studio: a point-in-time recovery section on the Backups page. API under `/admin/v1/backups/pitr`. Prometheus metrics, and posture findings for stopped streaming, no base backup, a failed drill and a leftover replication slot.
- Docker Compose: `PITR_ENABLED`, and new database volumes allow replication connections (`scripts/allow-replication.sh`).

### Fixed

- In-place restores failed when the backup tools were newer than the database server (for example, the Docker image's PostgreSQL 17 tools with a PostgreSQL 16 server): `pg_restore` 17 sets `transaction_timeout`, which older servers reject. Restores now run the script through `psql` and leave out settings the server doesn't support. New test: backups and in-place restore as the recommended non-superuser owner role.

## [0.11.0] - 2026-11-23

### Added

- **Built-in backups** of the database and stored files together, on a schedule (`BACKUP_SCHEDULE`, default daily) or on demand, from a consistent snapshot while the app keeps running. See [docs/backups.md](docs/backups.md).
- **A restore test after every backup**: checksums, a restore into a temporary database, and a comparison of every table's row count and the migrations. It records the measured restore time, and reports "skipped" rather than passing when it can't run.
- **Restore** into a new database, or in place (typed confirmation, automatic safety backup, maintenance mode, single-transaction restore, storage swap that keeps the old files).
- Backup encryption with AES-256-GCM (`BACKUP_ENCRYPTION_KEY`), retention by count and age, and an API at `/admin/v1/backups`.
- Studio **Backups** page, and "Last backup" on the overview.
- Prometheus metrics, and posture findings for backups that are off, stale, failing or unencrypted.
- `docs/roadmap/`: the external review, a verified register of 422 improvement items (`REGISTER.md`), and design notes. `npm run roadmap:check` keeps the register consistent.

### Changed

- The Docker image now includes the PostgreSQL 17 client tools (`pg_dump`, `pg_restore`). The compose file adds a `backups-data` volume.

## [0.10.0] - 2026-11-23

### Added

- **Login providers**: Apple, Microsoft (`azure`), GitLab (including self-hosted), Discord, Slack and LinkedIn, alongside GitHub and Google. Supabase's names (`slack_oidc`, `linkedin_oidc`) work too.
- **Any OpenID Connect provider** (Keycloak, Okta, Auth0, Zitadel, Authentik…) through discovery: `AUTH_OIDC_PROVIDERS` and `AUTH_OIDC_<NAME>_*`.
- **Native sign-in with an ID token** (`signInWithIdToken`, `grant_type=id_token`) for Sign in with Apple on iOS, Google on Android or One Tap, and every OpenID Connect provider. Extra app client ids with `AUTH_<PROVIDER>_EXTRA_CLIENT_IDS`.
- Sign in with Apple's client secret is generated and renewed automatically from the signing key, and the first-time name Apple sends is saved.

### Security

- OpenID Connect identities come only from signed ID tokens: checked against the provider's published keys (asymmetric algorithms only), issuer, audience, `azp` and expiry, and bound to each sign-in by a random nonce.
- ID tokens used for native sign-in work once; replays and rejected tokens raise Sentinel events (category `oidc`) with threat-report advice.
- Microsoft work and school emails are trusted for account linking only when the `xms_edov` claim says the domain owner verified them (protection against "nOAuth" account takeover), and multi-tenant tokens must come from the user's own tenant.

## [0.9.0] - 2026-11-23

### Added

- **Phone sign-in**: SMS codes (`signInWithOtp({ phone })`, `verifyOtp({ type: 'sms' })`), phone + password sign-up and sign-in, and phone number changes confirmed by SMS. Senders: Twilio, Vonage, or your own service through a signed webhook. Access tokens carry a `phone` claim.
- **Passkeys** (WebAuthn): register, list, rename and remove passkeys, and sign in with them (`signInWithPasskey()`), which gives an `aal2` session. Anonymous users who add a passkey become permanent users (passwordless sign-up). Runtimes without `navigator.credentials` can plug in their own passkey module.
- `GET /auth/v1/settings` lists the enabled sign-in methods (Supabase-compatible).
- Studio shows phone numbers and passkeys, creates phone users, and lets admins remove lost passkeys.

### Security

- **SMS-pumping (toll fraud) protection**: optional country allow-list; per-number, per-IP and global hourly limits; detection of requests to ranges of consecutive numbers, even when spread over many IPs; Sentinel `sms_pumping` events, threat-report advice and posture checks. Phone numbers in the SMS log are hashed.
- Passkeys are checked for origin and domain (phishing resistance), require user verification, use single-use challenges, and detect cloned authenticators by their signature counter. Changing passkeys on an account that has a passkey or MFA needs an `aal2` session, and the owner is emailed when a passkey is added.

## [0.8.0] - 2026-11-23

### Added

- **Warm instances** for Edge Functions (`warm_instances`, 0–10): processes are pre-started with the code loaded, cutting start-up from about 34 ms to 9 ms in our benchmark. Each process still serves exactly one request. Controlled by `FUNCTIONS_MAX_WARM` and `FUNCTIONS_WARM_IDLE_SECONDS`.
- **Streaming responses**: function output reaches the caller chunk by chunk (Server-Sent Events, progress, AI-style text). Response bodies can be up to 50 MB, and `timeout_ms` can be up to 150 s. The Studio test panel shows output as it streams.
- **Scheduled runs**: cron schedules per function (`/admin/v1/functions/{name}/schedules`), with run now, pause and last status. Each run is claimed in the database so exactly one server runs it, and missed runs happen once. Studio has a Schedules section, and logs mark scheduled runs.

### Security

- Warm processes are single-use, so no state can pass between requests or users. Tests check that module state never carries over and that a warm process can't read the request meant for it ahead of time.
- `x-bauta-*` request headers from callers are dropped, so functions can trust `x-bauta-schedule`.
- Redeploys and secret changes discard warm processes holding old code or old secret values.

## [0.7.0] - 2026-11-23

### Added

- **Image transformations**: `/storage/v1/render/image/{public,authenticated,sign}/...` with `width`, `height`, `resize`, `quality` and `format` (WebP, AVIF, JPEG, PNG). Results are cached on disk with ETags. Signed URLs can carry transforms. Client support: `getPublicUrl`, `download` and `createSignedUrl` accept `{ transform }`. Studio file browser has image previews.

### Security

- Sources are checked by file signature before any decoder runs (JPEG, PNG, GIF, WebP and AVIF only; no SVG, HEIC or TIFF).
- Decoding happens in separate worker processes that are respawned after a crash or timeout, so a malicious image can't take down the API.
- Decompression-bomb limits, input size limits and bounded parameters (so the cache can't be flooded with variants).
- EXIF metadata, including GPS location, is stripped from every output.
- Uses sharp 0.35.5 / libvips 8.18.7. Earlier sharp versions bundle libvips, libheif and librsvg with known CVEs.

## [0.6.0] - 2026-11-23

### Added

- **Edge Functions**: Supabase-compatible `Deno.serve` functions at `/functions/v1/<name>`, deployed from Studio or the admin API, invoked with `bauta.functions.invoke()`.
  - Each request runs in a fresh Deno process with no file, environment, subprocess, FFI, listen or direct network permissions.
  - Outbound `fetch` goes through an egress gateway with SSRF protection (including at connection time), per-function `allowed_hosts`, credential-safe redirects and size caps. Every outbound call is logged, and blocked ones raise Sentinel events.
  - Dependencies are fetched only at deploy time, from npm and allowed registries.
  - Time and memory limits, a concurrency cap, encrypted write-only secrets, an opt-in service key, and invocation logs with console output.
- Studio **Edge Functions** page: editor, deploy, test console, auto-refreshing logs, secrets.

### Changed

- The Docker image is now based on Debian slim (`node:22-bookworm-slim`), because the Deno runtime needs glibc. Compose adds a `functions-data` volume.

## [0.5.0] - 2026-11-23

### Added

- **Studio**, the built-in admin dashboard at `/studio`:
  - overview
  - table editor (browse, filter, sort, insert, edit, delete; structure; RLS and realtime toggles; policies; new tables with RLS on by default)
  - SQL editor (results, error line numbers, read-only mode, snippets, history)
  - authentication (users, invites, bans, metadata, recovery links, MFA factor removal)
  - storage (buckets, folders, upload, download, delete)
  - webhooks (create, secret rotation, deliveries, retry)
  - security center (threat report, posture audit, blocks, rules, firewall tester)
  - audit log; API & keys
- Admin API behind Studio: `/admin/v1/overview`, `/admin/v1/schema`, `/admin/v1/sql`, `/admin/v1/keys`.
- Studio browser tests (Playwright, Chromium) in CI. They fail on any console error, CSP violation or injected dialog.

### Security

- Studio is served with a strict Content-Security-Policy (no inline script, no eval, no framing), never builds HTML from strings (enforced by lint rules and browser tests), keeps the key in tab session storage only, and is off by default in production (`STUDIO_ENABLED`).
- The SQL endpoint is audited per query, has a 30s timeout and a row cap. Read-only mode can't be escaped with `COMMIT` or `SET`.
- The WAF's body-inspection exemption for admin endpoints now requires a verified service-role key.

### Fixed

- Writing a generated or identity column now returns 400 instead of 500.

## [0.4.0] - 2026-11-23

Closes most of the feature gap with Supabase. See `docs/supabase-comparison.md`.

### Added

- **Resource embedding** in the REST API through foreign keys (many-to-one, one-to-many, many-to-many), nested, with `!inner`, hints, embedded filters/order/limit, and in mutation responses; RLS applies inside embeds. **JSON paths** and safe casts in select, filters and ordering.
- **Auth email flows:** confirmation, password recovery, magic links and 6-digit codes, invites, email change, resend, `admin/generate_link`; SMTP mailer. Redirect allow-list; tokens hashed, single-use, expiring and rate-limited.
- **Anonymous sign-in** and conversion to permanent accounts; **session listing and revocation**; `logout?scope=others`.
- **TOTP multi-factor authentication** with `aal`/`amr` claims and `auth.aal()` for RLS; secrets encrypted at rest; replay protection.
- **OAuth sign-in** with GitHub and Google (implicit and PKCE flows), identities, and a guard against account takeover through pre-registered emails.
- **Custom access token hook** (SQL function) that can add, but not escalate, claims.
- **Realtime Broadcast and Presence**, multi-instance through NOTIFY, private channels authorized by RLS on `realtime.messages`, `realtime.send()` from SQL, HTTP broadcast API.
- **Storage:** move, copy, object info, signed upload URLs, bucket updates, per-object Cache-Control, `?download=`.
- **Database webhooks** with HMAC signatures, retries with backoff, dead-lettering, delivery history and SSRF protection (connection-time DNS checks).
- **TypeScript type generation** (`/rest/v1/_types`, `npm run gen:types`).
- Client: typed `createClient<Database>()`, all new auth flows (OTP, OAuth with PKCE, MFA, sessions, admin), channels with presence, new storage operations.

### Changed

- `auth.signUp` in the client now resolves to `{ user, session }` (session is `null` while email confirmation is pending).
- Users may have no password (magic link, OAuth, invites) or no email (anonymous).

### Fixed

- The signup response could be sent before its transaction committed, so an immediate sign-in might not find the new user.

## [0.3.0] - 2026-11-23

### Added

- `@bauta/client`: an official, dependency-free TypeScript client covering auth (with automatic token refresh and persistence), a chainable query builder, RPC, storage and realtime (with reconnection).
- OpenAPI 3.1 document at `GET /openapi.json`. A test fails if any route is undocumented.
- Append-only admin audit log (`bauta.audit_log`, `GET /sentinel/v1/audit-log`) recording user, bucket, block, rule and feed changes, with actor, IP and request id.
- Standard `RateLimit-Limit`, `RateLimit-Remaining` and `RateLimit-Reset` headers on every response.
- Type checking now covers tests, scripts and the client, not only server code.

### Changed

- `Retry-After` reports the real time until the rate-limit window resets, instead of a fixed 60 seconds.
- Dependabot no longer proposes TypeScript major upgrades until typescript-eslint supports them.

### Fixed

- Upserts on a table's primary key (`Prefer: resolution=merge-duplicates` without `on_conflict`) returned 500, because primary-key columns were loaded as a string instead of an array.

## [0.2.0] - 2026-11-23

### Added

- Versioned migrations with checksums, an advisory lock, per-migration transactions and support for project migrations (`MIGRATIONS_DIR`).
- `scripts/bootstrap-roles.sql` for running as a non-superuser database owner.
- Configuration validation that reports every problem at once, with stricter rules when `NODE_ENV=production`.
- `/health/live`, `/health/ready` and Prometheus `/metrics`.
- Request IDs (`X-Request-Id`), propagated into logs and error bodies.
- Configurable CORS allow-list (`CORS_ORIGINS`).
- Graceful shutdown with a timeout (`SHUTDOWN_TIMEOUT`).
- Unit tests for the rule engine, including an attack sample per rule and a benign false-positive corpus.
- Documentation: architecture, API reference, configuration, deployment and security model.
- Project governance: security policy, contributing guide, code of conduct, issue and PR templates, Dependabot, CodeQL and a release workflow.

### Changed

- Credentials in URLs (`apikey`, `access_token`, `token`) and auth headers are redacted from logs.
- Error responses now include `request_id`.
- The realtime listener reconnects with exponential backoff.
- Public storage objects are served with cache headers; everything else is `no-store`.

## [0.1.0] - 2026-11-23

### Added

- Auto-generated REST API, auth, realtime, storage and the Sentinel security layer.

[Unreleased]: ../../compare/v0.10.0...HEAD
[0.10.0]: ../../compare/v0.9.0...v0.10.0
[0.9.0]: ../../compare/v0.8.0...v0.9.0
[0.8.0]: ../../compare/v0.7.0...v0.8.0
[0.7.0]: ../../compare/v0.6.0...v0.7.0
[0.6.0]: ../../compare/v0.5.0...v0.6.0
[0.5.0]: ../../compare/v0.4.0...v0.5.0
[0.4.0]: ../../compare/v0.3.0...v0.4.0
[0.3.0]: ../../compare/v0.2.0...v0.3.0
[0.2.0]: ../../compare/v0.1.0...v0.2.0
[0.1.0]: ../../releases/tag/v0.1.0
