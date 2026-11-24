# Before Stripe is fully configured

Everything that must be complete before Stripe takes payments. The pricing page (`/pricing`)
publishes the full commercial catalogue from the owner's specification (`docs/commercial/STRATEGY.md`);
each item below is something that page offers and the product or business doesn't deliver yet, or
something Stripe itself requires. Internal: `docs/roadmap/` is not published.

Work through the sections in order: later ones depend on earlier ones. Mark items done here as
they land. What returns to the website after Stripe is in `AFTER-STRIPE.md`.

Status: ⬜ not started · 🟨 partly built · ✅ done

## 1. Business and legal (owner)

| #   | Item                                                                                                                                            | Why                                                                              | Status                             |
| --- | ----------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------- | ---------------------------------- |
| B1  | Wankong LLC's registered address, state or country of organisation, registration number                                                         | Licence, terms and Stripe account                                                | ⬜ (legal name given: Wankong LLC) |
| B2  | Governing law and courts for the licence and terms                                                                                              | Licence draft clause 14.1                                                        | ⬜                                 |
| B3  | Written assignment of the code from its individual author to Wankong LLC                                                                        | Ownership (`docs/licensing/COPYRIGHT_PROVENANCE.md`)                             | ⬜                                 |
| B4  | Counsel's review of the licence agreement and Cloud terms                                                                                       | Licence draft                                                                    | ⬜                                 |
| B5  | The licence switch commit: proprietary `LICENSE`, `NOTICE`, third-party notices, package metadata, Docker label, README; footer "© Wankong LLC" | `docs/licensing/LICENCE_TRANSITION_PLAN.md` §3                                   | ⬜                                 |
| B6  | Terms of service, privacy policy, refund and cancellation policy, published on the website                                                      | Stripe requires them; customers agree at checkout                                | ⬜                                 |
| B7  | Business contact and support addresses, shown on the website                                                                                    | Stripe requires contact details; Support and Enterprise sales need a destination | ⬜                                 |
| B8  | Sales-tax / VAT approach (Stripe Tax or otherwise)                                                                                              | Prices are quoted excluding taxes                                                | ⬜                                 |
| B9  | GitHub billing fixed so CI runs on the private repository                                                                                       | Every change to billing code must pass CI                                        | ⬜                                 |

## 2. Catalogue decisions (owner)

| #   | Item                                                                                                                                                                                                                                                                                            | Status                            |
| --- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------- |
| C1  | Scale allowances (database, files, egress, MAU, realtime, edge invocations), between Pro and Business                                                                                                                                                                                           | ⬜                                |
| C2  | Developer MAU (25,000) below Free (50,000): raise Developer or lower Free                                                                                                                                                                                                                       | ⬜                                |
| C3  | Log ingestion and log query allowances for Developer, Pro, Scale and Business (Free: 1 GB and 100 GB)                                                                                                                                                                                           | ⬜                                |
| C4  | Compute, connections, execution time and backup retention per Cloud plan                                                                                                                                                                                                                        | ⬜                                |
| C5  | Published overage rates per resource                                                                                                                                                                                                                                                            | ⬜                                |
| C6  | Support commitments per plan (response times, channels, hours) and Enterprise SLAs                                                                                                                                                                                                              | ⬜                                |
| C7  | Validate each published service price against its delivery cost (installation $499, migration from $750, managed upgrades $99/month, monitoring $149/month, extra deployment $49/month, premium support $199/month, training $500/session); scopes are defined in `docs/commercial/STRATEGY.md` | 🟨 (scopes defined and published) |
| C8  | What "Basic" vs "Advanced" means for Studio, Sentinel and observability on each plan                                                                                                                                                                                                            | ⬜                                |

## 3. Licensing and self-hosted delivery

| #   | Item                                                                                                                                         | Pricing page promise                             | Status                                           |
| --- | -------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------ | ------------------------------------------------ |
| L1  | Signed licence files (Ed25519), verified locally at start-up and daily                                                                       | Licence activation                               | ⬜                                               |
| L2  | Installation identity, activation, renewal, expiry with a grace period, offline activation, transfer and deactivation, licence audit history | Licence activation; "your backend keeps running" | ⬜                                               |
| L3  | Entitlements enforced server-side: production installations, projects, Studio members, features                                              | Plan limits                                      | ⬜                                               |
| L4  | Licence issuer for Wankong LLC (signing key in a KMS or offline), linked to Stripe subscriptions                                             | Checkout → licence                               | ⬜                                               |
| L5  | Private container registry, or per-licence downloads, for the installation package                                                           | "Installation packages"                          | ⬜                                               |
| L6  | `stopalava upgrade` verifies signed images (release attestations exist, never run yet)                                                       | "Signed updates"                                 | 🟨                                               |
| L7  | Licence status, installation identity, host CPU, memory and disk in Studio                                                                   | Self-hosted dashboard                            | 🟨 (health, backups, Sentinel and version exist) |
| L8  | Public way to install: quick start and docs updated from `git clone` to the licensed install                                                 | "Get started" buttons                            | ⬜                                               |
| L9  | Public SDK distribution (registries or a public SDK repository)                                                                              | "API and SDK access"                             | ⬜                                               |

## 4. Platform capabilities named on the pricing page

| #   | Item                                                                          | Plans that name it                                            | Status                                                 |
| --- | ----------------------------------------------------------------------------- | ------------------------------------------------------------- | ------------------------------------------------------ |
| P1  | Multi-project hosting: several projects per installation                      | Self-Hosted Professional (5), Business (20); every Cloud plan | ⬜ (one installation serves one project)               |
| P2  | Organisations, organisation and project RBAC, team management across projects | Cloud Business, Self-Hosted Business, Enterprise              | 🟨 (members, roles and tokens per installation)        |
| P3  | Enterprise SSO (SAML / OIDC for Studio) and enterprise identity management    | Enterprise Cloud, Enterprise                                  | ⬜                                                     |
| P4  | Plan tiers for Sentinel ("basic", "advanced policies", "advanced controls")   | All plans                                                     | 🟨 (one full Sentinel today)                           |
| P5  | Extended audit retention and advanced audit controls                          | Cloud Business, Self-Hosted Business, Enterprise              | 🟨 (audit log and retention settings exist)            |
| P6  | Storage lifecycle management                                                  | Cloud Pro                                                     | 🟨 (retention and versions exist; lifecycle rules not) |
| P7  | Performance insights, usage and cost intelligence                             | Cloud Scale, Business                                         | 🟨 (performance advisor and usage report exist)        |
| P8  | Multi-instance deployments and high-availability tooling                      | Self-Hosted Business, Enterprise                              | 🟨 (scale-out with shared state documented)            |
| P9  | Disaster-recovery options and advanced backup policies                        | Cloud Business, Enterprise                                    | 🟨 (PITR, off-site copies, restore tests exist)        |
| P10 | Compliance evidence pack                                                      | Enterprise                                                    | ⬜                                                     |
| P11 | Centralised monitoring across installations                                   | Enterprise                                                    | ⬜                                                     |
| P12 | Private networking and dedicated infrastructure                               | Enterprise Cloud                                              | ⬜                                                     |

## 5. Billing, metering and usage (Cloud)

| #   | Item                                                                                                                                                                | Status                                                                                                                    |
| --- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------- |
| M1  | Billing data model: organisations, subscriptions, plans and plan versions, entitlements, invoices, payments, billing periods                                        | ⬜                                                                                                                        |
| M2  | Entitlement engine (server-side authority for plan limits and features)                                                                                             | ⬜                                                                                                                        |
| M3  | Billing-grade usage events: idempotent, deduplicated, attributed to organisation and project, excluding retries and internal activity                               | 🟨 (`/admin/v1/usage` reports requests, transfer, MAU, database size, files, function and webhook counts, realtime peaks) |
| M4  | Metering for the allowances on the page: database and file storage, egress, MAU, realtime messages, edge invocations, logs, backups, Sentinel volume                | 🟨                                                                                                                        |
| M5  | Usage dashboard against allowances: bars, healthy / approaching / exceeded states with text, history by day, project and service, estimated charges                 | 🟨 (usage page exists without allowances)                                                                                 |
| M6  | Alerts at 50%, 80%, 90%, 100% and on overage or unusual spikes, with preferences                                                                                    | 🟨 (alert rules and channels exist)                                                                                       |
| M7  | Overage choices: automatic overage, spending cap, hard limit, with safe behaviour at limits (no deletion, Sentinel stays on)                                        | ⬜                                                                                                                        |
| M8  | Stripe integration: products and prices generated from the catalogue, Checkout, subscriptions, webhooks, customer portal, invoices, metered usage reporting         | ⬜                                                                                                                        |
| M9  | Versioned price catalogue as one source (today `scripts/site-pages.mjs`), shared by the website, Stripe and the entitlement engine; grandfathering on price changes | ⬜                                                                                                                        |

## 6. Stopalava Cloud operations

| #   | Item                                                                                            | Status                                   |
| --- | ----------------------------------------------------------------------------------------------- | ---------------------------------------- |
| O1  | Hosting infrastructure, regions and provider choice                                             | ⬜                                       |
| O2  | Project provisioning (database, storage, functions per project) on shared and dedicated compute | ⬜                                       |
| O3  | Sign-up, organisations and project creation for Cloud customers                                 | ⬜                                       |
| O4  | Backups, monitoring, upgrades and incident response operated by us; status page                 | 🟨 (per-installation status page exists) |
| O5  | Data processing agreement and subprocessors list                                                | ⬜                                       |

## 7. Support and services

| #   | Item                                                                                                                                                                                                                                                                                           | Status                                                 |
| --- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------ |
| S1  | Support desk (email and ticketing), with response-time tracking per plan                                                                                                                                                                                                                       | ⬜                                                     |
| S2  | 24/7 on-call for Enterprise outages with a one-hour response                                                                                                                                                                                                                                   | ⬜                                                     |
| S3  | Runbooks and scopes for installation, migration (including from Supabase), managed upgrades, monitoring and training                                                                                                                                                                           | 🟨 (migration tooling and the compatibility lab exist) |
| S4  | Professional Services module in the back office: choose a service, record its measured requirements, apply package pricing, add approved extra work, estimate delivery cost and margin, generate the quotation, record approval, convert to an invoice (Stripe), track delivery and acceptance | ⬜                                                     |
| S5  | Intake forms that capture each service's measurements (servers, installations, environments, domains, storage, backup destinations; for migrations: source type, size, databases, objects, files, transformations, downtime, verification)                                                     | ⬜                                                     |

## 8. Wire the website (last)

| #   | Item                                                                                                 | Status |
| --- | ---------------------------------------------------------------------------------------------------- | ------ |
| W1  | Pricing buttons: "Get started" → Stripe Checkout per plan; "Plan your deployment" → sales contact    | ⬜     |
| W2  | Everything in `AFTER-STRIPE.md` (Support, Licensing, Roadmap, GitHub/SDK links, footer licence line) | ⬜     |
