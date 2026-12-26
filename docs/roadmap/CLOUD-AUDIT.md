# Bautabase cloud: repository audit and migration plan

Status: **audit and plan for owner review, December 2026. No code is changed by this document.**
It answers the owner's brief "Superadmin control plane and multi-tenant cloud architecture"
(steps 1 to 7 of its implementation requirements) and refines the approved design in
[CONTROL-PLANE.md](CONTROL-PLANE.md).

## 1. What the current Studio is

| Question                            | Finding                                                                                                                                                                                                                                                                                                 |
| ----------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| What is Studio today?               | The console of **one BautaBase project**. It is served by that project's own server (`src/studio`), signs in that project's own members (`src/admin/members.ts`), and calls that project's `/admin/v1` API (about 210 routes).                                                                          |
| Application shell and routes        | One shell, `studio/app/main.js`: hash routes (`#/tables`, `#/security`…), a rail of workspaces and a context column, all defined in `studio/app/nav.js` as five areas: Project, Build, Develop, Observe, Platform.                                                                                      |
| Who can see what                    | Each page and nav item names a permission (`perm:`). The server enforces the same permission on every `/admin/v1` route (`src/admin/access.ts`). Hiding in Studio is a convenience; the server is the boundary.                                                                                         |
| Is there a separate customer shell? | **No.** There is one Studio. There is no platform-level console either: nothing above a single project.                                                                                                                                                                                                 |
| Is there anything above a project?  | Only the project switcher: a read-only list of sibling projects on the same server (`src/admin/projects.ts`), written by `bauta deploy add-project`. No credentials or permissions cross between projects.                                                                                              |
| Existing commercial pieces          | Signed licence files with entitlements for self-hosted customers (`src/licensing`, plans developer / professional / business / enterprise, feature `advanced_sentinel` and others, `docs/commercial/LICENCE-ISSUING.md`). Proposed cloud prices in `docs/commercial/SPECIFICATION.md` §6.1. No billing. |

So bautabase.no today is one project's Studio, signed in as its owner. It already behaves like a
console for operators, which is why it shows servers, Sentinel and OPALAVA.

## 2. Mapping today's Studio to the three environments

Every workspace in `studio/app/nav.js`, and where it belongs:

| Workspace (nav.js)                                                      | Customer Studio                            | Superadmin Console                | Notes                                                                               |
| ----------------------------------------------------------------------- | ------------------------------------------ | --------------------------------- | ----------------------------------------------------------------------------------- |
| Overview, Connect                                                       | Yes                                        | Per project, read-only            | The Overview's server topology and capacity panels are operator content (see below) |
| Projects                                                                | Yes, rebuilt on the control plane          | All customers' projects           | Today it is a sibling list; it becomes the organisation's projects grid             |
| Database, Table editor, SQL, Notebooks, Branches, Migrations            | Yes                                        | No (support access only, audited) |                                                                                     |
| Database → Read replicas, Failover, Connection pooling, server settings | Plan-dependent, simplified                 | Yes                               | Hosts and replication slots are the operator's                                      |
| Backups and recovery                                                    | Yes, where the plan includes it            | Yes, with policies per region     |                                                                                     |
| Authentication, Storage, Edge Functions, Realtime, Webhooks, Workflows  | Yes                                        | Service-wide health only          |                                                                                     |
| API, Client libraries, CLI, Integrations, Assistant, MCP                | Yes                                        | No                                |                                                                                     |
| Issues, Logs, Advisors, Audit logs                                      | Yes (their project's)                      | Platform-wide                     |                                                                                     |
| Monitoring → Reliability, SLOs                                          | Usage and their project's health           | Yes                               |                                                                                     |
| Compliance                                                              | Their project's records                    | Platform evidence                 |                                                                                     |
| **Infrastructure** (servers, topology, deployments, compute, network)   | **No**                                     | Yes                               | Must leave the customer shell                                                       |
| **Security** (Sentinel, decisions, OPALAVA, privileged access)          | **Only if activated** (security products)  | Yes, cloud-wide                   | Must leave the customer shell by default                                            |
| Usage                                                                   | Yes                                        | Yes, all customers                |                                                                                     |
| Project settings → Project                                              | Yes                                        | Yes                               |                                                                                     |
| Project settings → Organisation, members, licence                       | Members and roles move to the organisation | Licences and plans                | Members become organisation members (control plane)                                 |

## 3. Gaps and security boundaries found

| #   | Finding                                                                                                                                           | Effect today                                                                                                                                                                                                                                                     | Fix (step)                                                                                                        |
| --- | ------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------- |
| G1  | No accounts, organisations, plans or regions above a project.                                                                                     | Customers cannot sign up; projects are made by command.                                                                                                                                                                                                          | Control API (C1)                                                                                                  |
| G2  | No safe way for a web request to create a project.                                                                                                | Only `bauta deploy add-project` on the server.                                                                                                                                                                                                                   | Region agent with a closed, signed job list (C2)                                                                  |
| G3  | ~~The built-in `developer` role includes `security:read`, so every developer member sees Sentinel's pages and threat report.~~                    | **Closed (Dec 2026, owner decision):** Sentinel and OPALAVA have their own permissions, held only by owners, admins and the `security` role.                                                                                                                     | Done; C4 still adds the cloud entitlement gate                                                                    |
| G4  | `security:read` also guards non-Sentinel routes (JWT secret status, diagnostics, settings export, gates).                                         | Gating by permission would break those.                                                                                                                                                                                                                          | Gate by **route group** (Sentinel and OPALAVA routes), not by permission (C4)                                     |
| G5  | Infrastructure pages (servers, topology, capacity, network) show the host.                                                                        | A customer would see the operator's machine.                                                                                                                                                                                                                     | Cloud projects run with an operator flag that turns these routes off server-side (C4)                             |
| G6  | Studio and `/admin/v1` share the project's process and pool with the data API.                                                                    | Acceptable per project; the platform console must not live there.                                                                                                                                                                                                | Superadmin Console on the control API, own address (C5)                                                           |
| G7  | Entitlements exist only as signed licence files for self-hosted installations.                                                                    | No cloud equivalent.                                                                                                                                                                                                                                             | Cloud entitlements signed by the control plane into each project, same format of names (C4)                       |
| G8  | Proposed cloud prices exist (SPECIFICATION §6.1: Free Developer, Developer, Pro, Scale, Business, Enterprise Cloud) but are marked "not final".   | Plan names in the brief (Free, Personal, Professional, Business, Enterprise) differ.                                                                                                                                                                             | Owner decision: which names; C1 seeds only Free until then                                                        |
| G9  | Sentinel and OPALAVA protection must not depend on a purchase.                                                                                    | **Superseded by owner Decision 2 (Dec 2026):** on self-hosted installations without an active licence Sentinel is off; BautaBase's built-in controls (rate limits, sign-in limits, RLS, upload limits) always run. In the Bautabase cloud Sentinel is mandatory. | See docs/licence.md, "Sentinel and the licence"                                                                   |
| G10 | "Data residency" needs every copy of data in the region: database, backups, WAL archive, logs, storage objects, function bundles, email provider. | One region today; backups go where the operator points them.                                                                                                                                                                                                     | Region record lists its backup bucket and processors; a project cannot be created in a region missing one (C2/C7) |

## 4. Target architecture

```
                         Bautabase central control plane (owner)
        Superadmin Console · accounts and organisations · plans and billing ·
        entitlements · provisioning queue · regions · OPALAVA (separate system, signed connector)
                                         │  signed jobs ↓   capacity and status ↑
            ┌────────────────────────────┼────────────────────────────┐
     Germany (open)               Finland (planned)           Netherlands, Norway, Sweden (planned)
     region agents                 region agents               …
     database, API and storage     database, API and storage
     per customer project          per customer project
     Sentinel in front of all      Sentinel in front of all
            └──────────── Customer projects: isolated organisations, databases, keys ───────────┘
```

- **Superadmin Console**: a new console on the control API, at its own address. The navigation in
  the owner's brief (Platform overview, Customer management, Subscriptions and commerce, Cloud
  infrastructure, Regions and data residency, Project provisioning, Services management, Security
  and protection, Operations, Platform administration) is built there. Today's project Studio
  stays as it is for the owner's own projects and for self-hosted customers.
- **Customer Studio**: the same Studio code in a customer mode. The shell gets a second navigation
  set (the brief's Project, Database, Services, Developer tools, Operations, Organisation), the
  organisation's projects page and the New project flow come from the control API, and the
  server refuses what the customer is not entitled to.
- **OPALAVA**: stays a separate system. The cloud is always protected. Company activation of the
  security products is its own entitlement record with terms acceptance.

Shared: the design system (`studio/styles.css`, `dom.js`, the Preact engine) and page components.
Separate: navigation sets, sign-in, sessions, permission checks and addresses.

## 5. Account types

| Type                 | Where it lives                                                     | Can manage security products |
| -------------------- | ------------------------------------------------------------------ | ---------------------------- |
| Personal             | An account with a personal organisation on a personal plan         | No (never shown)             |
| Professional         | Same, on a professional plan                                       | No                           |
| Company              | An organisation of kind `company`, verified by the owner           | Its owners and admins        |
| Enterprise           | A company organisation on an enterprise contract                   | Its owners and admins        |
| Self-hosted customer | A company organisation holding a licence for its own installations | Its owners and admins        |
| Superadmin           | An account flag set only from the server's command line            | Platform-wide                |

A personal organisation cannot become a company by itself: the owner verifies the company first,
so a personal user never gains company administration.

## 6. Migration plan

Nothing is deleted or rewritten. Each step is additive and ships behind its own review.

| Step | What                                                                                                                                                                                                            | Changes for today's users                                | Needs                               |
| ---- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------- | ----------------------------------- |
| C1   | Control API and its database: accounts, organisations (personal or company), members, plans (Free seeded), regions with capacity, projects as desired state, operations, audit, superadmin routes               | None (new service, not deployed by default)              | Approved design                     |
| C2   | Region agent: closed signed job list (create, resize, pause, resume, back up, delete), rollback, capacity reports, data-residency checks per region                                                             | None                                                     | **Security review** (Docker access) |
| C3   | Customer Studio mode: customer navigation, organisation projects grid with region and status, New project with the real region selector                                                                         | None (mode is off unless the project is a cloud project) | C1, C2                              |
| C4   | Entitlements signed into each cloud project; server gates Sentinel/OPALAVA consoles and Infrastructure routes by route group; customer navigation hides them; security-product activation with terms acceptance | None for self-hosted and the owner's projects            | C1                                  |
| C5   | Superadmin Console with the brief's navigation, on the control API                                                                                                                                              | bautabase.no's operator pages gain a home there          | C1 to C4                            |
| C6   | Plans, prices, metering, invoices, OPALAVA billing on its own terms                                                                                                                                             | —                                                        | Stripe, owner's prices              |
| C7   | A second region                                                                                                                                                                                                 | —                                                        | Owner's hosting choice and spend    |

## 7. Decisions for the owner

1. **Plan names**: the brief's Free, Personal, Professional, Business, Enterprise, or
   SPECIFICATION §6.1's Free Developer, Developer, Pro, Scale, Business, Enterprise Cloud.
2. **Where the Superadmin Console lives**: `admin.bautabase.no` (proposed), reachable only with a
   passkey or TOTP.
3. **Company verification**: by hand at first (the owner approves each company), or automatic
   with an organisation number lookup later.
