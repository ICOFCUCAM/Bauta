# Website and brand licensing changes

**Status:** proposed changes for owner approval. Nothing has been changed on the website, in the
README or in any package.

**Already done (2026-11-24, commit `be2d407`, deployed):** "open source" was removed from the README
tagline, the package description, the homepage meta and footer, and the platform pages. A search of
the site, README, docs and SDK READMEs finds no other "open-source backend", "open-source
self-hosting", "open-source project" or "community source" wording. The only remaining use is
`docs/supabase-comparison.md:3`, which accurately describes _Supabase's_ stack and can stay.

## 1. Positioning line

> **An independent backend infrastructure platform built for security, control and ownership.**

"Ownership" must not read as ownership of Stopalava itself. Wherever the line appears, the next
sentence should say what the customer owns, for example:

> Your data and your infrastructure stay yours. Stopalava is licensed software you deploy and operate
> where you choose.

## 2. Proposed edits

| #   | Where                                                                                                                    | Current                                                                                 | Proposed                                                                                                                                                                                                                                                                                                                                       |
| --- | ------------------------------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| W1  | `site/index.html:9`, meta description                                                                                    | "…with Sentinel security in every request. Self-hosted, on infrastructure you control." | "An independent backend infrastructure platform built for security, control and ownership: PostgreSQL, REST and GraphQL APIs, authentication, storage, realtime and Edge Functions, with Sentinel security in every request. Licensed for deployment on infrastructure you control."                                                           |
| W2  | `site/index.html:1325`, footer                                                                                           | "Apache-2.0 · Stopalava"                                                                | "© 2026 Wankong LLC. Stopalava is proprietary software. · Stopalava v…"                                                                                                                                                                                                                                                                        |
| W3  | `site/index.html:1320`, footer "License" link                                                                            | Links to the Apache `LICENSE` on GitHub                                                 | "Licensing" → a `/licensing` page summarising the editions, the Apache-2.0 boundary (W9) and third-party notices                                                                                                                                                                                                                               |
| W4  | `site/index.html:1319`, footer "Contributing"                                                                            | Link to `CONTRIBUTING.md`                                                               | Remove (contributions closed; LICENCE_TRANSITION_PLAN.md §5)                                                                                                                                                                                                                                                                                   |
| W5  | `site/index.html:1041-1044`, Self-hosting section                                                                        | "Stopalava is software you run, not a service you rent."                                | "Stopalava is licensed software you deploy on your own infrastructure. One command writes a hardened Docker Compose deployment for your server. Your data never leaves infrastructure you chose." (Revisit once Stopalava Cloud exists: "not a service you rent" would then be false.)                                                         |
| W6  | `site/index.html:403`, hero figcaption                                                                                   | "Everything is self-hosted with Docker, on your infrastructure, with your data."        | Keep. It describes deployment and data, not ownership of the software.                                                                                                                                                                                                                                                                         |
| W7  | Hero headline: "Your backend. Your infrastructure. Your control."                                                        | —                                                                                       | Keep. "Your backend" means the customer's application backend, not the Stopalava software. If counsel prefers no ambiguity: "Your applications. Your infrastructure. Your control."                                                                                                                                                            |
| W8  | `site/index.html:1203-1216`, "Start building", `git clone https://github.com/ICOFCUCAM/stopalava`                        | Public clone instructions                                                               | Once the repository is private: "Request a licence" / "Start with Developer" with installation from the licensed registry. The clone command will stop working for the public.                                                                                                                                                                 |
| W9  | New `/licensing` page                                                                                                    | —                                                                                       | Editions (Developer, Enterprise; Cloud "coming later" only if planned); what customers own (their data, applications, deployment) and what they don't (the software and source); the Apache-2.0 boundary ("versions up to `[LAST APACHE COMMIT]` remain available under Apache-2.0 to those who received them"); third-party notices; contact. |
| W10 | 33 links to `github.com/ICOFCUCAM/stopalava/...` (docs, changelog, roadmap, issues, security policy, screenshots script) | Public GitHub                                                                           | If the repository goes private, all of them break. Host the docs, changelog and security policy on the website (for example `/docs/...`), and replace "Support → GitHub issues" with a support address. Remove the roadmap and screenshots-script links.                                                                                       |
| W11 | Header "GitHub" button (`site/index.html:72`)                                                                            | Links to the repository                                                                 | Remove, or replace with "Contact sales" / "Get a licence".                                                                                                                                                                                                                                                                                     |
| W12 | `README.md:11`, `README.md:187-189`                                                                                      | Apache-2.0 badge and "License" section                                                  | Remove the badge. "Licence: proprietary. Copyright © 2026 Wankong LLC. See LICENSE and NOTICE. Versions up to `[LAST APACHE COMMIT]` were published under Apache-2.0."                                                                                                                                                                         |
| W13 | `README.md:5` tagline                                                                                                    | "The backend on PostgreSQL that defends itself."                                        | Keep, and add the positioning line (§1) beneath it.                                                                                                                                                                                                                                                                                            |
| W14 | `docs/features.md:8`                                                                                                     | "License: Apache-2.0"                                                                   | "Licence: proprietary (see LICENSE). Third-party components keep their own licences."                                                                                                                                                                                                                                                          |
| W15 | Platform pages (`scripts/site-pages.mjs`), Self-hosting page                                                             | "Your infrastructure. _Your data._"                                                     | Keep. Add one line to the page: "Self-hosted installations are licensed per deployment; see Licensing."                                                                                                                                                                                                                                        |
| W16 | "Managed operations"                                                                                                     | —                                                                                       | Don't advertise managed operations yet. No managed service exists. Emphasise the operations tooling that does exist: backups, point-in-time recovery, monitoring, upgrades and diagnostics.                                                                                                                                                    |

## 3. Architecture tiers (from the owner's note)

The tiers describe the **logical** architecture. They don't mean four separately deployed systems.
In the default deployment, the services and Sentinel run in one server process, beside PostgreSQL,
on the customer's host.

1. **Database:** PostgreSQL, the foundation for application data.
2. **Services:** Auth, Storage, Realtime, Edge Functions and Webhooks.
3. **Security:** Sentinel, request inspection and security enforcement.
4. **Infrastructure:** customer-controlled hosting: deployment, data ownership and operations.

**Proposed caption** under any tiered drawing (the archived stepped-foundation hero in
`design/hero-foundation/`, or a future one):

> A logical view: in a standard deployment the services and Sentinel run together in one Stopalava
> server, beside your PostgreSQL database, on infrastructure you control.

### Implementation requirements, checked against the current homepage hero

| Requirement                                                                                      | Current hero (framed card, restored in `be2d407`)                                                                                                                                                                                                                                        | Status   |
| ------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------- |
| Five service ports correspond to the five real services, with no misleading icons or connections | Five service cards: Auth (users and access), Storage (files and objects), Realtime (events and presence), Edge Functions (server-side logic), Webhooks (database events). These match the five services in `src/`.                                                                       | Meets it |
| Moving light is decorative only                                                                  | All motion is CSS (`hx-comet`, `hx-ping`, `hx-led`, `hx-breathe`, `pkt`). The drawing's icons are `aria-hidden`, and a figcaption describes the request path in text. No content or state depends on the animation, and Sentinel's enforcement is server-side and unrelated to the page. | Meets it |
| All motion respects `prefers-reduced-motion`                                                     | `site.css:1764` turns off all animations and transitions under `reduce`; the packets and pulses are also hidden (`site.css:2422`, `2764`). Entrance animations run only under `no-preference` (`site.css:3363`).                                                                         | Meets it |

If the stepped-foundation (four-tier) hero is brought back, it should be checked against the same three
rows, and the caption above added. That design is archived, not live, so this proposal changes
nothing on the site.

## 4. Editions on the website (owner proposal, 2026-11-24)

The pricing or editions section should present **Self-Hosted** (customer infrastructure), **Enterprise**
(advanced deployment) and, only once it exists, **Cloud** (operated by Stopalava). Each should state
plainly what the customer controls (data, infrastructure) and what Stopalava provides (licensed
software, updates, support). The terms behind them are Schedules B, C and D of the licence draft.

**Images:** the data-centre photos in the proposal mock-up come from third-party sites (linkedin.com,
runtimewire.com, netactuate.com). They are someone else's copyright. Don't use them on the website
unless they are licensed, for example from a stock library under a commercial licence. Better: use the
site's own drawings, consistent with the architecture art.
