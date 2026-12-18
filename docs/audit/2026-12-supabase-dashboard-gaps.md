# Supabase dashboard gap analysis (December 2026)

We compared every clickable item in an empty Supabase dashboard (604 items, taken from Supabase Studio's open-source code, commit `ac671e0`, 17 December 2026) with what Bauta offers today. An item counts as **Done** only when it can be reached in Bauta Studio and the feature behind it works.

| Area                                                                           |   Items |    Done | Partial | Missing | Cloud-only |
| ------------------------------------------------------------------------------ | ------: | ------: | ------: | ------: | ---------: |
| Table Editor, SQL Editor, Database                                             |     105 |      50 |      31 |      24 |          0 |
| Authentication, Storage, Edge Functions, Realtime                              |     123 |      26 |      49 |      45 |          3 |
| Advisors, Issues, Observability, Reports, Logs                                 |     163 |      59 |      48 |      36 |         20 |
| Integrations, API, Branches, Settings, Organization, Account, Sign-in, Connect |     213 |      44 |      69 |      69 |         31 |
| **Total**                                                                      | **604** | **179** | **197** | **174** |     **54** |

"Cloud-only" items only make sense for a hosted, multi-customer service (billing, plans, compute sizes, regions). Where a self-hosted equivalent is useful (for example read-only mode in place of "Pause project"), it is in the build plan.

## The main causes

1. **Settings live in environment variables.** Most Authentication, Storage, Realtime and Data API settings are read once from the environment. Studio can show them but not change them. This alone makes about 70 items Partial.
2. **Catalogues are thin.** One function template (Supabase has 11), five SQL snippets (Supabase has about 30 templates and quickstarts), 14 Connect targets (Supabase has about 35) and 3 named MCP clients (Supabase has 19).
3. **Checks are spread out.** Database advice, Sentinel posture and health advice live on three pages with different levels, and about 20 of Supabase's security and performance checks are absent.
4. **Whole features are missing.** These include: foreign data wrappers, SQL cron jobs, the OAuth server, SAML, vector and analytics buckets, Postgres server logs, querying logs with SQL, custom reports, pipelines and read replicas.

## Build plan

| Batch | Scope                                                                                                                                                                                                                                  | Items |
| ----- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----: |
| 1     | Catalogues: SQL templates and quickstarts, Edge Function templates, Connect targets, MCP clients, connection methods                                                                                                                   |  ~110 |
| 2     | Runtime settings store, plus Studio settings pages for Authentication (providers, URLs, SMTP, rate limits, sessions, MFA, protection, hooks), Storage, Realtime, Data API and log retention                                            |   ~70 |
| 3     | One Advisors page with Security, Performance and Health; a rule catalogue with settings; the missing checks; an Issues inbox                                                                                                           |   ~75 |
| 4     | Database depth: policies for any schema, event triggers, column privileges, editing and dropping roles, database settings and password rotation, network restrictions, SQL cron jobs, query performance, replication and large objects |   ~40 |
| 5     | Logs and reports: Postgres server logs, SQL over logs, log templates, time ranges, custom reports, realtime metrics and alerts                                                                                                         |   ~45 |
| 6     | Authentication: 11 more login providers, verification hooks, phone MFA, reauthentication and security emails, leaked-password check, OTP length, OAuth 2.1 server and apps, SAML, Web3 sign-in                                         |   ~45 |
| 7     | API and access: publishable and secret keys, API docs, GraphiQL, audit log search and export, project event webhooks, member password reset, recovery codes and SSO, MCP sign-in for ChatGPT and Claude.ai                             |   ~40 |
| 8     | Platform: vector and analytics buckets, storage signing keys, realtime inspector, WebSocket functions, per-function charts, integrations and foreign data wrappers, pipelines, read replicas, deeper branching, notebooks              |   ~70 |

Progress is recorded in the release notes as each batch lands.

## Recheck after the eight batches (18 December 2026)

All 604 items were classified again against the code (not the docs), with the evidence for each. The full list, one item per line with its verdict, evidence and what is missing, is in [2026-12-supabase-dashboard-recheck.tsv](2026-12-supabase-dashboard-recheck.tsv).

| Area                                                                           | Items |    Done | Partial | Missing | Cloud-only |
| ------------------------------------------------------------------------------ | ----: | ------: | ------: | ------: | ---------: |
| Table Editor, SQL Editor, Database                                             |   105 |      90 |      12 |       3 |          0 |
| Authentication, Storage, Edge Functions, Realtime                              |   123 |     101 |      17 |       2 |          3 |
| Advisors, Issues, Observability, Reports, Logs                                 |   163 |     119 |      24 |       1 |         19 |
| Integrations, API, Branches, Settings, Organization, Account, Sign-in, Connect |   213 |     120 |      59 |       4 |         30 |
| **Total** (before the batches: 179 / 197 / 174 / 54)                           |   604 | **430** | **112** |  **10** |     **52** |

**Batch 9 so far:** themes 1 to 7 are closed. Themes 1 to 3 closed items 1, 3, 6, 48, 111, 266, 271, 272, 274, 279, 285–288, 290–295, 297 and 310; theme 4 closed items 41, 43, 44, 110, 125, 190, 195, 196, 208, 209, 221, 223 and 224, and the TSV now also records items 9, 121, 142, 145, 147, 227 and 228 as Done (the same gaps, closed by themes 1 to 3). Theme 5 (operations settings) closed items 56, 76, 77, 79, 83, 394, 401, 452, 453, 457, 462 and 477; item 479 gained revocation of the legacy secret for user tokens, and 508 and 514 the project name, with what is left noted in the TSV. Items 78, 603 and 604 are closed by theme 8H: a connection pooler built into Bauta itself (transaction and session modes over the Postgres wire protocol, SCRAM, TLS), so no third-party image is needed. Theme 8K deepened item 521 (Access Tokens, already Done) to match an account's token page and go further: masked tokens with the last four characters, a Configure → Review flow, scoped permission groups or full access, a 7-day recommended expiry, custom dates and owner-only never-expiring tokens, rename, regenerate with a grace period, IP allow-lists, and per-token activity. Theme 6 (team access) closed items 491, 495, 496, 497, 501, 508, 514, 515, 522, 523 and 545; item 519 gained profile, email change and theme, and only per-person keyboard shortcuts are left. Theme 7 (docs and logs) closed items 355, 373, 377, 378, 380, 386, 391, 398, 399, 584, 586, 600 and 601. Theme 8 (larger pieces) is under way: so far it closed items 473 (leaked secret keys: marked, raised, alerted and rotated, with a signed secret-scanner endpoint) and 519 (keyboard shortcuts each member turns off or rebinds), and items 417–426 and 428–439: the 22 Supabase Wrappers services are set up from a form each, with the extension and wrapper created on first use, secrets in the vault and tables made from each service's objects; and items 441, 443 and 444: a branch now carries its own Edge Functions, function secrets and settings, which are compared with main, synced and merged with the schema; and item 416: the Stripe Sync Engine keeps Stripe's objects as tables, backfilled from the API and kept current from signed webhooks; and items 455, 464 and 505: a GitHub repository connected in Studio gives each pull request a preview branch with its migrations, deploys migrations when the production branch changes and reports both as commit statuses (GitLab keeps the CLI's CI pipeline); and items 54, 405 and 414: pipelines now also send to an analytics bucket (Iceberg changelog tables, written by Bauta and read by DuckDB, Spark, Trino and PyIceberg) and to BigQuery (a changelog table and a current-state view), with a column mapping and per-table counts and lag; and item 479: the JWT secret can be rotated, with the old secret still verifying during a grace period while `rotate-jwt-secret` re-seals every stored secret (dry run first, refusal when a value opens with neither key). Item 357 is closed by theme 8I: Studio upgrades Postgres to a newer major version by copying roles, the database and every branch database to a new server with the old ones read-only, comparing every table and sequence, with the log streamed into Studio; `bauta pg-upgrade` also runs `pg_upgrade` in place. The totals are now **547 Done, 3 Partial, 2 Missing, 52 Cloud-only**.

What remained after the recheck, grouped:

1. **Closed in batch 9 — defects found by the recheck.** The email templates page names only 5 of the 13 template kinds (the others show blank chips). The Integrations card says pipelines can copy to an analytics bucket, which they can't.
2. **Closed in batch 9 — table editor beyond `public`.** Browsing and editing rows in other schemas, and a column grid (types, defaults, keys, foreign keys) when creating a table.
3. **Closed in batch 9 — advisors and health.** Password length and password policy checks; GraphQL exposure to signed-in users; Postgres patch releases; a finding when a secret key is used from a browser; built-in per-service error-rate and Realtime health rules; Issues filtered by category, with a page per issue.
4. **Closed in batch 9 — Authentication, Storage, Realtime, Functions.** An auth audit trail; per-endpoint auth rate limits; Policies tabs in Storage and Realtime with templates; Realtime private-only, events-per-second and payload-size settings; filterable invocation and log history per function; templates for the MFA and password verification hooks, a WebSocket function, and dbdev.
5. **Operations settings.** A General settings tab (project name, restart); rotating the main database password; enforcing TLS and downloading the CA; a bundled connection pooler; Data API max rows and an off switch; rotating the legacy JWT secret; exporting settings as a file and diffing them; one-click point-in-time restore.
6. **Team access.** Requiring MFA and configuring member SSO in Studio; registering OAuth apps; each member's own audit log and profile; `bauta login`; the audit log as a log drain source; saved assistant chats.
7. **Docs, Connect and logs.** Auth and user-management API docs in Studio; Claude.ai and ChatGPT connector steps; log templates (commits, errors by user, requests by country, storage cache misses); event logs for pipelines and replicas.
8. **Larger pieces, some needing a decision.** Guided setup for 22 third-party wrappers (they need Supabase's `wrappers` extension on the database server); a Stripe sync engine; Iceberg and BigQuery pipeline destinations (new dependencies); branching functions and settings with the database; a GitHub app; a C# client library; Postgres major-version upgrades; the deprecated Twitter and Slack sign-ins (not planned).
