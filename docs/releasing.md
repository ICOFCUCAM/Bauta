# Releasing

A release is a git tag `vX.Y.Z`. Pushing it runs `.github/workflows/release.yml`:

| Job             | Publishes                                                                                                                                                          |
| --------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Container image | `ghcr.io/icofcucam/bauta:X.Y.Z` (amd64 and arm64, with provenance and an SBOM) and a GitHub release with generated notes                                           |
| npm             | [`@bauta/client`](../packages/client) (the JavaScript/TypeScript client) and [`bauta`](../package.json) (the server and the `bauta` CLI), both with npm provenance |

## Steps

```bash
node scripts/version.mjs 0.17.0     # sets the version in every package and src/version.ts
# add a "## [0.17.0]" section to CHANGELOG.md, then commit
git tag v0.17.0 && git push origin main v0.17.0
```

Before publishing, the npm job checks two things:

- **Versions:** the tag matches every package version (`node scripts/version.mjs --check 0.17.0`).
- **Packages work as installed** (`node scripts/check-packages.mjs`):
  - it packs both packages and installs them into a fresh project;
  - it imports the client as an ES module and with `require`, and type-checks it with TypeScript's `node16` and `bundler` resolution;
  - it runs `bauta version` and `bauta init` from the installed package.

CI runs the same check on every push, together with [publint](https://publint.dev) and [Are the types wrong?](https://arethetypeswrong.github.io).

## One-time npm setup

1. **Create the npm organisation:** on npmjs.com, create the (free) organisation **`bauta`**, so the `@bauta` scope exists. The unscoped name `bauta` is free too.
2. **Create a token:** a granular access token with **read and write** permission for packages in the `bauta` org, plus the `bauta` package.
3. **Store the token:** in the GitHub repository, go to Settings → Environments, create an environment **`npm`** (optionally requiring a reviewer), and add the secret **`NPM_TOKEN`**.

Without `NPM_TOKEN`, the release still publishes the container image; the npm job only warns.

After the first publish you can switch to npm **trusted publishing**. On each package's settings page, trust `ICOFCUCAM/bauta` and `.github/workflows/release.yml`, then remove the token.

## What's in each package

- **`@bauta/client`:** no dependencies, ESM and CommonJS builds, and type declarations for both. Node 20+, browsers, Deno and Bun.
- **`bauta`:** contains:
  - the server: `npx bauta start`, or `node node_modules/bauta/dist/index.js` with environment variables;
  - the migrations, Sentinel rules, the Edge Functions runtime and Studio;
  - the CLI.

  It depends on `deno` for Edge Functions and on `sharp` for image transformations; both install prebuilt binaries for the platform.
