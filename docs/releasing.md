# Releasing

A release is a git tag `vX.Y.Z`. Pushing it runs `.github/workflows/release.yml`:

| Job             | Publishes                                                                                                                                                                   |
| --------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Container image | `ghcr.io/icofcucam/bauta:X.Y.Z` (amd64 and arm64, with provenance and an SBOM), the signed `release.json` and `release.json.sig`, and a GitHub release with generated notes |
| npm             | [`@bauta/client`](../packages/client) (the JavaScript/TypeScript client) and [`bauta`](../package.json) (the server and the `bauta` CLI), both with npm provenance          |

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

## Signed releases

The image job also signs a release manifest for `bauta upgrade` (see [Signed updates](security.md#signed-updates)): `release.json` (version, release sequence, image and digest) and `release.json.sig`, attached to the GitHub release. The sequence is `major·1,000,000 + minor·1,000 + patch`, so it always grows with the version.

One-time setup, by Wankong LLC:

1. **Create the key** on an offline machine: `node scripts/sign-release.mjs keygen --out release-private.pem --kid bauta-release-2026`. It prints the key's fingerprint and a line to add.
2. **Pin it:** add the printed line to `RELEASE_KEYS` in `src/ops/release-keys.ts` and release a version with it. Only binaries that pin the key verify releases signed by it.
3. **Give the workflow the key:** in the repository settings, add the secret **`RELEASE_SIGNING_KEY`** (the PEM file's contents) and the variable **`RELEASE_KEY_ID`** (the `--kid`).

Without them, the release still publishes, with a warning that it is unsigned: production deployments will refuse to upgrade to it. To sign by hand (e.g. with a key kept offline), after the image is pushed:

```bash
node scripts/sign-release.mjs sign --version 0.17.0 --digest sha256:… --kid bauta-release-2026 \
  --key release-private.pem --out release.json        # writes release.json and release.json.sig
node scripts/sign-release.mjs verify release.json --public-key <raw public key>
```

and attach both files to the GitHub release. To rotate the key, pin the new key next to the old one, release, then sign with the new key; remove the old key from a later release.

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
