# Commercial strategy: decisions, catalogue and gaps

Internal record of the owner's commercial specification (received 2026-11-24, "Commercial Strategy,
Product Structure, Deployment Models, Licensing and Pricing Specification"). It is not published on
the website. The owner asked for the whole catalogue to be published on `/pricing`; the gaps between what the
page offers and what exists are tracked in `docs/roadmap/BEFORE-STRIPE.md`.

## 1. Decided

| Decision                                                                                                                                      | Status                                                                                                          |
| --------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------- |
| Proprietary commercial software, owned by Wankong LLC                                                                                         | Direction agreed; licence text needs legal review and the transition plan (`docs/licensing/`, licensing branch) |
| One platform, three deployment models: Cloud, Self-Hosted, Enterprise                                                                         | Agreed                                                                                                          |
| Self-hosted customers run Stopalava on infrastructure they choose and pay for                                                                 | Agreed                                                                                                          |
| Self-hosted customers are not charged by Stopalava for their own compute, storage or bandwidth                                                | Agreed (spec §7, §14)                                                                                           |
| Licensing never shuts down a running backend because the licence service is unreachable; no hidden access; no customer data in licence checks | Agreed (spec §5.4, §19)                                                                                         |
| Positioning: "Your backend. Your infrastructure. Your control."                                                                               | Agreed; it is already the homepage headline                                                                     |

## 2. Proposed catalogue

### Self-Hosted (what the website's pricing page shows)

Annual billing is ten times the monthly price (two months free), as the specification sets out.

| Plan         |     Monthly |   Annual | Production installations | Notes                      |
| ------------ | ----------: | -------: | ------------------------ | -------------------------- |
| Developer    |         $49 |     $490 | 1                        |                            |
| Professional |        $149 |   $1,490 | 1                        | Recommended for production |
| Business     |        $399 |   $3,990 | Up to 3                  |                            |
| Enterprise   | From $1,500 | Contract | By contract              |                            |

Development and test installations are free on every plan, so evaluation needs no purchase.

### Cloud (not shown with prices: the service doesn't exist yet)

| Plan             | Monthly | Projects |
| ---------------- | ------: | -------: |
| Free Developer   |      $0 |        1 |
| Developer        |     $19 |        3 |
| Pro              |     $49 |       10 |
| Scale            |    $149 |       25 |
| Business         |    $399 |       50 |
| Enterprise Cloud |  Custom |   Custom |

Proposed allowances (spec §11.1, Free / Developer / Pro / Business): database 500 MB / 2 GB / 10 GB /
50 GB; file storage 1 GB / 10 GB / 50 GB / 250 GB; egress 5 GB / 50 GB / 250 GB / 1 TB; monthly
active users 50,000 / 25,000 / 100,000 / 500,000; realtime messages 100K / 1M / 5M / 20M; edge
invocations 100K / 500K / 2M / 10M.

### Professional services (published on `/pricing`)

Every service has a measurable unit, a defined scope, a deliverable and a charging method. Fixed
prices for standard services, a measured starting price for scoped packages, and a quotation for
complex work; no bare price ranges.

| Service                           | Price          | Unit and measure                                                                | Includes                                                                                                     | Outside the package                                                              |
| --------------------------------- | -------------- | ------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------- |
| Standard self-hosted installation | $499           | One-time; one server, one installation                                          | Ubuntu server, Docker, PostgreSQL, domain and TLS, licence activation, health checks, handover documentation | Additional servers, complex configurations (quoted)                              |
| Database migration                | From $750      | One-time; one source database up to 10 GB                                       | Schema and data migration, one rehearsal, one production migration, integrity verification, report           | Larger or multiple databases, complex transformations, special downtime (quoted) |
| Managed upgrades                  | $99 a month    | Per production installation; one upgrade window a month                         | Compatibility checks, planning, the upgrade, verification, report                                            | Major-version migrations, emergency intervention                                 |
| Dedicated monitoring              | $149 a month   | Per monitored installation; 30-day history                                      | CPU, memory, disk, database health, availability, backup status, alerts                                      | 24/7 human incident response                                                     |
| Additional production deployment  | $49 a month    | Per additional installation                                                     | Licence entitlement, update access, registration                                                             | The customer's infrastructure                                                    |
| Premium technical support         | $199 a month   | Up to 3 support hours a month, business hours, one-business-day response target | Troubleshooting, configuration help, ticket history                                                          | Additional engineering work (approved and priced first)                          |
| Training and onboarding           | $500 a session | Two hours, up to 5 participants, remote                                         | Studio, project configuration, auth and database basics, deployment and security overview, materials         |                                                                                  |
| Enterprise deployment             | Quoted         | Nodes, environments, HA, network and security, integrations, backup and DR      | Agreed architecture, implementation, acceptance report                                                       |                                                                                  |
| Custom integration                | Quoted         | Systems, API and auth requirements, data transformation, acceptance criteria    | Specification, integration, tests, handover                                                                  |                                                                                  |

**Never charged twice.** Software updates and patches, licence activation, documentation, built-in
backups and restore tools, and health and usage metrics in Studio are part of the software. Services
are work Stopalava's engineers perform on top of it: performing upgrades, administering backups,
dedicated monitoring, installation help and training.

**Quotations** follow three steps: the customer describes the need; Stopalava measures it (systems,
data, environments, acceptance criteria); the customer approves a written specification and a fixed
price before work begins.

These prices are proposals to validate against actual delivery costs.

## 3. Inconsistencies to resolve before publishing Cloud

1. **Developer MAU is lower than Free** (25,000 vs 50,000), as the specification notes. Proposal: 100,000
   for Developer, or lower Free to 10,000.
2. **Scale has no allowances** in the quota table; it needs its own column between Pro and Business.
3. **Overage rates, compute, connections, execution time and backup retention** are not set.
4. **"Projects" per self-hosted plan** (Professional "up to 5 projects", Business "up to 20") can't be
   offered yet: one Stopalava installation serves one project (`docs/features.md`, "No multi-project
   hosting"). Until multi-project hosting exists (register ST-ORG-01, ST-ORG-02), self-hosted plans are
   priced by production installation, which is what the pricing page says.
5. **Feature-gated entitlements** ("Advanced Sentinel", "Team RBAC", "Enterprise SSO") would need
   gating that doesn't exist: today every installation runs the complete platform, and SAML SSO is
   not built. The pricing page differentiates self-hosted plans by installations, team size, support
   and terms only.

## 4. What exists today, against the specification

| Specification area                        | Today                                                                                                                                                                                                           | Gap                                                                                                                                                         |
| ----------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Platform components (§3.1)                | PostgreSQL, REST and GraphQL, Auth, RLS, Storage, Realtime, Edge Functions, Webhooks, Sentinel, Studio, SDKs, backups and PITR, observability                                                                   | Licensing subsystem; Deployment Manager UI                                                                                                                  |
| Self-hosted install (§4.2, §18)           | `stopalava deploy init` (Docker Compose, Caddy TLS), `check`/`doctor` diagnostics, `upgrade` with rehearsal and rollback, scheduled encrypted backups, off-site copies                                          | Private registry or download per licence; installation wizard; licence activation                                                                           |
| Signed updates (§5.4, §19)                | Release workflow produces build-provenance attestations (never run yet); Sentinel rule feeds are signed with rollback protection                                                                                | Verify image attestations in `stopalava upgrade`; entitlement-gated updates                                                                                 |
| Licence enforcement (§5.4)                | None                                                                                                                                                                                                            | Signed licence files, installation identity, activation, renewal, grace period, offline activation, transfer, audit history                                 |
| Usage metering (§10)                      | `GET /admin/v1/usage`: requests, data in and out, monthly active and new users, database size, stored files, function invocations and time, webhook deliveries, peak realtime connections; alert rules on usage | Billing-grade, idempotent usage events, per-organisation aggregation, billing periods; log ingestion/query, backup and Sentinel volumes as billable metrics |
| Usage dashboard and alerts (§12)          | Studio Observability shows usage; alert rules and channels exist                                                                                                                                                | Quota bars against plan allowances; 50/80/90/100% alerts; estimated charges                                                                                 |
| Overage, spending caps, hard limits (§13) | Per-bucket and storage quotas; rate limits                                                                                                                                                                      | Plan-level spending caps and enforcement policies                                                                                                           |
| Billing (§17)                             | None                                                                                                                                                                                                            | Organisations, subscriptions, plan versions, entitlement engine, invoices, Stripe                                                                           |
| Organisations and RBAC (§4.3)             | Team members with roles and MFA, scoped access tokens, per installation                                                                                                                                         | Organisations spanning projects (ST-ORG-01..10); enterprise SSO                                                                                             |
| Cloud (§4.1)                              | None                                                                                                                                                                                                            | The whole managed service                                                                                                                                   |
| Self-hosted health dashboard (§14.1)      | Health, metrics, backups, Sentinel and version in Studio; diagnostics                                                                                                                                           | Licence status and installation identity; host CPU, memory and disk                                                                                         |

## 5. Order of work

Following the specification's phases, adjusted to what exists:

1. **Licence switch** (needs Wankong LLC's address and governing law, and counsel's review).
2. **Stripe and the self-hosted commercial path:** checkout for the self-hosted plans, signed licence
   files and activation in the server, private registry delivery, licence status in Studio
   (`docs/roadmap/AFTER-STRIPE.md`).
3. **Entitlement engine and plan catalogue** in the server (server-side, versioned plans).
4. **Organisations and multi-project hosting**, which projects-per-plan and Cloud both depend on.
5. **Cloud:** billing-grade metering, usage dashboard against allowances, alerts, spending caps,
   then the managed service.
6. **Enterprise:** SSO, extended audit, HA and DR tooling, compliance evidence.
