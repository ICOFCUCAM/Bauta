# Studio: enterprise modular console

The owner's brief "BAUTABASE — Enterprise Modular Console Architecture" (2026-12-24) is part of the
master mandate's Studio redesign (phase M4, [MASTER-MANDATE.md](MASTER-MANDATE.md)). This file is
its Phase 1: the audit of what Studio has today, the proposed route map, and what is missing as
opposed to what only needs a better interface. Phases 2–6 (shell, module workspaces, Connect,
Overview, validation) are built from it.

The guiding rule of the brief: one platform, several specialised workspaces, one navigation
system. Nothing is removed, no API changes, and no menu entry points at something that does not
work.

## 1. How Studio is built today

| Part          | Where                                     | What it does                                                                                                                                         |
| ------------- | ----------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------- |
| Router        | `studio/app/main.js` `ROUTES` (73 routes) | Hash addresses (`#/auth/~settings?s=auth.sessions`), each a regular expression, a sidebar id and a page function. Back, forward and deep links work. |
| Sidebar       | `main.js` `NAV_GROUPS`, `shell()`         | Six collapsible groups (M4.1), 38 entries filtered by permission (`api.can`), a collapse toggle, a keyboard drawer under 860 px.                     |
| Project block | `shell()`                                 | Project name and environment (`/admin/v1/overview`), a switcher to the other projects on the server (`/admin/v1/projects`), the branch switcher.     |
| Top bar       | `shell()`                                 | Breadcrumb (`#crumbs`), the command palette (`cmdk.js`: pages, tables, actions), theme switch, documentation link.                                   |
| Strips        | `shell()`                                 | Paused project; working on a branch.                                                                                                                 |
| In-page tabs  | each page                                 | `~tab` addresses: Database 25 tabs, Observability 16, Storage 12, Auth 10, Settings 10, Advisors 5, API 5, Realtime 4, Security 4, Account 4.        |
| Settings      | `pages/settings.js`, `src/settings/*`     | 28 sections from one catalogue, each with its own address (`?s=`), shared by Auth, Storage, Realtime, Database and Project settings.                 |
| Permissions   | `src/admin/access.ts`, `api.can()`        | Every route has a permission, checked by the server; the sidebar hides what the member cannot open. Tests: `access.test.ts`, `platform.test.ts`.     |
| Pages         | `studio/app/pages/*.js` (64 files)        | 43,800 lines of plain JavaScript modules, no build step, type-checked through JSDoc.                                                                 |
| Tests         | `test/e2e/studio.test.ts` and four more   | 72 browser tests: every sidebar link renders without an error card, contrast in both themes, 390 px overflow, keyboard drawer, deep links.           |

## 2. Proposed navigation

**Shape.** A narrow rail on the left lists the modules, grouped into the brief's six areas with a
separator and a small label between groups (icons with names on hover and for screen readers; the
rail can expand to show names). Choosing a module opens its **contextual sidebar**: the module's
name, then its sections in collapsible groups. Pages inside a module keep the sidebar as it is;
switching module swaps it without touching organisation, project, environment or branch. One
navigation definition (`studio/app/nav.js`) feeds the rail, the contextual sidebar, the breadcrumb,
the command palette and the permission filter, so there is no second menu to drift.

**Addresses do not change.** Every route keeps its hash. Contextual entries are links to existing
routes, tabs (`~tab`) or settings sections (`?s=`). Where a brief item has no working feature it is
not shown; it is listed in section 4.

### Rail (global)

| Area            | Module            | Opens                                 | Today                                                            |
| --------------- | ----------------- | ------------------------------------- | ---------------------------------------------------------------- |
| Project         | Overview          | `#/overview`                          | Overview, Topology, Capacity, Health                             |
|                 | Connect           | `#/connect`                           | Connect                                                          |
|                 | Projects          | `#/projects`                          | Projects                                                         |
| Database        | Table editor      | `#/tables`                            | Table editor                                                     |
|                 | SQL editor        | `#/sql`                               | SQL editor, Notebooks                                            |
|                 | Database          | `#/database`                          | 25 Database tabs                                                 |
|                 | Branches          | `#/branches`                          | Branches, merge requests                                         |
|                 | Backups           | `#/backups`                           | Backups, point-in-time recovery                                  |
|                 | Migrations        | `#/migrations`                        | Database → Migrations                                            |
| Services        | Authentication    | `#/auth`                              | Users and 10 Auth pages                                          |
|                 | Storage           | `#/storage`                           | Buckets and 12 Storage pages                                     |
|                 | Edge Functions    | `#/functions`                         | Functions                                                        |
|                 | Webhooks          | `#/webhooks`                          | Webhooks                                                         |
|                 | Realtime          | `#/realtime`                          | Realtime and its 4 tabs                                          |
|                 | Workflows         | `#/workflows`                         | Workflows (kept: not in the brief's list, but a working service) |
| Developer tools | API documentation | `#/api/~docs`                         | API: keys, docs, explorer, GraphQL, events                       |
|                 | Client libraries  | `#/api/~libraries` (new tab, M4.C3)   | Today only inside Connect                                        |
|                 | Integrations      | `#/integrations`                      | Integrations                                                     |
|                 | MCP               | `#/mcp` (also `#/connect?method=mcp`) | Connect → AI agents (MCP)                                        |
|                 | Assistant         | `#/assistant`                         | Assistant                                                        |
|                 | CLI               | `#/cli`                               | CLI (M4.1)                                                       |
| Operations      | Issues            | `#/issues`                            | Issues                                                           |
|                 | Logs              | `#/observability/~logs`               | Observability → Logs, Log queries                                |
|                 | Monitoring        | `#/observability`                     | Observability: reports, alerts, SLOs, errors                     |
|                 | Advisors          | `#/advisors`                          | Advisors                                                         |
|                 | Audit logs        | `#/logs`                              | Audit log                                                        |
|                 | Compliance        | `#/compliance`                        | Compliance (kept)                                                |
| Platform        | Infrastructure    | `#/observability/~infrastructure`     | Servers, Topology                                                |
|                 | Compute           | `#/capacity`                          | Capacity: CPU, memory, disk forecasts                            |
|                 | Network           | `#/settings/~network`                 | Network restrictions                                             |
|                 | Security          | `#/security`                          | Sentinel, Baselines, Decisions, OPALAVA, Privileged access       |
|                 | Usage             | `#/usage`                             | Usage (no billing: section 4)                                    |
|                 | Project settings  | `#/settings`                          | Settings, Organisation, Access, Licence                          |

### Contextual sidebars (the brief's examples, mapped to what exists)

**Authentication**

| Group               | Entry                | Address                                                                          |
| ------------------- | -------------------- | -------------------------------------------------------------------------------- |
| Identity management | Users                | `#/auth`                                                                         |
|                     | Identity providers   | `#/auth/~settings?s=auth.thirdparty`, providers, `#/auth/~sso`                   |
|                     | OAuth applications   | `#/auth/~oauth-apps`                                                             |
|                     | User import          | `#/auth/~import`                                                                 |
| Authentication      | Sign-in methods      | `#/auth/~settings?s=auth.signups`                                                |
|                     | Password policies    | `#/auth/~settings?s=auth.protection` (password rules and leaked-password checks) |
|                     | Sessions             | `#/auth/~settings?s=auth.sessions`                                               |
|                     | Multi-factor         | `#/auth/~settings?s=auth.mfa`                                                    |
|                     | Passkeys             | `#/auth/~settings?s=auth.passkeys`                                               |
|                     | Phone (SMS)          | `#/auth/~settings?s=auth.sms`                                                    |
| Communications      | Email templates      | `#/auth/~templates`                                                              |
|                     | SMTP configuration   | `#/auth/~settings?s=auth.email`                                                  |
| Security            | Rate limits          | `#/auth/~settings?s=auth.ratelimits`                                             |
|                     | Attack protection    | `#/auth/~settings?s=auth.protection`, `#/auth/~security`                         |
|                     | User risk            | `#/auth/~risk`                                                                   |
|                     | Authentication hooks | `#/auth/~hooks`                                                                  |
| Monitoring          | Authentication logs  | `#/observability/~auth`                                                          |
|                     | Audit trail          | `#/auth/~audit`                                                                  |
|                     | Data requests        | `#/auth/~data`                                                                   |

**Database**

| Group       | Entry                                                                  | Address                                              |
| ----------- | ---------------------------------------------------------------------- | ---------------------------------------------------- |
| Overview    | Health and performance                                                 | `#/database/~performance`, `~statistics`, `~storage` |
| Data        | Schemas and visualiser                                                 | `#/database/~schema`                                 |
|             | Tables                                                                 | `#/tables`                                           |
|             | Views, Functions, Triggers, Event triggers, Indexes, Types, Extensions | the Database tabs of the same names                  |
| Development | SQL editor, Notebooks                                                  | `#/sql`, `#/notebooks`                               |
|             | Migrations, Branches                                                   | `#/migrations`, `#/branches`                         |
|             | Explain                                                                | `#/database/~explain`                                |
| Operations  | Connections                                                            | `#/database/~connections`                            |
|             | Connection pooling                                                     | `#/settings/~database?s=database.pooler`             |
|             | Backups and recovery                                                   | `#/backups`                                          |
|             | Replication, Read replicas, Failover, Publications                     | the Database tabs                                    |
|             | Vault, Queues, Cron                                                    | the Database tabs                                    |
|             | Database logs                                                          | `#/observability/~database`                          |
| Security    | Roles                                                                  | `#/database/~roles`                                  |
|             | Row level security                                                     | `#/database/~policies`                               |
|             | Advisor                                                                | `#/database/~advisor`                                |
|             | Settings                                                               | `#/database/~settings`                               |

**Storage:** Buckets (`#/storage`), Vector buckets, Analytics buckets, Policies, Access,
Image presets, Lifecycle, Quarantine, Imports, Downloads, Usage, Logs (`#/storage/~<tab>`), File
limits and upload configuration (`#/settings/~storage`).

**Edge Functions:** Functions (`#/functions`), Secrets (the functions page's Secrets section,
given its own address), Templates (the new-function templates), Invocation logs, Metrics,
Schedules, Versions and Previews (tabs of a function's page with their own addresses, M4.7),
Runtime configuration (the function's settings), Failures (`#/observability/~errors`
filtered to functions).

**Realtime:** Overview, Inspector, Policies, Settings (the four existing tabs) and Realtime
reports (`#/observability/~realtime`). **Webhooks:** Webhooks, deliveries and retry policy on
each hook, event webhooks (`#/api/~events`), webhook reports. **Integrations:** Catalogue,
Wrappers, Pipelines, GitHub, Stripe Sync. **Monitoring:** the Observability tabs. **Security:**
Sentinel overview, Rules, Incidents, Posture history, Baselines, Decisions, OPALAVA, Privileged
access. **Project settings:** the ten Settings tabs, Organisation, Access, Licence, and the
account pages.

### Shared shell, specialised working areas

The owner's rule (2026-12-24): modules must not be identical. They share the shell (header, rail,
contextual sidebar, breadcrumb, a toolbar slot for the module's actions, loading and error
states) and nothing else is forced on them. Each module's working area is built for the job it
does, from what that module already has:

| Module         | Feels like                   | Working area                                                                                                                                                                        |
| -------------- | ---------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Database       | A database management tool   | Object explorer (schema › table, view, function, index) beside the editor; dense grids; SQL, Explain and the plan one key away; the role and branch the work runs as always visible |
| Authentication | An identity directory        | A user directory with search and facets (provider, MFA, status, risk); each user as an identity profile: identities, factors, passkeys, sessions, devices, risk, audit              |
| Storage        | A file operations console    | Bucket tree and file browser with previews, an upload queue with progress, policies, usage and logs scoped to the open bucket                                                       |
| Edge Functions | A deploy and runtime console | Code, versions and previews; a live invocation stream; metrics and failures per function; secrets and schedules beside it                                                           |
| Realtime       | A live traffic inspector     | Channels and presence as they happen, broadcasts both ways, policies tested against a role                                                                                          |
| Monitoring     | An operations console        | One time range for the page, charts with a table view, alerts, SLOs and error groups linked to the logs and traces behind them                                                      |
| Security       | A security operations room   | Findings and incidents as a queue with severity, posture over time, decisions and their evidence                                                                                    |
| Connect        | A guided setup               | Steps, choices and generated files (section 5)                                                                                                                                      |

Shared components (tables, code blocks, copy buttons, charts, forms, empty states) keep the
visual language the same; the layout of each working area does not have to be.

## 3. Global header

| Brief item            | Source today                                                           | Plan                                                                                                                                |
| --------------------- | ---------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------- |
| Identity and logo     | Sidebar top                                                            | Moves to the header                                                                                                                 |
| Organisation selector | `#/organisation` (organisation accounts across this server's projects) | Shows the organisation when one is set up and links to it; no dropdown of invented organisations                                    |
| Project selector      | Sidebar project block, `/admin/v1/projects`                            | Moves to the header unchanged (each project is its own Studio, where you sign in)                                                   |
| Environment selector  | `/admin/v1/overview` `env` (this server's mode)                        | Shows the real environment. Switching between named environments needs M4.6 (below)                                                 |
| Branch selector       | Sidebar branch switcher                                                | Moves to the header unchanged                                                                                                       |
| Command search        | `cmdk.js`                                                              | Stays; fed by the same navigation definition                                                                                        |
| Connection status     | none                                                                   | New: Studio's own link to the server (`/health` every 30 s while visible), up / slow / down                                         |
| Notifications         | none                                                                   | New: open incidents, firing alerts, open issues and Sentinel findings, from existing APIs, each linking to its page; nothing stored |
| Help                  | Documentation link                                                     | Stays, plus the keyboard shortcuts                                                                                                  |
| Profile               | Sidebar account menu                                                   | Moves to the header                                                                                                                 |

**Environments.** BautaBase has no Staging or Development inside one project today: each BautaBase server
runs in one mode, and branches are database copies. M4.6 already plans "named environments over
branches"; it adds `GET /admin/v1/environments` (additive): Production is `main`, and each other
named environment points at a branch of this project or at another project on this server. The
selector lists exactly those. With none defined it shows the current environment and nothing else.

## 4. Missing, as opposed to needing a better interface

Shown nowhere until built; none of these gets a menu entry first.

| Brief item                       | Status                                                                                                                                                                             |
| -------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Billing ("Usage and Billing")    | No billing exists. Usage is shown; billing waits for Stripe (recorded in `AFTER-STRIPE.md`).                                                                                       |
| End-user organisations (Auth)    | BautaBase Auth has no organisations of end users. Not shown.                                                                                                                       |
| Email delivery log               | Mail is sent, with no delivery log of its own. Auth audit and logs show the events. Gap.                                                                                           |
| Database audit (pgaudit)         | No database audit extension today. Studio's audit log covers Studio actions. Gap.                                                                                                  |
| Function "deployments" as a list | Function versions exist and are shown (a function's Versions tab); project deployments are a page (M4.6, done).                                                                    |
| Local development for functions  | `bauta dev` and the CLI page cover it; a functions section links there.                                                                                                            |
| CDN and delivery (Storage)       | Purges and caching headers exist; there is no CDN of BautaBase's own. Labelled as what it is.                                                                                      |
| Compute allocation               | BautaBase does not size servers; Compute shows the servers' real CPU, memory and disk.                                                                                             |
| Environments switch              | Done (M4.6): linked projects labelled with an environment; the header chip becomes a selector. Nothing is promoted between environments; each project keeps its own data and keys. |
| Client libraries page            | Done (M4.C3).                                                                                                                                                                      |
| Connection validation in Connect | Done (M4.C4): checks the URL and key with a real request; database reachability from the server.                                                                                   |

**Generated code under the BautaBase name.** One Connect starter (Refine) installs
`@refinedev/supabase`, Refine's Supabase data provider pointed at BautaBase. The brief forbids Supabase
packages presented as BautaBase's. It stays (it works), and Connect says plainly that it is Refine's
Supabase adapter used through BautaBase's Supabase-compatible API.

## 5. Connect centre (M4.C4)

Five tabs, each a guided flow: method, then choice (framework, language, ORM or connection type),
options, then three output tabs (**Commands**, **Environment**, **Files**) with a copy button on
each block, copy-all, file names, syntax highlighting, a package-manager choice (npm, pnpm, yarn,
bun, where the package installs from the registry; the BautaBase JS client installs from the
repository today, so its command is shown as it is), and a validation step where a real check is
possible.

| Tab       | Built from                                                                                                                                                                                                                         |
| --------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Framework | The existing targets: Next.js App and Pages Router, React (Vite), Create React App, Vue, Nuxt, SvelteKit, Astro, Solid, TanStack Start, React Router / Remix, Refine, Expo, Ionic React and Angular, Flutter, Swift, Kotlin, Unity |
| Server    | Node.js, Python, Flask, ASP.NET Core, .NET, with the public key and service key told apart                                                                                                                                         |
| Direct    | Direct, transaction pooler, session pooler; URI, host, port, database, user, SSL; when to use which; drivers (pg, psycopg, pgx, JDBC, Npgsql, PDO, psql)                                                                           |
| ORM       | Prisma, Drizzle, SQLAlchemy, with migration commands                                                                                                                                                                               |
| MCP       | The existing MCP client configurations, read-only switch, token creation, and the server-side rules: tool permissions come from the token's scopes and `MCP_ALLOW_WRITES`                                                          |

No password or service key is ever written into client-side files; generated client files use the
public (anon) key only, as today.

## 6. Overview control centre (M4.C5, with M4.4)

| Brief group        | Source                                                                                           |
| ------------------ | ------------------------------------------------------------------------------------------------ |
| Project identity   | `/admin/v1/overview` (name, URL, version, environment), the branch, the health score             |
| Infrastructure     | `/admin/v1/observability/infrastructure`, `/admin/v1/capacity`, database size and connections    |
| Service health     | `/admin/v1/health` checks per service (PostgreSQL, Auth, Storage, Functions, Realtime, Webhooks) |
| Developer activity | Recent migrations, deployments (M4.6), GitHub connection, branch activity, error groups          |
| Operational status | Last backup and its restore test, incidents, Sentinel findings, SLO availability                 |

Every figure comes from an endpoint above; a tile whose source is not configured says so.

## 7. Build order and checks

1. **Shell** (M4.C2): `nav.js`, header, rail, contextual sidebar, breadcrumb from the navigation
   definition, route-level loading and error states. The e2e navigation test walks every rail and
   contextual entry.
2. **Workspaces** (M4.C3), one module at a time: Auth, Database, Storage, Functions, Realtime,
   Webhooks, Integrations, Monitoring, Security, Settings.
3. **Connect** (M4.C4). 4. **Overview** (M4.C5). 5. Charts (M4.3), topology (M4.5), deployments and
   environments (M4.6).
4. **Validation** (M4.C6): every route, every navigation entry, module switches, project and
   environment switching, permissions per role, deep links, generated code, copy buttons, 390 px,
   both themes, contrast.

After each step: type check, lint, unit tests, the Studio e2e suite.
