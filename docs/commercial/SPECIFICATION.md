# STOPALAVA

## Commercial Strategy, Product Structure, Deployment Models, Licensing and Pricing Specification

> Recorded word for word as received from the owner on 2026-11-24. Internal: `docs/commercial/` is
> not published on the website. Where each section lives today (website, roadmap item, or not yet
> built) is mapped in [STRATEGY.md](STRATEGY.md#5-coverage-of-the-specification); the work still to
> do before Stripe is in [../roadmap/BEFORE-STRIPE.md](../roadmap/BEFORE-STRIPE.md). The services
> price ranges in sections 8 and 16 were later replaced by a defined service catalogue (see
> STRATEGY.md, "Professional services").

**Document type:** Product and Commercial Strategy
**Product:** Stopalava Backend Infrastructure Platform
**Status:** Proposed commercial specification for owner approval
**Currency:** USD
**Pricing:** Indicative, excluding applicable taxes

---

# 1. Executive Summary

Stopalava is a proprietary backend infrastructure platform designed to provide developers, businesses and institutions with the backend services required to build, secure and operate applications.

The platform combines:

- PostgreSQL database infrastructure.
- REST APIs and database access.
- Authentication and authorisation.
- Row Level Security.
- File and object storage.
- Realtime communication.
- Edge Functions.
- Database Webhooks.
- Sentinel Security Intelligence.
- Studio management interface.
- Developer SDKs and APIs.
- Backup and recovery capabilities.
- Monitoring, logging and operational management.

Stopalava is intended to operate as one integrated backend platform with three deployment models:

1. **Stopalava Cloud:** Hosted and managed by Stopalava.
2. **Stopalava Self-Hosted:** Licensed software installed on customer-owned or customer-rented infrastructure.
3. **Stopalava Enterprise:** Advanced commercial deployments for organisations with demanding security, operational, compliance and infrastructure requirements.

The commercial strategy is to retain ownership and control of the Stopalava intellectual property while allowing customers to purchase the right to use and operate the platform according to their licence.

The platform must support transparent, measurable resource consumption, predictable subscription pricing, usage alerts, additional capacity purchases and professional billing management.

The central positioning is:

**Your backend. Your infrastructure. Your control.**

---

# 2. Product Vision and Positioning

Stopalava should be positioned as a complete backend infrastructure platform, not merely a database hosting service.

Its value proposition is that developers can obtain the essential backend services for their applications from one integrated platform while retaining control over their deployment model.

## 2.1 Core product proposition

Stopalava provides:

- A database foundation through PostgreSQL.
- Application access through APIs.
- User identity and authentication.
- Data access policies and security controls.
- File and object management.
- Realtime application capabilities.
- Server-side application logic.
- Event-driven integrations.
- Request inspection and security intelligence.
- A central management Studio.
- Infrastructure and deployment control.

## 2.2 Product differentiation

Stopalava should develop its commercial identity around five areas:

**1. Infrastructure ownership**

Customers can choose where their backend runs.

**2. Integrated security**

Sentinel is a central security capability rather than an optional decorative feature.

**3. Operational control**

Customers can manage projects, resources, services, backups and deployments.

**4. Developer experience**

Developers receive a consistent API, SDK, documentation, management interface and development workflow.

**5. Deployment freedom**

Customers can use Stopalava Cloud or install licensed software on their own infrastructure.

## 2.3 Brand positioning

Suggested headline:

**Your backend. Your infrastructure. Your control.**

Supporting statement:

Stopalava is a complete PostgreSQL-powered backend infrastructure platform for building, securing and operating applications. Deploy it on infrastructure you control or use the managed Stopalava Cloud.

---

# 3. Product Architecture

Stopalava should maintain one shared software foundation across its deployment models.

The three commercial offerings must not become three unrelated products.

## 3.1 Shared platform components

| Component          | Responsibility                                                 |
| ------------------ | -------------------------------------------------------------- |
| PostgreSQL         | Relational database and application data                       |
| REST API           | Database access and application integration                    |
| Authentication     | Identity, sessions and user management                         |
| Authorisation      | Roles, permissions and Row Level Security                      |
| Storage            | Files and object management                                    |
| Realtime           | Events, broadcasts and presence                                |
| Edge Functions     | Server-side application logic                                  |
| Webhooks           | Database and application event delivery                        |
| Sentinel           | Security inspection, monitoring and enforcement                |
| Studio             | Central administration and developer interface                 |
| SDKs               | Application integration                                        |
| Backups            | Data protection and recovery                                   |
| Observability      | Logs, metrics, diagnostics and operational visibility          |
| Deployment Manager | Installation, configuration, updates and deployment management |
| Licensing          | Commercial entitlements and installation activation            |

## 3.2 Logical architecture

The platform should communicate the following logical architecture:

1. Applications connect to Stopalava.
2. Sentinel inspects requests and applies supported security controls.
3. PostgreSQL provides the central data foundation.
4. Authentication, Storage, Realtime, Edge Functions and Webhooks provide application services.
5. The platform operates on customer-controlled or Stopalava-managed infrastructure.

The architecture illustration should accurately represent the implemented request paths and service relationships.

It must not imply that every service is physically deployed as a separate server or that unsupported security guarantees exist.

---

# 4. The Three Deployment Models

## 4.1 Stopalava Cloud

**Infrastructure operated by Stopalava.**

Stopalava provides the hosting infrastructure and operates the backend platform as a managed service.

Customers register, create projects, configure their applications and use the services through Studio and the developer interfaces.

Stopalava is responsible for:

- Hosting infrastructure.
- Platform availability.
- Database operations.
- Infrastructure monitoring.
- Platform upgrades.
- Backup infrastructure.
- Service health monitoring.
- Billing and usage metering.
- Security updates.

Customers are responsible for:

- Their application code.
- Database schemas and application data.
- Their authentication and access policies.
- Their application-level security.
- Their project configuration.
- Their consumption and subscription choices.

### Commercial model

Monthly or annual subscriptions, resource allowances and additional usage charges.

## 4.2 Stopalava Self-Hosted

**Infrastructure operated by the customer.**

Customers purchase a commercial licence and install Stopalava on their own infrastructure.

Supported deployment targets should include:

- Ubuntu VPS.
- Dedicated servers.
- Customer-owned physical servers.
- Private cloud infrastructure.
- Hetzner.
- Contabo.
- AWS.
- Microsoft Azure.
- Google Cloud.
- Other technically supported infrastructure providers.

The customer controls:

- Infrastructure provider.
- Server capacity.
- Operating system.
- Network configuration.
- Database and file storage.
- Application data.
- Domain and TLS configuration.
- Backup destinations, where supported.

Stopalava provides:

- Proprietary software.
- Installation packages.
- Docker deployment.
- Installation documentation.
- Licence activation.
- Signed updates.
- Security patches.
- Deployment tooling.
- Optional technical support.

### Commercial model

Monthly or annual software licensing, with optional installation, maintenance, support and implementation services.

Infrastructure charges are paid separately by the customer to their infrastructure provider.

## 4.3 Stopalava Enterprise

**Advanced deployment for organisations.**

Enterprise is intended for larger businesses, universities, financial institutions, government institutions and organisations with more demanding infrastructure and operational requirements.

Enterprise deployments may use:

- Customer-owned infrastructure.
- Private cloud.
- Dedicated servers.
- Dedicated managed infrastructure.
- High-availability architectures.
- Multiple environments.
- Multiple deployment locations, where supported.

Enterprise capabilities should include, subject to implementation:

- Advanced organisational RBAC.
- Enterprise SSO.
- Dedicated deployment architecture.
- High availability.
- Disaster recovery.
- Advanced backup policies.
- Centralised monitoring.
- Advanced Sentinel security controls.
- Extended audit retention.
- Compliance evidence.
- Priority technical support.
- Custom service-level agreements.
- Deployment and migration assistance.

### Commercial model

Custom enterprise licensing, implementation charges, annual support contracts and infrastructure charges where applicable.

Enterprise is a commercial offering, not simply a higher numerical usage tier.

---

# 5. Proprietary Software Licensing Strategy

Stopalava is intended to be proprietary commercial software.

The intention is not to distribute Stopalava as an open-source product.

## 5.1 Licensing principles

- Stopalava's legitimate copyright holder retains ownership of the software.
- Customers purchase rights to use and operate the software.
- Self-hosted customers receive authorised deployment rights.
- Customers do not automatically receive source-code ownership.
- Customers may configure and operate their installations within their licence.
- Customers cannot redistribute, resell or sublicense Stopalava without authorisation.
- Customers retain ownership and control of their own application data.
- Stopalava retains ownership of its software and intellectual property.

## 5.2 Proposed licence categories

| Licence            | Intended use                                      |
| ------------------ | ------------------------------------------------- |
| Developer          | Individual development and limited deployment     |
| Professional       | Commercial application deployment                 |
| Business           | Multiple projects and organisational use          |
| Enterprise         | Advanced commercial and organisational deployment |
| Cloud Subscription | Use of Stopalava-managed infrastructure           |

## 5.3 Historical Apache-2.0 licensing issue

The existing repository and previous distributions have used Apache-2.0 declarations.

Changing the current repository licence does not revoke rights already granted under previous Apache-2.0 distributions.

Before implementing a proprietary transition, conduct a complete licensing and copyright provenance audit covering:

- Git history and tags.
- Existing releases.
- Published packages.
- Docker images.
- SDK distributions.
- Contributor ownership.
- Third-party libraries.
- Vendored source code.
- Existing licence declarations.

Only code that can legally be relicensed should be moved to proprietary terms.

Third-party components must retain their original licence obligations and notices.

A software licensing lawyer should review the transition and final commercial agreement.

## 5.4 Licence enforcement

Stopalava should introduce a dedicated licensing subsystem.

Required capabilities:

- Signed licence files.
- Unique installation identifiers.
- Licence activation.
- Licence renewal.
- Licence expiration.
- Feature entitlements.
- Project and deployment entitlements.
- Licence transfer.
- Deactivation.
- Installation limits.
- Secure update authorisation.
- Offline activation for appropriate customers.
- Licence audit history.

### Critical reliability requirement

A temporary failure of the licensing service must not unexpectedly shut down a customer's running backend.

Use signed, time-bounded entitlements and a reasonable grace period.

Licence validation must not provide hidden access to customer servers or application data.

---

# 6. Commercial Pricing Structure

All prices below are proposed starting prices, not final validated market prices.

Prices are in USD and exclude applicable taxes.

## 6.1 Stopalava Cloud

| Plan             | Monthly price | Intended customer        |
| ---------------- | ------------: | ------------------------ |
| Free Developer   |            $0 | Learning and prototypes  |
| Developer        |           $19 | Individual developers    |
| Pro              |           $49 | Production applications  |
| Scale            |          $149 | Growing applications     |
| Business         |          $399 | Commercial organisations |
| Enterprise Cloud |        Custom | Large organisations      |

### Free Developer — $0/month

Intended for:

- Learning.
- Testing.
- Prototypes.
- Evaluation.
- Small experimental applications.

Proposed entitlements:

- 1 project.
- Shared compute.
- PostgreSQL.
- Authentication.
- RLS.
- Storage.
- Realtime.
- Edge Functions.
- Webhooks.
- Basic Sentinel protection.
- Basic Studio.
- Developer documentation.

The free plan must have clearly defined resource allowances and should not be represented as unlimited production infrastructure.

### Developer — $19/month

Intended for individual developers and small projects.

Proposed entitlements:

- Up to 3 projects.
- Larger resource allowances.
- Database backups.
- Sentinel security monitoring.
- API and SDK access.
- Functions and Webhooks.
- Project logs and analytics.
- Basic monitoring.
- Email support.

### Pro — $49/month

Recommended entry-level production subscription.

Proposed entitlements:

- Up to 10 projects.
- Higher compute allocation.
- Automated backup options.
- Advanced Sentinel policies.
- Advanced observability.
- Higher API and Realtime quotas.
- Storage lifecycle management.
- Team collaboration.
- Priority support.

### Scale — $149/month

Intended for growing SaaS companies.

Proposed entitlements:

- Up to 25 projects.
- Increased compute and connection limits.
- Advanced backup and restore options.
- Advanced security and audit history.
- Increased Realtime capacity.
- Increased function execution capacity.
- Team permissions.
- Performance insights.
- Priority technical support.

### Business — $399/month

Intended for companies operating multiple applications.

Proposed entitlements:

- Up to 50 projects.
- Higher resource allocations.
- Organisation and project RBAC.
- Advanced security controls.
- Extended audit retention.
- Disaster recovery options.
- Team management.
- Usage and cost intelligence.
- Dedicated support channel.

### Enterprise Cloud — Custom

Intended for large organisations.

Potential entitlements:

- Dedicated infrastructure.
- High availability.
- Private networking.
- Enterprise SSO.
- Advanced compliance capabilities.
- Custom backup and recovery.
- Custom resource allocations.
- SLA and support agreements.
- Custom capacity and contracts.

---

# 7. Stopalava Self-Hosted Pricing

Customers provide and pay for their own infrastructure.

Stopalava charges for the commercial software licence, authorised deployments, updates and optional support.

| Plan         | Monthly | Annual | Deployment entitlement         |
| ------------ | ------: | -----: | ------------------------------ |
| Developer    |     $49 |   $490 | 1 production installation      |
| Professional |    $149 | $1,490 | 1 production deployment        |
| Business     |    $399 | $3,990 | Up to 3 production deployments |
| Enterprise   |  Custom | Custom | Contract-defined               |

### Self-Hosted Developer — $49/month

- One production installation.
- One project.
- Docker deployment.
- PostgreSQL.
- Authentication.
- Storage.
- Realtime.
- Edge Functions.
- Webhooks.
- Sentinel.
- Studio.
- Standard updates.
- Documentation.

### Self-Hosted Professional — $149/month

- One production deployment.
- Up to 5 projects.
- Multiple environments, subject to resource capacity.
- Full platform functionality.
- Advanced Sentinel capabilities.
- Backup and restore tools.
- Monitoring and diagnostics.
- API and SDK access.
- Update management.
- Email technical support.

### Self-Hosted Business — $399/month

- Up to 3 production deployments.
- Up to 20 projects.
- Team access and RBAC.
- Advanced audit controls.
- Backup and recovery management.
- Deployment tools.
- Multi-instance capabilities where supported.
- Extended operational monitoring.
- Priority support.

### Self-Hosted Enterprise — Custom

- Custom installation entitlements.
- High-availability architecture.
- Enterprise identity management.
- Dedicated support.
- Deployment assistance.
- Custom security policies.
- Disaster recovery architecture.
- Custom licensing agreements.

### Important self-hosted pricing principle

Customers should not pay Stopalava for database storage, bandwidth or compute that they purchase directly from their own infrastructure provider.

The customer's server capacity determines practical usage.

Licence entitlements may govern deployment count, projects, commercial use and support.

Do not artificially impose per-API-request charges on customers running their own licensed infrastructure unless a specific optional managed service is being consumed.

---

# 8. Stopalava Enterprise Pricing

Proposed starting price:

**From $1,500/month.**

Actual pricing should be determined by deployment complexity, infrastructure, capacity, security requirements and support obligations.

Potential additional charges:

| Service                       |  Indicative price |
| ----------------------------- | ----------------: |
| Enterprise deployment         |   $2,500–$15,000+ |
| Database migration assistance |      $500–$5,000+ |
| Premium support               |   $199–$999/month |
| Managed upgrade service       |    $99–$499/month |
| Dedicated monitoring          |    $99–$499/month |
| Training and onboarding       |       $500–$2,500 |
| Custom integration            | Quoted separately |

Infrastructure, implementation and specialist compliance services may be priced separately.

These are commercial estimates requiring validation before publication.

---

# 9. Resource-Based Usage and Billing

## 9.1 Core principle

A project allowance and a resource allowance are two different things.

A customer who purchases one project is entitled to operate one backend project, subject to the resource capacity of their subscription.

One project does not mean unlimited database size, bandwidth, file storage, compute or execution capacity.

Stopalava should adopt a transparent resource-based billing model similar in concept to the usage dashboard demonstrated by Supabase.

## 9.2 Three types of entitlement

### A. Project entitlement

How many independent backend projects can the customer create?

Examples:

- One project.
- Three projects.
- Ten projects.
- Twenty-five projects.
- Fifty projects.

### B. Resource entitlement

How much infrastructure consumption is included?

Examples:

- Database storage.
- File storage.
- Bandwidth.
- Compute.
- Active users.
- Realtime connections.
- Function execution.
- Log ingestion.

### C. Feature entitlement

Which platform capabilities are available?

Examples:

- Advanced Sentinel.
- Team RBAC.
- Enterprise SSO.
- Advanced observability.
- Backup and recovery.
- Dedicated infrastructure.
- Enterprise support.

These three entitlement categories must be independent.

---

# 10. Stopalava Usage-Metering Catalogue

Every Cloud project should have measurable resource consumption.

The following resource categories should be implemented.

| Category       | Usage metric                   | Measurement                              |
| -------------- | ------------------------------ | ---------------------------------------- |
| Database       | Database size                  | MB / GB                                  |
| Database       | Compute consumption            | CPU and compute time                     |
| Database       | Database connections           | Concurrent and peak                      |
| Database       | Query workload                 | Query execution and resource consumption |
| Network        | Egress                         | GB                                       |
| Network        | Ingress                        | GB                                       |
| Authentication | Monthly active users           | Unique active users                      |
| Authentication | Auth requests                  | Requests                                 |
| Storage        | File storage                   | GB                                       |
| Storage        | Storage bandwidth              | GB                                       |
| Realtime       | Concurrent connections         | Peak and average                         |
| Realtime       | Messages delivered             | Message count                            |
| Edge Functions | Invocations                    | Execution count                          |
| Edge Functions | Execution time                 | Milliseconds / seconds                   |
| Webhooks       | Deliveries                     | Delivery count                           |
| Webhooks       | Failed deliveries              | Failure count                            |
| Logs           | Log ingestion                  | GB                                       |
| Logs           | Log retention                  | GB-days or retention duration            |
| Logs           | Log queries                    | GB scanned                               |
| Backups        | Backup storage                 | GB                                       |
| Backups        | Backup retention               | Days                                     |
| Sentinel       | Security inspection volume     | Inspected requests                       |
| Sentinel       | Security events                | Event count                              |
| Sentinel       | Threat intelligence processing | Measured processing units                |

### Additional technical requirements

Metrics must be collected reliably and consistently.

The billing engine must distinguish:

- Billable usage.
- Included usage.
- Free usage.
- Non-billable internal platform activity.
- Failed requests.
- Retried requests.
- Duplicate events.
- Administrative activity.

Do not bill customers twice for a single logical operation because of internal retries.

---

# 11. Initial Cloud Usage Allowances

The following is a proposed starting allowance structure.

The free allowance should be benchmarked against the Supabase free-plan usage dashboard, which demonstrates the following resource categories:

| Resource             | Supabase screenshot reference |
| -------------------- | ----------------------------: |
| Egress               |                          5 GB |
| Database size        |                        500 MB |
| Monthly active users |                        50,000 |
| File storage         |                          1 GB |
| Log ingestion        |                          1 GB |
| Log query            |                        100 GB |

These figures are reference points, not a claim that Stopalava currently offers identical capacity.

## 11.1 Proposed Stopalava quotas

| Resource             |   Free |   Developer |         Pro |    Business |
| -------------------- | -----: | ----------: | ----------: | ----------: |
| Projects             |      1 |           3 |          10 |          50 |
| Database storage     | 500 MB |        2 GB |       10 GB |       50 GB |
| File storage         |   1 GB |       10 GB |       50 GB |      250 GB |
| Egress               |   5 GB |       50 GB |      250 GB |        1 TB |
| Monthly active users | 50,000 |     25,000* |     100,000 |     500,000 |
| Realtime messages    |   100K |          1M |          5M |         20M |
| Edge invocations     |   100K |        500K |          2M |         10M |
| Log ingestion        |   1 GB | To validate | To validate | To validate |
| Log query            | 100 GB | To validate | To validate | To validate |

_The Developer MAU allowance must be reconciled because it is lower than the proposed Free allowance. The final pricing model must be internally consistent and should not create a downgrade in included capacity when customers upgrade._

The Scale plan should sit between Pro and Business with larger resource allocations.

Compute, CPU, database connections, execution time, backup retention and other infrastructure-intensive limits must also be defined before these quotas are published.

These figures are proposed planning values, not validated operational commitments.

---

# 12. Usage Dashboard and Customer Experience

Stopalava Studio should include a professional usage dashboard.

The dashboard should be accessible from each project and from the organisation billing area.

## 12.1 Usage dashboard layout

**Page heading: Usage**

Display:

- Current billing cycle.
- Current subscription.
- Current project.
- Current resource consumption.
- Included resource allowances.
- Remaining allowance.
- Additional usage.
- Estimated charges.
- Upgrade action.
- Billing history.

## 12.2 Resource usage cards

Each resource should display:

**Resource name**

Actual usage / included allowance.

Examples:

- Egress: 0.84 GB / 5 GB.
- Database size: 31 MB / 500 MB.
- Monthly active users: 7 / 50,000.
- File storage: 0.07 GB / 1 GB.
- Log ingestion: 0.59 GB / 1 GB.
- Log queries: 0.96 GB / 100 GB.

The values above are illustrative.

## 12.3 Visual requirements

- Clear progress indicators.
- Consistent units.
- Green for healthy usage.
- Amber for approaching a quota.
- Red for exceeded quotas or actionable warnings.
- Current billing-cycle information.
- Resource-specific explanatory text.
- Links to usage details.
- Upgrade and additional-capacity actions.

Do not rely on colour alone. Use labels, percentages and explanatory messages.

## 12.4 Usage history

Customers should be able to inspect:

- Daily usage.
- Weekly usage.
- Monthly usage.
- Billing-cycle totals.
- Previous billing periods.
- Resource trends.
- Usage by project.
- Usage by service.

## 12.5 Alerts

Send notifications at:

- 50% consumption.
- 80% consumption.
- 90% consumption.
- 100% consumption.
- Any billable overage.
- Unusual resource spikes.

Customers should be able to configure alert preferences.

---

# 13. Overage and Resource Protection

Stopalava must avoid unexpected bills and uncontrolled infrastructure consumption.

## 13.1 Overage policies

Provide three options:

**Option A: Automatic overage**

Customers explicitly enable additional consumption and pay published rates.

**Option B: Spending cap**

Customers configure a maximum monthly additional-spend amount.

**Option C: Hard limit**

The system restricts further consumption when the included allowance is reached.

The customer's choice must be visible and configurable.

## 13.2 Safe behaviour at limits

Do not automatically delete data or destroy customer projects.

When a limit is approached:

1. Notify the customer.
2. Display current usage.
3. Explain the resource that is approaching its limit.
4. Offer additional capacity or an upgrade.
5. Apply the configured spending and enforcement policy.

When hard limits are reached, use safe service-specific behaviour.

Examples:

- Reject new storage uploads while preserving existing files.
- Prevent new resource-intensive function executions where safe.
- Apply controlled request throttling.
- Preserve database integrity.
- Preserve authentication and administrative access where possible.
- Maintain essential security controls.
- Never silently delete data.

Sentinel's essential security protections should not be disabled simply because a customer reaches an ordinary usage quota.

---

# 14. Self-Hosted Usage Model

Self-hosted installations require a different commercial model.

The customer purchases and operates the infrastructure.

Stopalava should therefore distinguish between:

- Software licence entitlements.
- Infrastructure capacity.
- Optional managed services.
- Optional support services.

The customer's infrastructure provider determines the available CPU, memory, disk, network and database capacity.

The customer should not be charged for their own server consumption by Stopalava.

## 14.1 Self-hosted dashboard

The Studio should display:

- Licence status.
- Installation identity.
- Deployment version.
- Server health.
- CPU usage.
- Memory usage.
- Disk usage.
- Database size.
- Storage usage.
- Network activity.
- Active projects.
- Database connections.
- Backup status.
- Sentinel status.
- Update availability.

This is operational monitoring, not automatically a usage-billing system.

---

# 15. Annual Billing and Discounts

Offer monthly and annual subscriptions.

Proposed annual pricing provides two months free compared with twelve monthly payments.

Example:

| Billing        | Pro Cloud |
| -------------- | --------: |
| Monthly        | $49/month |
| Annual         | $490/year |
| Annual savings |       $98 |

Annual discounts should be consistent across the commercial subscription catalogue.

Self-hosted annual licensing can follow the same principle.

Enterprise pricing should be negotiated through contracts.

---

# 16. Additional Commercial Revenue

Stopalava should not rely entirely on subscriptions.

Additional services can include:

| Service                          | Proposed starting price |
| -------------------------------- | ----------------------: |
| Initial self-hosted installation |               $299–$999 |
| Enterprise deployment            |         $2,500–$15,000+ |
| Database migration               |            $500–$5,000+ |
| Managed upgrade service          |          $99–$499/month |
| Dedicated monitoring             |          $99–$499/month |
| Additional production deployment |          $49–$149/month |
| Premium technical support        |         $199–$999/month |
| Custom integration               |       Quoted separately |
| Training and onboarding          |             $500–$2,500 |

These services should have clearly defined scopes and deliverables.

---

# 17. Billing and Subscription Architecture

Stopalava needs a central commercial entitlement and metering architecture.

The billing system should not be implemented as disconnected pricing checks in the frontend.

## 17.1 Core billing entities

Proposed data entities:

- Organisations.
- Organisation members.
- Projects.
- Subscriptions.
- Subscription plans.
- Plan versions.
- Resource entitlements.
- Feature entitlements.
- Licence records.
- Installation records.
- Usage events.
- Usage aggregates.
- Usage allowances.
- Overage records.
- Spending limits.
- Invoices.
- Payments.
- Billing periods.
- Alerts.
- Usage adjustments.
- Audit records.

## 17.2 Entitlement engine

A central entitlement engine must determine:

- Whether an organisation can create a project.
- Whether a project can use a particular feature.
- Whether the customer has reached a resource allowance.
- Whether overage is enabled.
- Whether a spending cap applies.
- Whether a deployment is licensed.
- Whether a software update is authorised.
- Whether a particular enterprise feature is available.

The frontend must not be the authority for subscription or licence entitlements.

All enforcement must occur server-side.

## 17.3 Usage event architecture

Usage should be recorded through reliable metering services.

Requirements:

- Idempotent usage ingestion.
- Event deduplication.
- Accurate timestamps.
- Organisation and project attribution.
- Resource-specific aggregation.
- Billing-cycle boundaries.
- Usage correction mechanisms.
- Auditable calculations.
- Reconciliation against infrastructure metrics.

Billing records must be reproducible and explainable.

---

# 18. Deployment Manager

Stopalava should eventually provide a dedicated Deployment Manager.

This is particularly important for customers who want to run Stopalava on their own machines and servers.

## 18.1 Customer deployment journey

1. Customer purchases a licence.
2. Customer receives installation entitlements.
3. Customer selects their infrastructure.
4. Customer prepares or provisions a supported server.
5. Customer downloads the authorised installation package.
6. Customer installs through Docker or the supported deployment mechanism.
7. Customer activates the installation.
8. Customer configures domains and TLS.
9. Customer configures database and storage.
10. Customer creates projects.
11. Customer configures backups and monitoring.
12. Customer receives authorised updates.

## 18.2 Deployment Manager capabilities

- Installation wizard.
- Docker and Docker Compose support.
- Environment validation.
- Server diagnostics.
- Domain configuration.
- TLS setup.
- Database configuration.
- Storage configuration.
- Backup destinations.
- Upgrade management.
- Version compatibility checks.
- Deployment health.
- Licence activation.
- Installation transfer.
- Recovery procedures.

Kubernetes and advanced multi-node deployment can be introduced for enterprise customers when supported and tested.

---

# 19. Security, Privacy and Operational Principles

Commercialisation must not compromise the integrity of the backend platform.

Required principles:

1. Customers own their application data.
2. Customers control their self-hosted infrastructure.
3. Stopalava does not include hidden administrative access to customer installations.
4. Licence validation must not expose customer data.
5. Usage metering must be auditable.
6. Administrative actions must be logged.
7. Sensitive billing information must be protected.
8. Essential security controls must remain operational.
9. Backup and restore processes must be tested.
10. Security patches must be distributed reliably.
11. Updates must be signed and verified.
12. Customer infrastructure must not be treated as Stopalava-owned infrastructure.

Enterprise customers should receive clear documentation about data access, telemetry, retention, support access and security responsibilities.

---

# 20. Product Development Priorities

The commercial model requires the following capabilities to be implemented or verified.

## Phase 1 — Commercial Foundation

- Proprietary licensing audit.
- Commercial licence design.
- Subscription catalogue.
- Organisation and project entitlements.
- Billing engine.
- Usage metering.
- Spending limits.
- Usage dashboard.
- Billing history.
- Subscription management.

## Phase 2 — Cloud Usage and Billing

- Database metering.
- Storage metering.
- Bandwidth metering.
- Authentication metrics.
- Realtime metrics.
- Edge Function metrics.
- Webhook metrics.
- Log ingestion and query metering.
- Backup usage metering.
- Sentinel usage and event metrics.
- Alerts and notifications.
- Overage calculations.

## Phase 3 — Self-Hosted Commercialisation

- Licence activation.
- Signed licence files.
- Installation identity.
- Docker deployment.
- Offline activation.
- Licence renewal.
- Secure updates.
- Installation transfer.
- Self-hosted health dashboard.
- Commercial support workflows.

## Phase 4 — Enterprise

- Organisation RBAC.
- Enterprise SSO.
- Advanced audit.
- High availability.
- Disaster recovery.
- Enterprise backup policies.
- Dedicated deployment.
- Advanced Sentinel controls.
- Compliance evidence.
- Enterprise contracts and support.

## Phase 5 — Commercial Expansion

- Infrastructure provider integrations.
- Deployment marketplace.
- Managed deployment services.
- Migration services.
- Training.
- Premium support.
- Enterprise integrations.
- Capacity and cost intelligence.

---

# 21. Pricing and Commercial Governance

The pricing catalogue must be centrally managed.

Do not hardcode subscription prices and resource quotas across unrelated frontend pages.

Maintain:

- Versioned plans.
- Versioned resource allowances.
- Feature entitlements.
- Deployment limits.
- Effective dates.
- Annual and monthly pricing.
- Overage pricing.
- Historical billing periods.
- Customer-specific enterprise agreements.

When prices change, existing customers should retain the commercial terms applicable to their subscription until an authorised migration or renewal.

All price changes must be communicated transparently.

---

# 22. Important Decisions Still Requiring Approval

The following items must not be treated as final until approved and validated.

| Decision                            | Current status                  |
| ----------------------------------- | ------------------------------- |
| Proprietary commercial model        | Strategic direction agreed      |
| Three deployment models             | Agreed                          |
| Self-hosted customer infrastructure | Agreed                          |
| Cloud subscription structure        | Proposed                        |
| Self-hosted licence prices          | Proposed                        |
| Enterprise starting price           | Proposed                        |
| Free resource allowances            | Proposed                        |
| Paid resource allowances            | Require validation              |
| Overage rates                       | Not yet established             |
| Compute pricing                     | Not yet established             |
| Support commitments                 | Require definition              |
| Enterprise SLAs                     | Require definition              |
| Final proprietary licence           | Requires legal review           |
| Historical Apache transition        | Requires provenance audit       |
| Billing implementation              | Requires technical verification |

---

# 23. Final Commercial Strategy

Stopalava should be developed as one proprietary backend infrastructure platform with three commercial deployment models.

**Stopalava Cloud**

A managed backend subscription for developers and businesses who do not want to operate their own infrastructure.

**Stopalava Self-Hosted**

A commercially licensed backend platform that customers can install and operate on their own servers, VPS infrastructure, private cloud or dedicated machines.

**Stopalava Enterprise**

An advanced commercial deployment for organisations requiring stronger governance, security, resilience, support and operational capabilities.

The pricing model should combine:

- Subscription fees.
- Project entitlements.
- Measurable resource allowances.
- Additional usage charges where applicable.
- Commercial software licences.
- Enterprise contracts.
- Implementation and support services.

The platform should provide customers with transparent usage dashboards, predictable spending, clear resource limits and professional infrastructure management.

The same core platform should serve all three deployment models.

**The commercial objective is to build a sustainable proprietary infrastructure business without unnecessarily restricting legitimate customer use or compromising the security and reliability of the platform.**

---

**STOPALAVA**

_Your backend. Your infrastructure. Your control._
