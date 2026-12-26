# Bautabase cloud: control-plane design (M6.17, for owner review)

Status: **architecture approved; step C1 built (December 2026), see section 10.** Later steps are not built yet. It covers master-mandate item M6.17
(D-1, the control plane), the multi-region architecture (owner decision N4: architecture only)
and the Terraform-shaped API (owner decision N5: design the API, not the provider). Billing is
designed here and built after Stripe (see [AFTER-STRIPE.md](AFTER-STRIPE.md)).

The direction comes from the owner (December 2026): Bautabase is a commercial, centrally run
backend service. The owner runs the cloud; customers subscribe, create backend projects in a
European region they choose, and pay by subscription. OPALAVA and Sentinel are the owner's
security infrastructure and optional commercial security products, not ordinary features.

## 1. What exists today, and what is missing

| Today                                                                                                                     | Missing for a cloud                                                   |
| ------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------- |
| One BautaBase installation is one project: its own PostgreSQL, BautaBase server, secrets and backups (`deploy-projects`). | Customer accounts, organisations and subscriptions above the projects |
| New projects are created by a command on the server (`bauta deploy add-project`); Studio never runs Docker.               | Provisioning from a web request, safely                               |
| Studio shows every page the member's role allows, including Infrastructure, Sentinel and OPALAVA.                         | Feature entitlements per organisation, enforced by the server         |
| One server (Contabo, Germany).                                                                                            | A region registry with real capacity, and a way to add regions        |
| No billing.                                                                                                               | Plans, limits, usage metering and invoices (after Stripe)             |

The per-project isolation stays: every customer project keeps its own database, server, keys and
audit log. The control plane only creates, sizes, pauses and removes them, and keeps the
metadata about who owns what. It never holds a project's data or its secret keys.

## 2. Three environments

### 2.1 Superadmin Console (internal)

The owner's private control centre. Today's bautabase.no Studio becomes this. It manages:

- every customer organisation, account and project;
- subscriptions, plans, usage and billing;
- regions, hosts, capacity and data residency;
- resource limits per plan and per project;
- platform monitoring and incidents;
- OPALAVA (the owner's central security platform) and Sentinel across the cloud;
- platform-wide configuration.

Access: owner accounts only, each with a passkey or TOTP, short sessions, every action in the
signed audit log, and the second-person rule (already built) on destructive actions. It is served
on its own address (for example `admin.bautabase.no`), never on a customer address.

### 2.2 Customer Studio (customer-facing)

The console subscribers use: the same Studio code, signed in as a customer member, with what
their plan and role allow. Customers manage their organisations and projects, the database and
SQL, Authentication, Storage, Edge Functions, Realtime, Webhooks, Integrations, API keys and
connections, and their usage, subscription and invoices.

Customers do **not** see: Infrastructure (servers, hosts, other projects), the platform audit,
OPALAVA, or Sentinel, unless their organisation has activated the security products (2.3).

### 2.3 OPALAVA Security Services (optional products)

OPALAVA and OPALAVA Sentinel as commercial products for qualifying organisations: security
administration, threat intelligence, monitoring, policies and response. An eligible company
administrator activates them in the organisation's settings and accepts the separate OPALAVA
commercial terms. OPALAVA stays a separate system: BautaBase talks to it only through the existing
signed connector (`/admin/v1/opalava`), never by sharing a database or a process.

## 3. Components

```
                      ┌──────────────────────────── Control plane (owner) ───────────────────────────┐
 Superadmin Console → │  Control API   ─ accounts, organisations, plans, entitlements, regions,       │
 Customer Studio    → │                  projects (desired state), usage, audit                       │
 Terraform / CLI    → │  Control DB    ─ metadata only (no customer data, no project secrets)        │
                      │  Job queue     ─ signed provisioning jobs                                     │
                      └──────────────────────────────┬───────────────────────────────────────────────┘
                                                     │ signed jobs out, status and capacity in (mTLS)
                     ┌───────────────────────────────┴───────────────────────────────┐
           Region DE (Nuremberg)                                        Region FI / NL / NO / SE (later)
           ┌───────────────────────────────┐                            ┌─────────────────────────────┐
           │ Region agent (one per host)   │                            │ Region agent ...            │
           │  └ runs: create / resize /    │                            └─────────────────────────────┘
           │    pause / resume / delete    │
           │ Project stacks (per customer) │
           │  PostgreSQL · BautaBase · backups │
           │ Caddy · Sentinel · in-region  │
           │ backup bucket                 │
           └───────────────────────────────┘
```

- **Control API**: a separate service with its own database and its own address. It holds the
  desired state of every project (plan, region, size, status) and turns changes into jobs.
- **Region agent**: one small service per host. It is the only part with Docker access. It
  accepts a closed list of signed jobs (create, resize, pause, resume, back up, delete a
  project), nothing free-form: no shell, no arbitrary compose files, no image names from the
  request. It reports health and free capacity every minute.
- **Project stacks**: exactly what `bauta deploy add-project` makes today, created by the agent
  instead of by hand.

Why a separate agent: a web request must never reach the Docker socket. A stolen customer or even
admin session can at most ask the Control API for an allowed change; the agent checks the job's
signature, its type and its limits before acting. This is the new security boundary D-1 named,
and it needs the owner's review before it is built.

## 4. Customer flow

1. **Sign up**: email and password (or SSO), email verification, two-factor offered. (Identity
   checks beyond email, such as company verification for Enterprise, are a manual step for the
   owner at first.)
2. **Choose a plan**: Free, Personal, Professional, Business or Enterprise. Names, prices and
   limits are the owner's decision; until Stripe is added only Free exists and paid plans are
   assigned by the owner.
3. **Create an organisation**, then a **project**: name, region, database password.
4. **Region**: the selector lists only regions that are open and have capacity for the plan's
   size (4.1).
5. **Provisioning**: the Control API records the project as `creating` and sends one job to an
   agent in that region. The agent creates the stack, waits for `/health`, and reports back. The
   customer sees progress, then the project's URL, keys and Connect page. A failed step rolls
   back (the stack is removed) and the customer sees why.
6. **Start building** in Customer Studio.

### 4.1 Regions

| Region      | Location            | Status at launch |
| ----------- | ------------------- | ---------------- |
| Germany     | Nuremberg (Contabo) | Open             |
| Finland     | to be chosen        | Planned          |
| Netherlands | to be chosen        | Planned          |
| Norway      | to be chosen        | Planned          |
| Sweden      | to be chosen        | Planned          |

The selector is built now with only Germany open. A region is selectable only when it is open
and its agents report capacity: free memory, CPU and disk for the plan's project size, after the
headroom the owner sets. Planned regions show as "coming soon", never as a choice that fails.

Each region is independent (N4, architecture only): its own hosts, its own backup bucket in the
same country, its own health and capacity, its own disaster-recovery plan (a standby in the same
region; a second region only with the customer's consent, since that moves data). Customer data
never leaves its region; the control plane keeps only metadata (names, owners, plan, region,
status, usage counters). If the control plane is down, projects keep serving; only creating and
changing projects waits.

## 5. Entitlements: enforced by the server, not only hidden

Each organisation has a set of entitlements from its plan and its activated products, for
example `projects.max`, `project.size.max`, `backups.pitr`, `branches`, `security.sentinel_console`,
`security.opalava`. The control plane writes them into each project's configuration, signed.

- **The API enforces them.** A project whose organisation lacks `security.sentinel_console`
  answers `403 not_entitled` on the Sentinel and OPALAVA admin routes, whatever its members'
  roles; Studio also hides those pages, but hiding is not the protection.
- **Superadmin is separate.** The owner's view of Sentinel and OPALAVA across the cloud lives in
  the Superadmin Console, never inside a customer project.

### 5.1 Sentinel and OPALAVA

| Capability                       | Bautabase cloud             | Self-hosted BautaBase                              |
| -------------------------------- | --------------------------- | -------------------------------------------------- |
| Cloud protection (Sentinel)      | Always on, run by the owner | (not applicable)                                   |
| OPALAVA central platform         | Run by the owner            | Central service, if licensed                       |
| Sentinel in each deployment      | Always protecting           | Ships with the deployment; runs only when licensed |
| Customer sees Sentinel / OPALAVA | Only after activation       | Depends on licensing                               |
| Company security activation      | Optional, OPALAVA terms     | Optional, OPALAVA terms                            |

**Rule:** protection of the Bautabase cloud never depends on what a customer buys. Sentinel
keeps filtering and blocking in front of every cloud project at all times; what activation
unlocks is the customer's own security console, OPALAVA's services and their response actions.

**Owner decision (self-hosted, December 2026, replaces an earlier one):** on a self-hosted
installation Sentinel requires an active commercial licence. Licensed: Sentinel runs according to
its entitlements. Unlicensed, or past the licence's grace period: Sentinel's enforcement and its
paid functions are off, and administrators are told. BautaBase's ordinary built-in security controls
(sign-in rate limits, password and session rules, row level security, API key checks, the SSRF
guard, upload limits) are never part of Sentinel and always stay on. In the Bautabase cloud,
OPALAVA and Sentinel are mandatory and never depend on a licence.

## 6. Billing (designed now, built after Stripe)

- Plans define limits and prices; usage is metered per project from what BautaBase already counts
  (database size, storage, egress, monthly active users, function invocations, realtime peak).
- Over a limit: the customer is warned at 80% and 100%; on Free the project is paused (as
  Supabase does: "Services restricted"), on paid plans overage is billed or capped by the
  customer's choice.
- OPALAVA products are billed under OPALAVA's terms, as separate line items.
- Stripe holds card details; the control plane keeps only the Stripe customer id.

## 7. The control API (also the Terraform shape, N5)

Resource-oriented and declarative so a Terraform provider can be written on it later without
changes. Every resource has `GET`, `POST`, `PATCH`, `DELETE`, an `id`, and an `etag` for safe
updates; long operations return an operation to poll.

| Resource                      | Fields (main)                                         |
| ----------------------------- | ----------------------------------------------------- |
| `organizations`               | name, plan, billing email, entitlements (read-only)   |
| `organizations/{id}/members`  | email, role                                           |
| `projects`                    | organization, name, region, size, status, url         |
| `projects/{id}/settings`      | the runtime settings Studio already edits             |
| `projects/{id}/api-keys`      | name, kind (publishable or secret); secret shown once |
| `projects/{id}/branches`      | name, from                                            |
| `projects/{id}/backups`       | schedule, retention, point-in-time recovery           |
| `regions` (read-only)         | id, country, status, capacity for each size           |
| `operations/{id}` (read-only) | type, status, error                                   |

Authentication: organisation access tokens with scopes (the access-token model already in BautaBase),
so CI and Terraform never use a person's session.

## 8. Build plan after approval

| Step | What                                                                                                                                                                    | Depends on                       |
| ---- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------- |
| C1   | **Built.** Control API and database: accounts, organisations, members, regions (Germany), projects                                                                      | this design approved             |
| C2   | Region agent with the closed job list; provisioning with rollback; capacity reports (security design: [C2-AGENT-SECURITY.md](C2-AGENT-SECURITY.md), on hold for review) | C1, security review              |
| C3   | Customer Studio home: organisation's projects (grid, status, region), New project with the region selector                                                              | C1, C2                           |
| C4   | Entitlements: signed into each project, enforced on the API, Studio hides what is off; Sentinel and OPALAVA consoles behind them                                        | C1                               |
| C5   | Superadmin Console: organisations, projects, regions and hosts, usage, incidents                                                                                        | C1–C4                            |
| C6   | Plans, metering, limits and invoices                                                                                                                                    | Stripe                           |
| C7   | A second region                                                                                                                                                         | owner's hosting choice and spend |

Steps C2 and C7 change a security boundary or add infrastructure cost, so each needs the owner's
explicit go-ahead (mandate section 13).

## 9. Decisions for the owner

1. Approve this architecture (three environments, separate control API, region agents with a
   closed job list).
2. ~~Self-hosted Sentinel when not activated~~: decided, it needs an active licence; ordinary
   built-in security stays on (5.1).
3. Plan names, limits and prices (until then: Free only, paid plans assigned by hand).
4. The Superadmin Console's address (proposed `admin.bautabase.no`).
5. Which host provider for each future region, when the time comes.

## 10. Step C1 as built

Code: `src/control/` (schema, server, entry point); tests: `test/integration/control.test.ts`.
It ships in the same image as BautaBase but runs as its own process, on its own database and
address. **Nothing is deployed**: running it on bautabase.no is a separate owner decision.

```
node dist/control/main.js                       serve the control API (port 8100, 127.0.0.1)
node dist/control/main.js migrate               create or update the control database
node dist/control/main.js superadmin <email>    make a confirmed account a superadmin (--remove)
node dist/control/main.js mfa-reset <email>     remove an account's second factors (lost device, C2-0)
```

| Setting                                 | Meaning                                                                       |
| --------------------------------------- | ----------------------------------------------------------------------------- |
| `CONTROL_DATABASE_URL`                  | Its own database. Refused if it is the same as `DATABASE_URL`.                |
| `CONTROL_PUBLIC_URL`                    | Public address, used in verification links (proposed `control.bautabase.no`). |
| `CONTROL_PORT`, `CONTROL_HOST`          | Listen address; default `127.0.0.1:8100`, behind Caddy.                       |
| `CONTROL_SMTP_URL`, `CONTROL_MAIL_FROM` | Email for verification links; default writes them to the log.                 |
| `CONTROL_TRUSTED_PROXIES`               | Proxies whose `X-Forwarded-For` is believed (comma-separated).                |
| `CONTROL_SESSION_HOURS`                 | Session lifetime, default 12.                                                 |

**Database** (`control` schema, metadata only; a test checks it has no column for secrets, keys
or database URLs): accounts, one-use tokens and sessions (both stored as SHA-256 hashes), plans
(only `free`: 2 projects, size small), sizes (small, medium, large with their memory), organisations
(plan, activated products, version), memberships (owner, admin, developer, read_only), regions
(Germany open; Finland, Netherlands, Norway, Sweden planned), hosts (capacity reports), projects
(desired state), operations, audit.

**API** (`/v1`, bearer session token; every change is in `control.audit`):

| Route                                                                            | Who                                                                   |
| -------------------------------------------------------------------------------- | --------------------------------------------------------------------- |
| `POST /signup`, `POST /verify`, `POST /sessions`                                 | anyone (rate limited per address and email)                           |
| `GET /me`, `POST /me/verification`, `DELETE /sessions`                           | signed in                                                             |
| `GET /regions`                                                                   | signed in                                                             |
| `GET/POST /organizations`, `GET/PATCH/DELETE /organizations/{id}`                | members; changes owner/admin; delete owner, only without projects     |
| `GET/POST /organizations/{id}/members`, `PATCH/DELETE …/{account}`               | members; changes owner/admin; owners only by owners; last owner stays |
| `GET/POST /projects`, `GET/PATCH/DELETE /projects/{id}`                          | members; create owner/admin; delete owner                             |
| `GET /operations/{id}`                                                           | members                                                               |
| `GET/PATCH /admin/organizations`, `GET/PATCH /admin/regions`, `GET /admin/audit` | superadmins; 404 for everyone else                                    |

Behaviour worth knowing:

- Sign-up answers the same whether or not the address has an account; sign-in answers the same
  for an unknown address and a wrong password, with equal hashing time. Creating anything needs
  a confirmed email.
- Another organisation's ids read as not found, never forbidden.
- Changes take `If-Match` with the `etag` and answer 412 when the resource changed.
- A region is offered only when it is open and a host reported, within five minutes, enough free
  memory for the size after the region's headroom. **No host reports yet** (the agent is C2), so
  today no region is selectable and no project can be created outside tests. This is deliberate:
  nothing pretends to provision.
- Creating a project records it as `queued` with a `pending` create operation; the plan's project
  limit is checked under a lock so two requests cannot pass it together. Deleting a never-built
  project is immediate; any other waits as `deleting` for the agent.
- Customers never see which host runs a project.
- Products a superadmin may activate are a closed list: `security.sentinel_console`,
  `security.opalava`. Plans other than Free and prices come with billing (C6).

Not in C1, and where it goes: two-factor sign-in and password reset (before the console is opened
to customers; required for superadmins before C5), organisation access tokens for CI and
Terraform (C3), emailed invitations for people without an account (C3), the region agent and
signed jobs (C2, needs the owner's security review), signed entitlements in projects (C4).

## 11. Step C2-0 as built: two-factor sign-in

The owner made superadmin two-factor sign-in a release-blocking requirement before C2
([C2-AGENT-SECURITY.md](C2-AGENT-SECURITY.md), decision 7). Code: `src/control/mfa.ts` and the
session checks in `src/control/server.ts`; tests: `test/integration/control.test.ts`.

| Setting                    | Meaning                                                                                 |
| -------------------------- | --------------------------------------------------------------------------------------- |
| `CONTROL_MFA_KEY`          | Required, at least 32 random characters. Seals authenticator seeds (AES-256-GCM).       |
| `CONTROL_WEBAUTHN_RP_ID`   | Passkey relying party; default the host of `CONTROL_PUBLIC_URL`.                        |
| `CONTROL_WEBAUTHN_ORIGINS` | Page origins allowed to use passkeys (comma-separated); default `CONTROL_PUBLIC_URL`'s. |

| Route                                                            | What it does                                                              |
| ---------------------------------------------------------------- | ------------------------------------------------------------------------- |
| `GET /v1/me/mfa`                                                 | What is set up, recovery codes left, the session's level                  |
| `POST /v1/me/mfa/totp`, `POST /v1/me/mfa/totp/confirm`           | Authenticator app (TOTP); the first factor also returns 10 recovery codes |
| `POST /v1/me/mfa/passkeys/options`, `POST /v1/me/mfa/passkeys`   | Add a passkey (WebAuthn, user verification required)                      |
| `DELETE /v1/me/mfa/totp`, `DELETE /v1/me/mfa/passkeys/{id}`      | Remove a factor (fresh proof; a superadmin cannot remove the last one)    |
| `POST /v1/me/mfa/recovery-codes`                                 | New recovery codes (fresh proof); the old ones stop working               |
| `POST /v1/sessions/mfa/passkey-options`, `POST /v1/sessions/mfa` | Prove the second factor: code, recovery code or passkey                   |
| `DELETE /v1/me/sessions`                                         | End every session of the account                                          |
| `DELETE /v1/admin/accounts/{id}/sessions`                        | Superadmin: end another account's sessions (fresh proof)                  |

Behaviour:

- After the password, a session of an account with a second factor is at level 1 and can only
  read `/v1/me`, prove the factor, or sign out. Proving it raises the session to level 2.
- **Superadmins:** no superadmin route answers without a factor set up (`mfa_enrollment_required`)
  or from a level-1 session (`mfa_required`); customers still get 404. A test calls every
  `/v1/admin` route in all three cases, so a new route cannot skip the check.
- **Re-authentication:** changes made by superadmins (organisations, regions, ending sessions),
  removing factors and new recovery codes need a proof from the last five minutes
  (`reauthentication_required`); the same `POST /v1/sessions/mfa` refreshes it.
- A TOTP code works once (a code at or before the last used time step is refused). A recovery
  code works once, in any case or spacing. Passkeys are checked against the configured origins,
  so a look-alike page cannot use them. Five failed tries per account in five minutes, then 429.
- Seeds are sealed, recovery codes and session tokens are hashes, passkeys keep public keys only.
- Every change and every failed try is in `control.audit`; adding or removing a factor, using a
  recovery code and ending all sessions are also emailed to the account.
- **Recovery:** someone who lost every factor and every code is reset on the server with
  `mfa-reset <email>` (audited, ends all sessions). There is no API that removes another
  person's factors or skips them.
