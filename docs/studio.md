# Studio

Studio is Bauta's built-in admin dashboard. Open `http://localhost:8000/studio/` and sign in with your project's `service_role` key (`node dist/keys.js` on the server, or `npm run keys` in a checkout).

![Studio's table editor showing the rows of a tasks table, with filters, row actions and its RLS status](images/studio/table-editor.png)

## Finding your way

- **Sidebar.** Pages are in four groups. Every page keeps its address, so old links and bookmarks still work.
  - **Command:** what is happening now. Overview (the command centre), Topology, Capacity, Issues, Connect, Projects.
  - **Build:** what you make. Table and SQL editors, Notebooks, Database, Authentication, Storage, Edge Functions, Workflows, Realtime, Webhooks, API, Integrations.
  - **Intelligence:** what Bauta sees and advises. Advisors, Assistant, Observability, Sentinel security, Baselines, Security decisions, OPALAVA.
  - **Operations:** how the project is run. Branches, Backup & recovery, Audit log, Project settings, Access, Privileged access, Organisation, Licence, Compliance.
  - Collapse a group by clicking its title, or the whole sidebar into an icon rail.
  - Studio remembers both choices.
  - On a phone, the sidebar is a drawer opened from the top bar.
- **Top bar.** Shows the breadcrumb (server, section, page) and the light/dark switch. Studio follows your system theme until you pick one.
- **Search (Ctrl K or ⌘K).** Jumps to any page or table, or runs an action:
  - a new SQL query;
  - security events;
  - log search;
  - theme;
  - sign out;
  - a "New …" form: table, index, database function, enumerated type, trigger, role, RLS policy, auth user, OAuth app, auth hook, storage bucket, Edge Function, database webhook, event webhook, workflow, organisation project;
  - try an API request, index suggestions, capacity forecasts, topology, behavioural baselines, approvals and break-glass, custom roles, workflow runs.

  Use ↑ ↓ to move and Enter to open.

- **Links to "new" forms.** Each create form has an address you can share or bookmark: `#/tables/~new`, `#/database/~indexes?new=true` (also `~functions`, `~types`, `~triggers`, `~roles`, `~policies`, which takes `&table=schema.name`), `#/auth?new=true` (a new user), `#/auth/~oauth-apps?new=true`, `#/auth/~hooks?new=true` (or `?hook=send_sms` for one hook), `#/storage?new=true` (a bucket), `#/functions?new=true`, `#/webhooks?new=true` (a database webhook) and `#/api/~events?new=true` (an event webhook). The form opens once the page is there, and the flag is dropped from the address so a reload doesn't open it again.
- **Theme.** For team members the light/dark choice is saved on the account (`PUT /admin/v1/me/preferences` with `{"theme": "light" | "dark" | "system"}`) and follows them to any browser; the browser keeps its own copy for the sign-in screen, and with the service key or an access token the choice stays in the browser.

- **Account menu** (bottom of the sidebar). Says how you're signed in and what that allows. When you use the `service_role` key, it says that the key bypasses row level security and suggests a team account or a scoped token. The key itself is never displayed.
- **Sentinel security** has its own dark workspace, so it's always clear when you're looking at security data.

## Table editor

A full-height workspace with a **table explorer** on the left and the selected table on the right.

**Explorer.**

- **Pick a schema.** The schemas the REST API serves come first; any other schema of yours opens too, and so do the platform schemas (`auth`, `storage`, `realtime`, `cron`...), read-only. Bauta's own schemas don't open here; the SQL editor reaches them.
  - Schemas outside the API take the SQL permissions they would take in the SQL editor: `sql:read` to browse, `sql:write` to change rows. Those requests run as the database owner, with reads in a read-only transaction without the vault key.
- Search tables and views, listed separately with row estimates.
- Tables without row level security are flagged.
- Hide the explorer for more room; on a phone, it opens from the table header.

**Table header.**

- The table's schema, kind, RLS and realtime state, columns and primary key.
- Actions: refresh, enable RLS, toggle realtime, drop, and insert a row.

**New table.** A column grid: each column's name, type (with your enums), array, default (suggested by type: identity, `now()`, `gen_random_uuid()`, `auth.uid()`...), primary key, required, unique, and a reference to another table or `auth.users` with what happens on delete. A description, row level security, an owner policy on `user_id` and realtime are options. The SQL updates as you type, and mistakes are explained before anything runs.

**Data grid.**

- _Layout:_ columns are sized for their type and content and never wrap. Drag (or use ← → on) a column edge to resize, and scroll sideways when the table is wider than the screen.
- _Sticky parts:_ the header, the selection column and the primary key stay in place while you scroll.
- _Values_ are rendered by type: numbers right-aligned, booleans, JSON, `NULL`. Primary and foreign keys are marked.
- _Finding rows:_
  - sort by any column;
  - filter by one column with any operator;
  - search all text columns at once;
  - choose which columns to show (remembered per table).
- _Paging:_ choose 25 to 200 rows per page.
- _Selecting:_ select rows (Space on a focused row) to copy them as JSON or delete them together, after confirmation.
- _Conditions:_ combine filters with AND and OR, in groups (for example `status = active AND (plan = pro OR seats > 10)`). They are sent as one PostgREST logic tree.
- _Export:_ download the rows matching the filter as CSV (up to 10,000).
- _Import:_ paste or choose a CSV or TSV file, check the column mapping and a preview, and insert the rows in batches of 500. Rows go through the REST API, so row level security and constraints apply; the import stops at the first failing batch and says how many rows went in.

**Record inspector.** Click a row, or press Enter on it, to open it in a side drawer:

- every field with its type and full value, and pretty-printed JSON;
- a copy button per field, and copy as JSON;
- edit or delete without leaving the table.

A foreign key value links to the referenced row, opened with a filter. When inserting or editing a row, foreign key fields suggest values from the referenced table.

**Tabs.**

| Tab           | Shows                                                                                                                                                                            |
| ------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Data          | The grid above                                                                                                                                                                   |
| Structure     | Columns, types, nullability, defaults and keys; add, edit, rename and drop columns; unique, check and foreign key constraints (every change shown as SQL and risk-checked first) |
| Relationships | Foreign keys from this table and the tables that reference it                                                                                                                    |
| Policies      | RLS policies, with create and delete, and a link to the policy builder                                                                                                           |
| Indexes       | Definition, kind, size and scans                                                                                                                                                 |
| Triggers      | Timing, events, function and state, including Bauta's own                                                                                                                        |

**Your permissions apply.** Everything in the table editor goes through the REST API with your own credential, so it can never do more than that credential allows.

## Pages

| Page               | What you can do                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| ------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Overview**       | The **command centre**: requests, server and client error rates and p95 latency over 24 hours against the 24 hours before, requests per 15 minutes, every part of the installation with its measured status, and resources heading for a limit. Then users, sessions, tables, files and database size; security posture at a glance; auth and email configuration; recent activity from the audit log.                                                                                                                                                                                                                                                                                                                                                                              |
| **Topology**       | A live map of the installation: the API gateway, each service, the pooler, the primary database and read replicas, Redis, the object store, backups, PITR and the off-site copy, Sentinel and OPALAVA, and the servers, each with its status and traffic, linked to its page. See [observability.md](observability.md#topology).                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| **Capacity**       | Where free disk, database connections, database size, stored files, users and realtime connections are heading, each with its history, a 30-day forecast and the days left before a limit. See [observability.md](observability.md#capacity-forecasts)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| **Table editor**   | Browse, filter, sort and page through rows. Insert, edit and delete rows (forms that understand booleans, JSON and arrays). See columns, keys and foreign keys. Enable RLS and realtime, create and delete RLS policies, create tables, drop tables.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| **Assistant**      | AI help grounded in your database: questions, SQL, security review, tested RLS policies, schema design, documentation, performance. Changes come back as proposals you review and run. See [ai.md](ai.md).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| **Connect**        | Connect an app: pick a framework, language or ORM (Next.js, React, Vue, SvelteKit, Node, Flutter, Kotlin, Swift, Python, Prisma, Drizzle, SQLAlchemy) and get the install command, environment variables and code; database connection strings (direct, pooled, SSL) without the password; per-environment setup; instructions for AI coding assistants; MCP setup for AI agents (a read-only token and client configurations); copy all configuration.                                                                                                                                                                                                                                                                                                                             |
| **SQL editor**     | Tabs; saved queries (private or shared with the team, folders, tags, favorites, links); a schema sidebar and autocomplete; searchable history; results as a table, CSV, JSON or a chart; errors that point to the line; warnings before destructive statements; read-only mode; _Explain_. `Ctrl/⌘ + Enter` runs, `Ctrl/⌘ + S` saves.                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| **Notebooks**      | Markdown and SQL cells in one document, each SQL cell keeping its last result; run one or all, read-only unless allowed to write; private or shared; export as Markdown. See [database.md](database.md#notebooks).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| **Database**       | The database advisor (performance, schema, security and configuration findings, with fixes and an hourly autopilot); the schema as a diagram (ERD) and an explorer with relationships both ways and editable descriptions; managers for functions, triggers, indexes, views, types, extensions, roles and grants, and publications; size by table, statistics with vacuum and analyze, connections (cancel, terminate), Explain with a plan tree and insights, migration history with rollback, read replicas (health, lag, read routing), the vault and queues. Every change shows its SQL, is checked for risk and can be previewed on a copy or live (rolled back) before it runs. See [database.md](database.md).                                                               |
| **Branches**       | Every branch with its size and expiry; a page per branch with its changes, what changed on main since, conflicts, the merge migration, connection details, and sync from main, reset, merge and delete; merge requests with Markdown notes. The sidebar's branch switcher moves the SQL editor, Table editor and Database pages onto a branch. See [database.md](database.md#branches).                                                                                                                                                                                                                                                                                                                                                                                             |
| **Authentication** | Search, create (email or phone) and invite users. Ban, unban and delete them, confirm emails, edit metadata, create recovery links, and see sign-in methods. Remove MFA factors and passkeys for users who lost their device. See a user's active sessions (device, IP, last used) and end any of them at once. **Sign-in security:** signing keys (create, activate, revoke), trusted third-party issuers, hooks and CAPTCHA. **Email templates:** edit each auth email with a live preview. **Login providers:** the redirect URI to register and a Test that checks each provider. **Act as user:** see Studio as a user sees it (table editor and storage under their row level security), for up to an hour, read-only unless you allow changes, with a banner while it lasts. |
| **Storage**        | **Buckets:** create and configure them (public, limits, versioning, retention, quotas, encryption, replication, CORS, caching), with usage against quotas. **Browser:** folders, search, type filter, sorting, bulk move/download/delete, resumable uploads with progress for large files, image and video previews, file history (restore or delete versions), and a signed URL generator. **Usage:** requests, bandwidth and growth charts, quotas, top users. **Logs:** every storage request, filtered, exportable. **Lifecycle:** rules with preview. **Access:** the policy debugger. **S3 & delivery:** backend, encryption, CDN and replication status, S3 access keys. **Image presets**, and **Imports** (from Supabase, S3 or URLs). See [storage.md](storage.md).       |
| **Edge Functions** | Create, edit and deploy functions; settings (key required, timeout, memory, warm instances, allowed hosts, service key); a test panel that shows streamed output live; recent invocations with console output and outbound requests; schedules (create, run now, pause, edit, delete); version history with source and rollback; locked dependencies; previews beside production, saved tests and promotion after they pass; encrypted secrets with descriptions, versions (restore an earlier value), per-function scope and last use.                                                                                                                                                                                                                                             |
| **Realtime**       | Connections on this server with their channels, subscriptions and dropped messages (disconnect one); channels with members and presence; a live log of joins, denials, subscriptions, broadcasts and errors; the quotas in force; an **inspector** that joins any channel from the browser as the anon role, a chosen user (a read-only, audited impersonation) or the service role, shows its broadcasts, presence and database changes live, and sends broadcasts and presence of its own                                                                                                                                                                                                                                                                                         |
| **Integrations**   | A catalog of the built-in integrations, and wrappers: connect another database or a CSV file, test it, browse and import its tables, preview rows; and pipelines: copy a publication's tables to another database or a signed HTTP endpoint and stream every change, with status, lag, tables, log, pause, resume and resync. See [integrations.md](integrations.md).                                                                                                                                                                                                                                                                                                                                                                                                               |
| **Webhooks**       | Create webhooks (the signing secret is shown once), enable or disable them, rotate secrets, view the delivery history and retry failed deliveries; edit the retry policy; send a test event; preview the exact payload; replay dead deliveries (and, after a warning, delivered ones)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| **Security**       | Sentinel's threat report, posture audit with fixes, recent attacks, blocked IPs (block and unblock), active rules, a firewall tester for tuning false positives, the security configuration with drift from the approved baseline, and retention of security events and webhook history. **Rules:** stages (observe, enforce, off, roll back), a simulator over recorded traffic, false-positive exceptions and coverage. **Incidents:** evidence, timeline, containment and export. **Posture history:** the score over time and what changed. Mark any event as "not an attack" and export events as CSV.                                                                                                                                                                         |
| **Observability**  | Health score and alerts; the log of every service (filters, live tail, export) with request details and trace waterfalls; dashboards for services and routes (latency percentiles, previous period), auth, database (with the performance advisor), functions, realtime, webhooks and servers; alert rules, channels and incidents; log drains; usage and the support bundle. See [observability.md](observability.md).                                                                                                                                                                                                                                                                                                                                                             |
| **Audit log**      | Every administrative action, including every query run in the SQL editor                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| **API & keys**     | Project URL, anon key, client snippet, TypeScript types download, OpenAPI document. **Try it:** send any REST request (presets for every table and function) as the public with the publishable key, as one of your users (a 15-minute read-only impersonation, audited) or with Studio's own access, and see the status, timing, headers, body and the same request as curl (Studio's own key never appears in it)                                                                                                                                                                                                                                                                                                                                                                 |
| **Compliance**     | Settings → Compliance, for owners and admins: choose a period and generate a signed evidence pack (it downloads at once), see the signing key's fingerprint to give your auditor, replace the key, and download earlier packs with their gates result and audit chain status. See [compliance.md](compliance.md).                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |

**User data requests.** On a user's page in Authentication, **Export data** downloads what Bauta holds about them (JSON, or an archive with their files), and **Erase user** shows a dry run of every change, then asks for their email before erasing. Authentication → **Data requests** maps the columns of your tables that hold a user id and lists past erasures ([details](security.md#user-data-export-and-erasure)).

New tables are created **with row level security enabled** and an owner-only policy by default. Studio always shows the SQL before it runs. Tables without RLS are flagged in red throughout.

![Studio's SQL editor with a query on the projects table and its two result rows](images/studio/sql-editor.png)

![Studio's security center: recent security events, the firewall tester blocking a SQL injection sample, and the Sentinel rules](images/studio/security.png)

## Security

Studio holds the `service_role` key, which bypasses row level security, so it's locked down:

- **Production default:** Studio is **off when `NODE_ENV=production`** unless you set `STUDIO_ENABLED=true`. When you do enable it, keep it behind a VPN, an SSO proxy or an IP allow-list.
- **Strict Content-Security-Policy:** scripts load only from Bauta itself, with no inline code, no `eval`, no third-party connections, and no framing (clickjacking).
- **No HTML from strings:** all data is shown with text nodes. A row containing `<script>` is displayed, never executed. ESLint rules forbid `innerHTML`, `eval` and similar APIs in Studio code, and the browser tests seed such payloads to prove it.
- **Key storage:** the key lives in **tab session storage only**. It's gone when the tab closes and is never written to `localStorage`. Signing out also erases the SQL editor's draft and history.
- **Auditing:** every SQL query and every admin action is recorded in the append-only audit log.
- **WAF exemption:** the firewall skips inspecting SQL in request bodies only for requests that carry a verified `service_role` key. Anyone else's attack payloads are still blocked.

## Admin API

Studio is a thin client over documented endpoints (`/admin/v1/overview`, `/admin/v1/schema`, `/admin/v1/sql`, `/admin/v1/keys`, plus the auth, storage, webhook and Sentinel admin APIs), so anything Studio does can also be scripted. See [api.md](api.md) and `/openapi.json`.

The SQL endpoint runs in a transaction with a 30-second statement timeout and returns at most 1,000 rows per result set. Read-only mode runs exactly one statement in a `READ ONLY` transaction, so a query like `COMMIT; DELETE …` can't escape it.

## Development

Studio is plain JavaScript modules in `studio/app/`, with no build step and no dependencies. They're type-checked by TypeScript through JSDoc (`npm run typecheck`). Browser tests live in `test/e2e/studio.test.ts`:

```bash
npm run test:e2e                                    # needs Chromium (npx playwright install chromium)
STUDIO_SCREENSHOTS=docs/images/studio npm run test:e2e  # also refresh these screenshots
```
