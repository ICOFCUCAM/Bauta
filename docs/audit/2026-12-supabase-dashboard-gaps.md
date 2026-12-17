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
