# Stopalava Licence Agreement — DRAFT

> **Draft for owner and counsel review. Not for publication.** Written by an engineering assistant,
> not a lawyer. Square brackets mark information only the owner can supply, or choices to make. Do
> not publish this, attach it to a release or put it in the repository until (1) the copyright holder's
> identity and ownership are confirmed (COPYRIGHT_PROVENANCE.md) and (2) a qualified lawyer in
> [JURISDICTION] has reviewed it. Consumer-protection and other mandatory laws can override terms
> below. Counsel must adapt them.

**Placeholders**

| Placeholder            | Meaning                                              |
| ---------------------- | ---------------------------------------------------- |
| `[COPYRIGHT HOLDER]`   | Full legal name of the owner (individual or company) |
| `[REGISTERED ADDRESS]` | Registered address                                   |
| `[COMPANY NUMBER]`     | Company registration number, if any                  |
| `[JURISDICTION]`       | Governing law                                        |
| `[COURTS]`             | Courts with jurisdiction                             |
| `[CONTACT EMAIL]`      | Licensing contact                                    |
| `[EFFECTIVE DATE]`     | Date the agreement takes effect                      |
| `[SWITCH DATE]`        | Date of the move to proprietary licensing            |
| `[LAST APACHE COMMIT]` | Last commit published under Apache-2.0               |

---

## Part 1 — General terms (apply to every edition)

### 1. Parties and acceptance

1.1 This agreement is between `[COPYRIGHT HOLDER]`, `[REGISTERED ADDRESS]`, `[COMPANY NUMBER]` ("**Licensor**"), and the person or organisation that accepts it ("**Customer**").

1.2 The Customer accepts this agreement by signing an Order, clicking to accept, or installing or using the Software. A person accepting for an organisation confirms that they are authorised to bind it.

1.3 The Customer's rights depend on the edition and quantities in the Customer's **Order**: an order form, an online checkout record or a signed quote. The edition terms are in Schedules A–D. Where an Order conflicts with this agreement, the Order prevails only for the terms it expressly changes.

### 2. Definitions

- "**Software**": Stopalava in object-code or other delivered form: the server, Studio, CLI, container images, Sentinel rule feeds, updates and documentation supplied under this agreement, but not Third-Party Components or Open-Licensed Versions.
- "**Third-Party Components**": software, fonts or other material licensed by third parties and supplied with the Software, listed in the Third-Party Notices.
- "**Open-Licensed Versions**": versions of Stopalava that the Licensor published under the Apache License 2.0 before `[SWITCH DATE]` (up to `[LAST APACHE COMMIT]`). This agreement does not govern them. See clause 4.3.
- "**Instance**": one running deployment of the Software serving one production project, including its replicas behind one endpoint. [Counsel and owner: confirm the unit of licensing: Instance, project, server, core or end user.]
- "**Customer Data**": data the Customer or its users put into or process with the Software, including the Customer's databases, files, logs and configuration.
- "**Customer Applications**": the Customer's own software that uses the Software through its APIs or SDKs.
- "**Subscription Term**": the period in the Order, including renewals.
- "**Authorised Users**": the Customer's employees and contractors who use the Software for the Customer.

### 3. Ownership

3.1 The Software is licensed, not sold. The Licensor and its licensors keep all rights, title and interest in the Software, including all copies, modifications, derivative works and intellectual property rights. The Customer gets only the rights expressly granted here.

3.2 **Buying a licence, a deployment or a subscription does not transfer ownership** of the Software or its source code, and gives no right to receive source code unless an Order expressly grants source access (Schedule C, clause C.5).

3.3 The Customer owns Customer Data and Customer Applications. The Licensor claims no rights in them, except the limited rights to process Customer Data needed to provide Cloud services (Schedule D) or support the Customer asks for.

3.4 If the Customer gives feedback or suggestions, the Licensor may use them freely, without obligation. Feedback does not include Customer Data or Customer confidential information.

### 4. Licence grant

4.1 Subject to this agreement and payment of the fees, the Licensor grants the Customer, for the Subscription Term, a non-exclusive, non-transferable, non-sublicensable licence to install and use the Software in the quantities and for the purposes set out in the Customer's edition schedule and Order.

4.2 **Third-Party Components** are licensed under their own licences, listed in the Third-Party Notices. Nothing in this agreement limits the rights those licences give the Customer, or adds restrictions they forbid. Where they conflict, the third-party licence prevails for that component.

4.3 **Open-Licensed Versions** remain available under the Apache License 2.0 to anyone who received them, and this agreement does not limit those rights. This agreement covers only versions and material the Licensor supplies under it.

4.4 **SDKs.** The client libraries (JavaScript/TypeScript, Python, Dart, Kotlin and Swift) are not part of the Software. They are licensed under the Apache License 2.0, as stated in each library's licence file. The Customer may use, modify, embed and redistribute them in Customer Applications under that licence.

### 4A. Licence keys and activation

4A.1 Each Instance is activated with a licence file that the Licensor issues for that installation. The file is signed and states:

- the edition and its feature entitlements;
- the permitted number of Instances;
- an installation identifier;
- the Subscription Term.

4A.2 **The Customer's systems keep running.** Licence checks are made against the signed licence file on the Customer's own system, and can be completed offline for restricted networks. If the Licensor's licensing service is unavailable, nothing on the Customer's side stops working. When a licence expires, the Software continues to run for a grace period of [30] days. After that, [access to updates, the Sentinel rule feed and support ends, and new projects cannot be created], but the Customer's existing databases, APIs and data are not switched off or made inaccessible. [Owner and counsel: confirm the exact post-expiry behaviour; clause 9.4 must match.]

4A.3 **No hidden access.** Licence activation and renewal send only:

- the installation identifier;
- the licence identifier;
- the Software version;
- [aggregate usage counts needed for licensed quantities].

They never send Customer Data. The licensing mechanism gives the Licensor no remote access to, or control over, the Customer's systems. Support access exists only when the Customer grants it, and only for as long as the Customer allows.

4A.4 The Customer may transfer a licence to replacement infrastructure by deactivating the old installation, or by asking the Licensor to do so, [up to N times a year / on reasonable request].

### 5. Restrictions

Except as expressly allowed by this agreement, an Order, or a licence or law that cannot be excluded, the Customer must not:

1. copy the Software, except for installations allowed by its edition, reasonable backups, and disaster-recovery and test copies allowed by its edition;
2. sell, rent, lease, lend, sublicense, distribute, publish or otherwise make the Software available to third parties;
3. offer the Software, or a service substantially providing its functionality, to third parties as a hosted or managed service, unless the Customer has a written service-provider licence (Schedule C, clause C.4);
4. modify, translate or create derivative works of the Software, or distribute any modified version, except configuration, policies, rules, functions and extensions created through its documented interfaces;
5. decompile, disassemble or reverse engineer the Software, except to the extent that applicable law or a third-party licence expressly allows it despite this restriction;
6. remove or alter copyright, licence or proprietary notices;
7. circumvent licence keys, usage limits or technical protections;
8. use the Software to build a competing product, or publish benchmarks without the Licensor's written consent; [Owner and counsel: decide whether to keep the benchmark clause];
9. use the Software in breach of law, including export-control and sanctions law.

### 6. Customer responsibilities for self-hosted Software

6.1 For self-hosted editions, the Customer chooses, controls and operates its infrastructure: hosting, networking, backups, access control, upgrades and the security of its environment. The Licensor does not operate, access or control the Customer's Instances unless the Customer grants support access.

6.2 The Customer is responsible for configuring the Software, including Row Level Security policies, Sentinel settings and backups, to suit its own risk and legal obligations.

### 7. Fees, subscription and renewal

7.1 Fees, billing frequency, currency and taxes are set out in the Order. [Owner: pricing, payment terms, late-payment interest.]

7.2 Unless the Order says otherwise, the Subscription Term renews automatically for successive periods equal to the initial term, unless either party gives notice of non-renewal at least [30] days before the end of the current term. Renewal fees may change on [60] days' notice before renewal.

7.3 When a subscription ends without renewal, the Customer's licence ends under clause 9.4. Paid-up perpetual licences, if the Licensor offers them, are governed by their Order.

### 8. Support, updates and Sentinel rule feeds

8.1 Support and updates are provided as described in the edition schedule. Updates, including Sentinel rule feeds, are part of the Software and are governed by this agreement.

8.2 The Licensor may change the Software. It will not materially reduce the core functionality of a version the Customer has licensed during the current Subscription Term.

### 9. Term and termination

9.1 This agreement lasts until all Subscription Terms have ended, or until it is terminated.

9.2 Either party may terminate on written notice if the other materially breaches this agreement and does not cure the breach within [30] days of notice. Either party may also terminate if the other becomes insolvent, where the law allows.

9.3 The Licensor may suspend the licence or access immediately for a breach of clause 5 that threatens the Licensor's intellectual property or the security of others.

9.4 On termination or expiry:

- the licence ends;
- the Customer must stop using the Software and delete it, except the copies it must keep by law;
- Customer Data remains the Customer's. For self-hosted editions it stays in the Customer's infrastructure. For Cloud, see Schedule D, clause D.6.

For self-hosted editions, clause 4A.2 applies: the Customer's existing systems and data are not switched off by the licence mechanism. The Customer must stop using the Software under this clause, and the Licensor's remedy for continued use is contractual, not technical. [Counsel: confirm.]

9.5 Clauses 3, 5, 9.4, 10–14 survive termination.

### 10. Intellectual property protection

10.1 The Customer must take reasonable steps to prevent unauthorised use of the Software by its Authorised Users, and must tell the Licensor promptly of any unauthorised use it becomes aware of.

10.2 **IP indemnity.** [Option for Enterprise only] The Licensor will defend the Customer against a third-party claim that the Software, as supplied, infringes that party's intellectual property rights, and pay the damages finally awarded. Conditions: prompt notice, control of the defence, and reasonable cooperation. This does not cover Third-Party Components, Open-Licensed Versions, modifications, combinations not supplied by the Licensor, or use in breach of this agreement. [Counsel: scope, caps and remedies. Consider the AI-authorship question in COPYRIGHT_PROVENANCE.md §3 before offering an IP indemnity.]

### 11. Third-party and statutory rights

Nothing in this agreement restricts rights that the Customer has under:

- the licence of a Third-Party Component, including the LGPL right to replace and relink libvips, and to reverse engineer as needed to debug such modifications;
- the Apache License 2.0 for Open-Licensed Versions;
- mandatory law, such as rights to decompile for interoperability where the law grants them.

### 12. Warranties and disclaimers

12.1 For [90] days from delivery of a paid edition, the Licensor warrants that the Software will perform materially as described in its documentation. The Customer's sole remedy for breach of this warranty is, at the Licensor's option, correction, replacement, or a refund of the fees paid for the non-conforming Software.

12.2 Except as stated in clause 12.1, and to the maximum extent the law allows, the Software, Third-Party Components and any free or evaluation editions are provided "as is". The Licensor disclaims all other warranties, express or implied: merchantability, fitness for a particular purpose, non-infringement, and that the Software will be error-free, uninterrupted or secure against every attack.

12.3 **Sentinel and other security features** reduce risk. They do not guarantee that the Customer's systems or data will not be compromised. The Customer remains responsible for its security configuration, backups and incident response.

### 13. Limitation of liability

13.1 Neither party is liable for indirect, incidental, special, consequential or punitive damages, or for lost profits, revenue, goodwill or data, however caused, even if advised of their possibility. [Counsel: carve-outs, for example data loss caused by the Licensor's breach of Cloud obligations.]

13.2 Each party's total liability under this agreement is limited to the fees paid or payable by the Customer in the [12] months before the event giving rise to the claim. For free editions, the limit is [amount].

13.3 These limits do not apply to liability that cannot be limited by law: for death or personal injury caused by negligence, for fraud, or for the Customer's breach of clause 5 or its payment obligations. [Counsel: adapt to `[JURISDICTION]`; consumer-law limits may apply.]

### 14. General

14.1 **Governing law and jurisdiction:** the laws of `[JURISDICTION]`, excluding conflict-of-law rules and the UN Convention on Contracts for the International Sale of Goods. The courts of `[COURTS]` have exclusive jurisdiction. [Counsel: arbitration option for international customers.]

14.2 **Confidentiality:** non-public parts of the Software, any source code provided, pricing and the other party's non-public information are confidential. Each party will use them only for this agreement and protect them with reasonable care.

14.3 **Assignment:** the Customer may not assign this agreement without the Licensor's written consent, except to a successor of its entire business that is not a competitor of the Licensor, with notice.

14.4 **Audit:** on [30] days' notice and no more than once a year, the Licensor may verify the Customer's compliance with its licensed quantities. The Customer may provide usage reports instead.

14.5 **Export:** each party will comply with applicable export-control and sanctions laws.

14.6 **Entire agreement:** this agreement, the Orders and the edition schedules are the entire agreement on their subject. Changes must be in writing. If a provision is unenforceable, it is limited to the minimum extent and the rest remains in force.

14.7 **Notices:** to the Licensor at `[CONTACT EMAIL]` and `[REGISTERED ADDRESS]`; to the Customer at the address in the Order.

---

## Part 2 — Edition schedules

The schedules distinguish **what the Licensor owns** (the Software, always) from **what the Customer buys** (rights to deploy and use it, and services).

### Schedule A — Stopalava Developer

| Term                   | Proposal                                                                                                                          |
| ---------------------- | --------------------------------------------------------------------------------------------------------------------------------- |
| Purpose                | Building, testing and evaluating Customer Applications; small non-production or [limited production] use                          |
| Deployment rights      | Self-hosted. Up to [1 production Instance] and [unlimited] local or development Instances on infrastructure the Customer controls |
| Users                  | [Up to N Studio members]                                                                                                          |
| Price                  | [Free / $X per month]                                                                                                             |
| Commercial use         | [Allowed for one production project up to (limits) / Not allowed in production]                                                   |
| Support                | Community and documentation only; no SLA                                                                                          |
| Updates                | Current version and Sentinel rule feed while the subscription is active (or for [12] months for the free edition)                 |
| Restrictions           | Clause 5 in full. No hosting for third parties. No redistribution.                                                                |
| Warranty and liability | Free edition: no warranty (clause 12.2); liability limit [amount]                                                                 |
| Termination            | Clause 9. The free edition may be ended by the Licensor on [30] days' notice.                                                     |

### Schedule B — Stopalava Self-Hosted

| Term              | Proposal                                                                                                                 |
| ----------------- | ------------------------------------------------------------------------------------------------------------------------ |
| Purpose           | Production use on infrastructure the Customer chooses and controls: a VPS, a dedicated server or a private cloud         |
| Deployment rights | Up to [N] production Instances, plus [unlimited] development and test Instances, on infrastructure the Customer controls |
| Users             | [Up to N Studio members / unlimited]                                                                                     |
| Price             | [Annual or monthly subscription per Instance]                                                                            |
| Customer controls | The Customer installs, operates, backs up and upgrades its Instances, and keeps its data and infrastructure (clause 6)   |
| Licensor provides | The licensed Software, signed updates and security patches, the Sentinel rule feed, and support [business hours, email]  |
| Licence keys      | As in clause 4A                                                                                                          |
| Restrictions      | Clause 5 in full. Hosting for third parties needs the service-provider addendum (Schedule C, clause C.4).                |

### Schedule C — Stopalava Enterprise

| Term                         | Proposal                                                                                                                                                                                                                                                                                                                                                                                              |
| ---------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Purpose                      | Advanced production deployments: dedicated infrastructure, multiple application environments, high availability and disaster recovery, on the Customer's infrastructure (on-premises, private cloud or the Customer's cloud accounts)                                                                                                                                                                 |
| Deployment rights            | Self-hosted, in the quantity in the Order (Instances, environments or [cores]), plus non-production and disaster-recovery Instances [at no charge / up to N]                                                                                                                                                                                                                                          |
| Users                        | As in the Order                                                                                                                                                                                                                                                                                                                                                                                       |
| Price                        | Annual subscription per Order. [Optional perpetual licence with annual maintenance.]                                                                                                                                                                                                                                                                                                                  |
| Support                      | [Business-hours / 24×7] support with response times in the Order; security advisories; upgrade assistance                                                                                                                                                                                                                                                                                             |
| Updates                      | All updates and the Sentinel rule feed during the Subscription Term                                                                                                                                                                                                                                                                                                                                   |
| C.4 Service-provider use     | Hosting Stopalava for the Customer's own clients needs a separate written service-provider addendum                                                                                                                                                                                                                                                                                                   |
| C.5 Source access (optional) | If the Order includes it, read-only access to source code for security review, audit and internal debugging, under the confidentiality obligations (clause 14.2). **Source access grants no ownership** and no right to distribute or to create distributable derivative works. [Counsel: escrow option, for example with a third-party escrow agent, released on defined events such as insolvency.] |
| Warranty and indemnity       | Clause 12.1 warranty; IP indemnity per clause 10.2 [if offered]                                                                                                                                                                                                                                                                                                                                       |
| Liability                    | Clause 13, cap [12 months' fees / negotiated]                                                                                                                                                                                                                                                                                                                                                         |
| Security and compliance      | [Security questionnaire, penetration-test summary, data-processing terms where the Licensor accesses Customer Data during support]                                                                                                                                                                                                                                                                    |

### Schedule D — Stopalava Cloud

> **No managed Stopalava service exists today.** Keep this schedule as a draft until it does. Do not
> advertise Cloud plans, uptime figures or certifications that don't exist.

| Term                         | Proposal                                                                                                                                                                                                                                                                           |
| ---------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Purpose                      | The Licensor runs Stopalava for the Customer as a managed service                                                                                                                                                                                                                  |
| Rights                       | A right to access and use the service during the Subscription Term. **The Customer gets no copy of the Software** and no right to install it.                                                                                                                                      |
| Customer Data                | Owned by the Customer. The Licensor processes it only to provide the service, under a data processing agreement (DPA) [to be drafted]                                                                                                                                              |
| D.3 Service levels           | [Uptime target, service credits; none until measured]                                                                                                                                                                                                                              |
| D.4 Security                 | [Hosting regions, subprocessors list, encryption, backup and point-in-time-recovery retention, incident-notification timelines]                                                                                                                                                    |
| D.5 Acceptable use           | [Acceptable use policy: no abuse, no illegal content, no attacks from the service]                                                                                                                                                                                                 |
| D.6 Data export and deletion | During the term, and for [30] days after it ends, the Customer can export its database (`pg_dump` format), storage objects and configuration. After that the Licensor deletes Customer Data, except backups that age out under the retention schedule and data it must keep by law |
| Price                        | Per Order or plan page: [base fee + usage]                                                                                                                                                                                                                                         |
| Suspension                   | For non-payment after notice, or for an immediate security risk (clause 9.3)                                                                                                                                                                                                       |
| Liability                    | Clause 13, plus service credits as the sole remedy for missed service levels [counsel]                                                                                                                                                                                             |
