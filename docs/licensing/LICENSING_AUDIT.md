# Stopalava licensing audit

**Status:** draft for owner review. This is an engineering and records audit, not legal advice. Before
anything in it is acted on, a qualified lawyer in the copyright holder's jurisdiction should review it.

**Audited:** repository `ICOFCUCAM/stopalava`, `main` at `be2d407`, plus every branch on GitHub, on 2026-11-24.

**Method:** git history, the GitHub REST API (repository, tags, releases, forks, pull requests,
contributors, workflow runs), the public package registries, the installed dependency tree, the
Dockerfile and the CI workflows. Anything that could not be checked is marked **unverified**.

## 1. Findings at a glance

| #   | Finding                                                                                                                                                                                                                                                                            | Consequence                                                                                                                                                          |
| --- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| F1  | The repository was **public** on GitHub from its creation (2026-11-23 08:20 UTC) until it was made private on 2026-11-24.                                                                                                                                                          | Its contents have been distributed to the public.                                                                                                                    |
| F2  | `LICENSE` is the Apache License 2.0, unchanged since the first commit (`7665859`, 2026-11-23 08:01 UTC). The README, homepage footer, `docs/features.md`, five package manifests and the Docker image label all say Apache-2.0.                                                    | Everything published so far was offered under Apache-2.0. Apache-2.0 §2 makes that grant **perpetual and irrevocable** (see LICENCE_TRANSITION_PLAN.md).             |
| F3  | No git tags, no GitHub releases. The release workflow has never run.                                                                                                                                                                                                               | There are no formal releases to list. Every publicly pushed commit is still a distribution in its own right.                                                         |
| F4  | Nothing is on npm (`stopalava`, `@stopalava/client`), PyPI, pub.dev or Maven Central (`io.github.icofcucam`). All returned 404 or zero results.                                                                                                                                    | There are no package-registry distributions to account for.                                                                                                          |
| F5  | No container image has been published. The release workflow (the only path that pushes to `ghcr.io`) never ran. CI builds with `push: false`. An anonymous pull token for `ghcr.io/icofcucam/stopalava` was refused.                                                               | No official Docker image exists. **Partly unverified:** a private package would also refuse anonymous access, so the owner should confirm in GitHub → Packages.      |
| F6  | 14 public branches: `main`, `stopalava/platform-wide-remediation`, `swift-client-wip` and 11 `dependabot/*` branches.                                                                                                                                                              | Every one of them was published under Apache-2.0.                                                                                                                    |
| F7  | 0 forks and 0 stars, per the API. Clone and traffic statistics are not available to this session.                                                                                                                                                                                  | **Unverified:** how many people cloned or downloaded the code. Assume copies exist.                                                                                  |
| F8  | The website and Studio are served from deploypro previews (for example `stopalava-be07530c.deploys.deploypro.us`).                                                                                                                                                                 | The browser code (`site/`, `studio/`) has been delivered to visitors' browsers under Apache-2.0.                                                                     |
| F9  | Commit authors: `icofcucam` (88 commits) and `Claude <noreply@anthropic.com>` (100 commits). 187 of the 188 commits carry `Co-Authored-By: Claude …`. The 13 pull requests (all Dependabot) were never merged.                                                                     | There are no third-party human contributors, so no contributor consent is needed to relicense. There is an **AI-authorship question** (see COPYRIGHT_PROVENANCE.md). |
| F10 | No source file has a copyright header or SPDX tag. There is no `NOTICE` file.                                                                                                                                                                                                      | Ownership is not stated anywhere in the code.                                                                                                                        |
| F11 | No vendored third-party source code was found. The Sentinel rules (`rules/core.json`, 26 rules) and the Studio and site JavaScript are original to this repository.                                                                                                                | Third-party code enters only as dependencies, which are listed in THIRD_PARTY_LICENCES.md.                                                                           |
| F12 | Bundled third-party assets: 5 fonts under the SIL Open Font License 1.1, with licence files in `site/fonts/` and `studio/fonts/`.                                                                                                                                                  | These must keep their OFL licence and notices. They cannot be relicensed.                                                                                            |
| F13 | The production dependency tree has 127 npm packages, all permissive except **libvips (LGPL-3.0-or-later)**, which `sharp` ships as prebuilt binaries. The Docker image also adds Debian packages, including **ffmpeg** (a GPL build in Debian) and the PostgreSQL 17 client tools. | All are compatible with a proprietary product, if their notices and obligations are kept (see THIRD_PARTY_LICENCES.md).                                              |
| F14 | `docs/roadmap/chatgpt-review.md` and three images in `docs/roadmap/images/` were produced by ChatGPT and added by the owner.                                                                                                                                                       | These are output of a third-party AI service. Keep them out of any distributed product.                                                                              |
| F15 | There is no customer, contributor (CLA) or reseller agreement in the repository. **Unverified** whether any exist outside it.                                                                                                                                                      | The owner should confirm that no other agreement grants rights.                                                                                                      |
| F16 | `CONTRIBUTING.md` and `CODE_OF_CONDUCT.md` invite outside contributions. There is no CLA or inbound=outbound clause.                                                                                                                                                               | Any future outside contribution would come in under Apache-2.0 by default (Apache-2.0 §5). Replace this before accepting outside changes.                            |

## 2. What can be relicensed

| Component                                                           | Can future versions be proprietary?        | Notes                                                                                                                                                                |
| ------------------------------------------------------------------- | ------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Server (`src/`, `migrations/`, `runtime/`, `rules/`, `scripts/`)    | **Yes**, for changes made after the switch | Sole author, subject to F9 and COPYRIGHT_PROVENANCE.md. Published versions stay Apache-2.0 for anyone who has them.                                                  |
| Studio (`studio/app`, `studio/*.html/css`, `studio/art`)            | **Yes**, for future versions               | Fonts excluded (OFL).                                                                                                                                                |
| Website (`site/`)                                                   | **Yes**, for future versions               | Fonts excluded (OFL).                                                                                                                                                |
| SDKs (`packages/client`, `clients/{python,dart,kotlin,swift}`)      | **Yes**, but see the recommendation        | SDKs are the integration surface customers embed in their own apps. A restrictive SDK licence makes adoption harder. LICENCE_TRANSITION_PLAN.md §4 proposes options. |
| Documentation (`docs/`, README)                                     | **Yes**                                    | `docs/roadmap/chatgpt-review.md` and its images should not be distributed (F14).                                                                                     |
| Fonts                                                               | **No**                                     | OFL-1.1. They may be bundled with proprietary software but stay OFL.                                                                                                 |
| npm, Debian, Deno, PostgreSQL and SDK dependencies                  | **No**                                     | They keep their own licences. Stopalava may distribute them alongside its proprietary code under their terms.                                                        |
| Anything already published (every commit on the 14 public branches) | **No, not retroactively**                  | The Apache-2.0 grants already made cannot be withdrawn. See LICENCE_TRANSITION_PLAN.md.                                                                              |

## 3. Current Apache-2.0 statements (to change once approved)

| Location                                                                     | Current text                                                 |
| ---------------------------------------------------------------------------- | ------------------------------------------------------------ |
| `LICENSE`                                                                    | Apache License 2.0 (full text)                               |
| `package.json:36`                                                            | `"license": "Apache-2.0"`                                    |
| `packages/client/package.json:5`, `packages/client/LICENSE`                  | `"license": "Apache-2.0"`, Apache text                       |
| `clients/python/pyproject.toml:10`                                           | `license = "Apache-2.0"`                                     |
| `clients/kotlin/build.gradle.kts:54`, `clients/kotlin/LICENSE`               | POM licence Apache-2.0, Apache text                          |
| `clients/dart/LICENSE`, `clients/swift/LICENSE`                              | Apache text (`pubspec.yaml` has no licence field)            |
| `Dockerfile:17`                                                              | `org.opencontainers.image.licenses="Apache-2.0"`             |
| `README.md:11`, `README.md:187-189`                                          | Licence badge; "License: Apache-2.0"                         |
| `site/index.html:1320`, `site/index.html:1325`                               | Footer "License" link to `LICENSE`; "Apache-2.0 · Stopalava" |
| `docs/features.md:8`                                                         | "License: Apache-2.0"                                        |
| GitHub repository settings                                                   | Detected licence `Apache-2.0` (derived from `LICENSE`)       |
| `CONTRIBUTING.md`, `CODE_OF_CONDUCT.md`, homepage footer "Contributing" link | Open-contribution model                                      |

The wording "open source" was already removed from the README, the package description and the
homepage on 2026-11-24 (`be2d407`). The only remaining use is `docs/supabase-comparison.md:3`. It
describes _Supabase's_ stack, which is accurate and can stay.

## 4. Open questions for the owner (needed before anything changes)

1. **Copyright holder:** **Wankong LLC** (given by the owner on 2026-11-24). Still needed: its
   registered address, the state or country it is organised in, and its registration number. The
   code was committed from the `icofcucam` account, so Wankong LLC should hold a written assignment
   of that work from its individual author (COPYRIGHT_PROVENANCE.md §4).
2. **Jurisdiction and governing law** for the licence.
3. **AI-assisted authorship:**
   - which Claude plan or terms the code was written under (consumer or commercial);
   - whether any other AI tool produced code that was committed;
   - see COPYRIGHT_PROVENANCE.md §3.
4. **Agreements outside the repository:** do any customer, contractor, employer or contributor
   agreements exist? An employment or contractor agreement could assign the work to someone else.
5. **Public copies:**
   - decided 2026-11-24: the repository becomes private (LICENCE_TRANSITION_PLAN.md §0);
   - are there copies you know of (clones by others, archives, and the Software Heritage or
     GitHub Archive Program captures)?
6. **SDK licensing model:** decided 2026-11-24. The SDKs stay permissive (Apache-2.0); see
   LICENCE_TRANSITION_PLAN.md §0.
7. **Stopalava Cloud:** a managed Stopalava service does not exist today. Should the Cloud terms
   stay a draft until the service exists?
