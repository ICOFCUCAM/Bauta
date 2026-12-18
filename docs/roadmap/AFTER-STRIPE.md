# To add back after Stripe

Things removed from the website and docs because they pointed at the GitHub repository, which is now
private, or at things that don't exist yet. Each one is worth bringing back in a new form once
**Stripe** (checkout, subscriptions and the customer portal) is in place. Do these at the end, after
the Stripe work.

This file is internal: `docs/roadmap/` is not published on the website.

What must be finished **before** Stripe is fully configured is in [BEFORE-STRIPE.md](BEFORE-STRIPE.md).

## Add back

| #   | Removed (where, commit)                                                                                                        | Was                                                                       | Add back as                                                                                                                                                                                                       | Needs first                                             |
| --- | ------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------- |
| 1   | Header "GitHub" button, every page (`726e052`)                                                                                 | Link to the repository                                                    | **"Pricing"** or **"Get a licence"** button, to the pricing page and Stripe Checkout                                                                                                                              | Pricing page, Stripe Checkout                           |
| 2   | Footer "View the source on GitHub" button (`726e052`)                                                                          | Link to the repository                                                    | **"Buy a licence"** / **"Start with Developer"** button                                                                                                                                                           | Same as 1                                               |
| 3   | Footer → Resources → "Support" (`726e052`)                                                                                     | GitHub issues                                                             | **Support** page: support address or ticket form, plus a **"Manage billing"** link to the Stripe customer portal for paying customers                                                                             | A support address; Stripe customer portal               |
| 4   | Footer → Project → "License" (`726e052`)                                                                                       | The Apache-2.0 `LICENSE` file                                             | **"Licensing"** page: editions, what customers own and don't, the Apache-2.0 boundary, third-party notices (see `docs/licensing/WEBSITE_LICENSING_CHANGES.md`, W3 and W9, on branch `bauta/licensing-transition`) | The licence switch (legal name, address, governing law) |
| 5   | Footer → Resources → "Roadmap" (`726e052`); roadmap and design-note links inside the docs, now shown as plain text (`eae23b7`) | `docs/roadmap/REGISTER.md` and `docs/roadmap/designs/*` in the repository | A curated public **Roadmap** page (what's coming, without internal notes)                                                                                                                                         | Decide what to make public                              |
| 6   | Footer → Developers → "GitHub" (`726e052`)                                                                                     | The repository                                                            | Link to the **public SDK repository** (Apache-2.0 client libraries) or to the package registries                                                                                                                  | Create the SDK repository, or publish the SDKs          |

## Replace (still on the site, but they don't work for the public)

| #   | Where                                                                                               | Now                                                | Replace with                                                                                                                              | Needs first                                                                                                       |
| --- | --------------------------------------------------------------------------------------------------- | -------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------- |
| 7   | Homepage "Start building" quick start; `/docs/quick-start` (from README "Quick start")              | `git clone https://github.com/ICOFCUCAM/stopalava` | The licensed install: buy or start a plan → licence key → `bauta deploy init` pulling the image from the private registry (or a download) | Stripe; licence keys; private registry (`docs/licensing/LICENCE_TRANSITION_PLAN.md` §5A, on the licensing branch) |
| 8   | SDK install steps: `/docs/client-python`, `/docs/client-dart`, `/docs/client-swift`, `/docs/client` | Install from the GitHub repository                 | Install from npm, PyPI, pub.dev and Maven, or from the public SDK repository                                                              | Same as 6                                                                                                         |
| 9   | Footer base line                                                                                    | "Apache-2.0 · Bauta"                               | "© 2026 Wankong LLC. Bauta is proprietary software."                                                                                      | The licence switch                                                                                                |

## Add new, required by Stripe

Stripe expects these on the website of a business that takes payments. None exist yet.

| #   | Page                                                                                                                                                                     | Notes                                                                                                                                                                                                                                          |
| --- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 10  | **Pricing**: done, at `/pricing` (Developer $0, Self-Hosted $149/month per production installation billed annually or $179 month to month, Enterprise from $1,500/month) | Wire the buttons: Self-Hosted's "Online checkout opens soon" becomes Stripe Checkout, Enterprise's "Sales contact opens soon" becomes a sales contact; add Cloud when it exists. Plans and prices live in `PLANS` in `scripts/site-pages.mjs`. |
| 11  | **Terms**                                                                                                                                                                | The licence agreement and terms of sale, after counsel's review                                                                                                                                                                                |
| 12  | **Privacy policy**                                                                                                                                                       | What the website, checkout and licence activation collect (licence activation sends no customer data)                                                                                                                                          |
| 13  | **Refund and cancellation policy**                                                                                                                                       | How subscriptions end and renew (licence draft clause 7)                                                                                                                                                                                       |
| 14  | **Contact**                                                                                                                                                              | A business contact address, shown in the footer                                                                                                                                                                                                |

## Left out of the gap batches

Worth building, but they need something that needs the owner's approval first.

| #   | What                                                                                           | Why it waits                                                                                                                                      |
| --- | ---------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------- |
| 15  | Pipelines into an **analytics (Iceberg) bucket**, and into BigQuery (Integrations → Pipelines) | Needs Parquet and Avro writers, which means new npm dependencies, a change to the package metadata; pipelines already send to PostgreSQL and HTTP |

## Not adding back

| Removed                                                                       | Why not                                                                                   |
| ----------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------- |
| Footer → Project → "Contributing" (`726e052`)                                 | Bauta doesn't take outside contributions. A public SDK repository can have its own guide. |
| Link to the screenshot script (`726e052`)                                     | Internal tooling; the note now says the screenshots are captured from the product itself. |
| "Open source" wording (`be2d407`)                                             | Not accurate: Bauta is proprietary.                                                       |
| Release procedure (`docs/releasing.md`), not published in `/docs` (`eae23b7`) | Internal maintainer process.                                                              |
