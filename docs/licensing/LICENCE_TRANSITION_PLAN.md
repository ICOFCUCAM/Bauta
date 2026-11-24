# Licence transition plan: Apache-2.0 to proprietary

**Status:** proposal for owner approval. Nothing here has been carried out. Not legal advice; counsel
should confirm §1 and §2 in particular.

## 0. Owner decisions (2026-11-24)

| Decision                                         | Status                                                                                                                                                                              |
| ------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Make the GitHub repository private               | **Done** by the owner on 2026-11-24 (confirmed at 19:1x UTC: the API reports `private`, and the public page and raw files return 404).                                              |
| SDKs stay permissive (§4, option B)              | **Approved.** The `@stopalava/client`, Python, Dart, Kotlin and Swift clients keep Apache-2.0. Only the server, Studio, CLI, website, Sentinel rules and images become proprietary. |
| Copyright holder, jurisdiction, other agreements | Still needed before the licence switch (§3, steps 1–2)                                                                                                                              |

**Apache-2.0 boundary (recorded instead of a tag).** Public branch heads on 2026-11-24, just before the repository was made private:

| Commit                                                                                                                                                                         | Branch                                |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------- |
| `be2d4075db5c`                                                                                                                                                                 | `main` (the boundary for the product) |
| `2ebbbc48bd2d`                                                                                                                                                                 | `stopalava/platform-wide-remediation` |
| `5071dc8b54b6`                                                                                                                                                                 | `swift-client-wip`                    |
| `be2af9f2ca13`, `cbd3f8952ae0`, `3d05f4cdf203`, `c921b18e02c3`, `4db61972a117`, `f57148720a3d`, `da8120852d79`, `cf904f9f1d3b`, `1ef9c5b11c74`, `1c352cd62066`, `47e0185784bf` | the 11 `dependabot/*` branches        |

These commits, and everything before them, stay available under Apache-2.0 to anyone who obtained them.

**What going private changed (checked 2026-11-24):**

1. **CI minutes.** Private repositories use the account's Actions minutes, and macOS minutes count 10×. **Handled:** the macOS Swift job now runs on pushes to `main` only; pull requests run the Linux Swift job.
2. **CodeQL.** GitHub turned code scanning off when the repository went private (the API answers "Code scanning is not enabled"); it needs GitHub Advanced Security. **Handled:** CodeQL still runs the `security-extended` queries, but no longer uploads. Results are kept as a run artifact and listed in the run summary, and any error-level finding fails the job. If GHAS is licensed later, restore the upload.
3. **Deploys.** **Checked:** deploypro still builds from the private repository (`stopalava-bb8cb1d9`, `main` at `be2d407`, ready and live).
4. **SDK installation from GitHub stops working for the public:**
   - the Swift Package URL (`Package.swift`, `clients/swift/README.md`);
   - `pip install git+https://…` (Python);
   - the Dart git dependency;
   - `npm pack` from a clone.

   Permissive SDKs only help customers if they can get them. Choose one:
   - **(a)** publish the SDKs to npm, PyPI, pub.dev and Maven Central (needs those accounts and your go-ahead to publish);
   - **(b)** keep a separate **public** repository containing only `packages/client` and `clients/*` under Apache-2.0, which also serves the Swift package.

   Option (b) fits "private product, permissive SDKs" best and also gives Swift a home.

5. **Public links.** The homepage, README badges and SDK READMEs link to the repository (WEBSITE_LICENSING_CHANGES.md, W8, W10, W11). They will return 404 to visitors.
6. **Stars and watchers.** GitHub removes them when a repository goes private (currently 0, 0).

## 1. What cannot change: rights already granted

Apache-2.0 §2 grants every recipient "a perpetual, worldwide, non-exclusive, no-charge, royalty-free,
**irrevocable** copyright license" to reproduce, modify and distribute the Work. §3 adds a matching
patent licence. Replacing the `LICENSE` file:

- **does not** withdraw those rights from anyone who already received the code;
- **does not** stop them from redistributing it or building on it, under Apache-2.0;
- **does** let the copyright holder license _new_ versions on different terms, and stop offering the
  old ones.

The only way Apache-2.0 rights end is under its own terms. For example, §3 ends a recipient's patent
licence if they sue over patents in the Work. This plan relies on no such mechanism and does not try
to revoke anything.

## 2. Inventory of historical distributions

| Distribution                                                                                                 | Exists?                      | Evidence                                                                                                                                                             | Licence going forward                                                  |
| ------------------------------------------------------------------------------------------------------------ | ---------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------- |
| Public GitHub repository, `main` (commits `7665859` … `be2d407`, from 2026-11-23)                            | **Yes**                      | Repository public since 2026-11-23 08:20 UTC; `LICENSE` is Apache-2.0 from the first commit                                                                          | Every published commit stays **Apache-2.0** for anyone who obtained it |
| Public branches: `stopalava/platform-wide-remediation` (to `2ebbbc4`), `swift-client-wip`, 11 `dependabot/*` | **Yes**                      | `git ls-remote`                                                                                                                                                      | **Apache-2.0**, same as above                                          |
| Git tags                                                                                                     | No                           | 0 tags locally and on GitHub                                                                                                                                         | —                                                                      |
| GitHub releases and source archives (release zips and tarballs)                                              | No                           | 0 releases. GitHub still serves on-demand archives of any public commit, which are Apache-2.0 like the commits.                                                      | —                                                                      |
| npm (`stopalava`, `@stopalava/client`), PyPI, pub.dev, Maven Central                                         | No                           | All 404 or zero results                                                                                                                                              | —                                                                      |
| Container images (`ghcr.io/icofcucam/stopalava`)                                                             | No, as far as can be seen    | The release workflow never ran; CI does not push; anonymous access refused. **Owner to confirm** in GitHub Packages.                                                 | If one exists, it is Apache-2.0 for its holders                        |
| Website and Studio code served to browsers (deploypro previews)                                              | **Yes**                      | For example `stopalava-be07530c.deploys.deploypro.us`                                                                                                                | The JavaScript and CSS delivered so far are Apache-2.0                 |
| Clones, forks, archives by third parties                                                                     | **Unknown**                  | 0 forks and 0 stars reported. Clone counts aren't visible to this session. Software Heritage and the GitHub Archive Program may have captured the public repository. | **Assume copies exist.** They stay Apache-2.0.                         |
| Customer or contributor agreements                                                                           | None found in the repository | —                                                                                                                                                                    | Owner to confirm (LICENSING_AUDIT.md, open question 4)                 |

**Bottom line:** everything up to the switch commit is, and stays, available under Apache-2.0 to
whoever has it. The proprietary licence can apply only to:

1. changes written after the switch, and
2. the combined new versions the owner distributes from then on.

Anyone may still fork the last Apache-2.0 commit. This is a business risk, not a legal defect. The
proprietary product's value then rests on new features, the Sentinel rule feed, support, Cloud
operations and the brand.

## 3. The switch, step by step

Each step needs owner approval. Steps 1–3 are the preconditions the brief set ("establish ownership
before publishing a new licence").

1. **Establish ownership.** Confirm the copyright holder's legal identity. If it is a company, get a
   written assignment from the individual. Gather the records in COPYRIGHT_PROVENANCE.md §4.
2. **Legal review.** Have counsel review PROPRIETARY_LICENCE_DRAFT.md and decide the questions marked
   `[Counsel: …]`, including the AI-authorship question.
3. **Decide visibility.** Recommended: **make the GitHub repository private** before the first
   proprietary commit.
   - A public repository with a proprietary licence is "source-available". Its code stays copyable
     in practice, and trade-secret protection becomes impossible.
   - Making the repository private does not affect copies people already have, which is fine (§1).
   - Before doing so, check that deploypro, CI and Dependabot keep working with a private repository.
4. **Mark the boundary.** Record the last Apache-2.0 commit, `[LAST APACHE COMMIT]`, and add an
   annotated tag on it, for example `apache-2.0-final`.
   - The tag is **added**, not rewritten. It records exactly what was published under Apache-2.0,
     which protects both the owner and recipients.
   - Optionally, keep a public read-only archive of that commit, for transparency.
5. **Switch commit** (a normal commit; no history rewrite, no force-push). It should:
   - replace `LICENSE` with the approved proprietary licence (or a short licence notice that points to
     the full agreement);
   - add `NOTICE` (COPYRIGHT_PROVENANCE.md §5) and `THIRD_PARTY_NOTICES.txt`;
   - change the licence field in `package.json`, `packages/client/package.json`,
     `clients/python/pyproject.toml` and the Kotlin POM to `"UNLICENSED"` (npm's value for "no
     licence granted") or `LicenseRef-Stopalava-Proprietary`, as the SDK decision (§4) requires;
   - set `"private": true` on the root `package.json`, so `npm publish` cannot publish it by accident;
   - change the Dockerfile label to `org.opencontainers.image.licenses="LicenseRef-Stopalava-Proprietary"`
     and copy `LICENSE`, `NOTICE` and `THIRD_PARTY_NOTICES.txt` into the image;
   - make the README, `docs/features.md` and the homepage footer changes in
     WEBSITE_LICENSING_CHANGES.md;
   - replace `CONTRIBUTING.md` with the internal version in §5;
   - update the CHANGELOG with a "Licence" entry that states the boundary.
6. **Release process.**
   - Before publishing any image or package, decide what the release workflow should publish and
     where, for example a private registry for Enterprise images.
   - Don't push public images of proprietary versions by default.
   - Add the copyleft check from THIRD_PARTY_LICENCES.md §3.5 to CI.
7. **Communicate.** A short notice on the website and in the README (if public): which version was
   the last Apache-2.0 one, what licence applies from which version, and how to buy a licence.
   Customers who built on the Apache versions keep their rights. Say so plainly; it builds trust.

## 4. SDK licensing options (owner decision)

| Option                                                    | Effect                                                                                                                                                           | Recommendation                                                                        |
| --------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------- |
| A. Proprietary, same as the server                        | Customers need a licence to embed the SDK in apps they ship to their own users. Every mobile and web app built on Stopalava would redistribute proprietary code. | Not recommended: it adds friction to every customer's app store and npm distribution. |
| B. **Permissive (MIT or Apache-2.0), server proprietary** | Customers embed and ship the SDKs freely. The server, Studio, Sentinel and the rule feed carry the commercial value.                                             | **Recommended.** This is common practice for commercial backends.                     |
| C. Proprietary with a redistribution grant                | Allows embedding and redistributing compiled apps, nothing else.                                                                                                 | Possible, but the licence is more complex for little gain.                            |

## 5. Proposed internal CONTRIBUTING.md (replaces the open-contribution guide)

```markdown
# Contributing to Stopalava

Stopalava is proprietary software owned by [COPYRIGHT HOLDER]. We do not accept unsolicited outside
contributions, and pull requests from outside the team will be closed without review.

Contributions from employees and contractors are made under their employment or contractor
agreement, which assigns the work to [COPYRIGHT HOLDER].

Found a security issue? See SECURITY.md. Have feedback or a feature request? Contact [CONTACT EMAIL].

## Development setup

(… the existing technical sections, unchanged …)
```

`CODE_OF_CONDUCT.md` can stay; it governs behaviour, not licensing. If the repository becomes private,
remove the "Contributing" link from the public website footer.

## 5A. Offering and licensing system (owner proposal, 2026-11-24)

### Editions

| Edition         | Who runs it                                                                 | Customer gets                                                                                                | Licence schedule                   |
| --------------- | --------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------ | ---------------------------------- |
| Developer       | Customer                                                                    | Building and testing; [limited production]                                                                   | A                                  |
| **Self-Hosted** | Customer, on a VPS, dedicated server or private cloud                       | Licensed software, signed updates, security patches, support. Customer controls its data and infrastructure. | B                                  |
| **Enterprise**  | Customer, on dedicated infrastructure                                       | Multiple environments, high availability, disaster recovery, advanced security and enterprise support        | C                                  |
| **Cloud**       | Stopalava's operator (you): infrastructure, backups, upgrades, availability | Projects by subscription; no copy of the software                                                            | D (draft until the service exists) |

### Customer installation journey

| Step                         | What happens                                                                                  | Exists today                                                                                                                      | To build                                                                                                                                                             |
| ---------------------------- | --------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1. Purchase                  | Customer picks an edition                                                                     | —                                                                                                                                 | Checkout or order form, customer accounts                                                                                                                            |
| 2. Register the installation | An installation-specific, signed licence file is issued                                       | —                                                                                                                                 | Licence issuer: signing key kept offline or in a KMS, licence records, transfer and deactivation                                                                     |
| 3. Connect the server        | Docker / Compose / wizard                                                                     | `stopalava deploy init` writes a hardened Compose deployment (Caddy HTTPS, PostgreSQL, secrets, backups)                          | Fetch the licensed image from a **private registry** with the customer's credentials; an interactive wizard                                                          |
| 4. Activate                  | The server verifies the licence and enables entitlements                                      | —                                                                                                                                 | Offline signature check at start-up and daily; feature entitlements; instance count; status in Studio and `doctor`                                                   |
| 5. Operate independently     | Database, APIs, auth, storage, realtime, Sentinel and Studio on the customer's infrastructure | Yes                                                                                                                               | —                                                                                                                                                                    |
| 6. Updates                   | Signed updates and patches                                                                    | `stopalava upgrade` (preflight, safety backup, rehearsal, automatic rollback); signed Sentinel rule feed with rollback protection | Image signature verification in `upgrade` (cosign or Sigstore attestations are already produced by the unused release workflow); entitlement-gated access to updates |

### Licence protection: design rules

These match clause 4A of the licence draft.

- **Signed licence files** (Ed25519), verified locally. The licensing server is needed only to issue and renew licences, never to keep running.
- **Time-bounded entitlements with a grace period** ([30] days). On expiry: updates, the rule feed and support stop, but **the customer's backend keeps serving**.
- **Offline activation**, for networks without internet: a licence file uploaded through the CLI or Studio.
- **Installation identity:** a random ID created at install time and stored in the database. Not a hardware fingerprint, so restores and migrations don't break it.
- **Transfer and deactivation** through the customer portal or the CLI.
- **No telemetry of Customer Data** and no remote-access channel. Renewal sends only the installation ID, licence ID, version and the counts the licence needs.
- **No kill switch**, and no obfuscation that would hinder the customer's security review (Enterprise source access, Schedule C, clause C.5).

### Stopalava Deployment Manager

Most of it exists in the CLI already:

| Capability                                            | Status                                                                     |
| ----------------------------------------------------- | -------------------------------------------------------------------------- |
| Download the licensed installation package            | To build (private registry, customer portal)                               |
| Install on Ubuntu servers; deploy through Docker      | Exists (`deploy init`, Docker Compose)                                     |
| Configure domains and TLS                             | Exists (`--domain`, Caddy with automatic HTTPS)                            |
| Connect external PostgreSQL and S3-compatible storage | Exists (`DATABASE_URL`, S3 storage backend)                                |
| Configure backups                                     | Exists (scheduled encrypted backups, restore tests, PITR, off-site copies) |
| Manage updates                                        | Exists (`stopalava upgrade`, rollback)                                     |
| Monitor installation health                           | Exists (`check`, `doctor --remote`, observability, alerts)                 |
| Renew licences                                        | To build (with the licence system)                                         |
| Restore deployments                                   | Exists (`restore-backup`, PITR)                                            |
| Guided wizard and portal UI                           | To build                                                                   |

A deployment marketplace (choosing an infrastructure provider) can come after the portal.

### Before building

1. The licence switch itself (§3).
2. A private container registry for licensed images, plus the decision on where customers download from.
3. The SDK distribution choice (§0, item 4).

Build order proposal:

1. Licence file format and verifier in the server.
2. Studio and CLI licence status.
3. Issuer tool.
4. Private-registry delivery.
5. Customer portal.

## 6. What this plan does not do

It does not:

- delete or move tags;
- rewrite history or force-push;
- remove third-party notices;
- relicense anyone else's work;
- claim ownership of third-party components;
- publish the licence before ownership is established;
- promise legal outcomes.
