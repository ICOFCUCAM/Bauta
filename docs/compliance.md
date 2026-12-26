# Compliance evidence

An evidence pack is one archive that holds facts collected from your running BautaBase installation for a period: the security gates, the audit log's chain, who has access, how data is protected, what Sentinel saw, what changed, and what software BautaBase is made of. It is signed, so an auditor can check offline that nothing in it was changed after it was made.

A pack is **evidence relevant to** controls in SOC 2, ISO/IEC 27001:2022 and GDPR Article 32. It is not a statement that you comply with any of them, and BautaBase makes no such claim: whether a control is met is for your auditor to judge, together with your own policies, procedures and the parts of your system BautaBase cannot see (your servers' disks, your network, your people).

## Generating a pack

**Studio:** Settings → Compliance. Choose the period (the last 90 days by default; at most 400 days), then **Generate pack**. The pack downloads at once and is listed under **Packs generated**, where the newest 50 can be downloaded again.

**CLI:**

```sh
bauta evidence export --from 2026-10-01 --to 2027-01-01 --out evidence-q4.tar.gz
bauta evidence export --remote --from 2026-10-01      # a linked project (bauta login, bauta link)
```

`--to` defaults to now and `--from` to 90 days before `--to`. The period runs from `--from` up to, not including, `--to`. The CLI verifies the pack after downloading it.

**API:** `POST /admin/v1/compliance/evidence` with `{"from": "…", "to": "…"}` (ISO 8601) answers `201` with the pack's record; `GET /admin/v1/compliance/evidence/{id}/download` returns the archive. See [the API reference](api.md#compliance-evidence).

Only **owners and admins** can generate, list or download packs: the service key, a member with the owner or admin role, or an access token that belongs to one (with `security:read`, and `security:write` to generate). Members with other roles, and tokens with no owner or admin behind them, are refused with `403 owner_or_admin_required`. Generating (`compliance.evidence.export`) and downloading (`compliance.evidence.download`) are recorded in the audit log. The generate entry carries the pack's manifest hash, so the audit log's hash chain also vouches for which pack was made when.

## What a pack contains

Everything sits in one folder named after the pack (`ev_20261223T101500Z_3f9a1c/`). Each file says when its facts were collected and where they came from. A source that could not be read is recorded as `{"status": "unknown", "reason": "…"}`, never guessed. `pack.json` lists the files that contain unknowns.

| File                                       | What it holds                                                                                                                                                                                                                                                               |
| ------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `pack.json`                                | The pack's id, period, installation id, BautaBase version, environment, public URL, who generated it (a member id), the signing key and a summary.                                                                                                                          |
| `mapping.json`                             | Which controls each file is evidence relevant to (see [the mapping](#control-mapping)).                                                                                                                                                                                     |
| `posture/gates.json`                       | The [deployment security gates](security.md#deployment-security-gates), run when the pack is made, with every pass, fail, warn and unknown and their evidence (the same document as `bauta gates --json`).                                                                  |
| `posture/audit.json`                       | The posture audit's latest findings on this server, and the audit runs recorded in the period with their scores.                                                                                                                                                            |
| `audit-log/chain.json`                     | The [audit log's hash chain](security.md#tamper-evident-audit-log) recomputed entry by entry (as `bauta audit verify`), the chain head, and how many entries the period has.                                                                                                |
| `access/members.json`                      | Studio members: id, role, status, whether they use two-factor sign-in or single sign-on, when they joined and last signed in. No names or e-mail addresses. Also active members without a second factor.                                                                    |
| `access/tokens.json`                       | Access tokens: name, permissions, owner (member id), created, expiry, last use, revoked, whether limited to addresses. Token values are never stored, so never included.                                                                                                    |
| `access/api-keys.json`                     | Publishable and secret API keys (name, kind, created, last used, revoked, leaked, which key replaced which: rotation), JWT signing keys (status and dates), JWT secret rotations, and whether the legacy JWT keys are on. No key values.                                    |
| `access/authentication.json`               | The settings in effect for Studio members (two-factor required, session length and idle limit, single sign-on issuer, domains and default role) and for your app's users (MFA, session limits, token lifetimes, password rules, SAML), each with where it is set.           |
| `data-protection/rls.json`                 | Every table, view and other relation in the schemas the API exposes (`API_SCHEMAS`): row level security on or forced, policy count, whether `anon` or `authenticated` can reach it. Tables without row level security are listed, separately those the API roles can reach. |
| `data-protection/encryption.json`          | TLS on the public URL (the TLS gate's result), on the database connection and as required by configuration; how the vault seals secrets and where its key comes from; whether backups are encrypted. Disk encryption on the database server is reported as unknown.         |
| `data-protection/backups.json`             | Backup configuration (schedule, retention, test restores, encryption, off-site copy), the last backup, the last restore test and the last one that passed, restores, counts for the period, and point-in-time recovery (window, base backups, last drill).                  |
| `sentinel/sentinel.json`                   | Sentinel's configuration, the core rule set's version, rules loaded by source and any not enforced, the rule feed's version and health, events by kind in the period, incidents opened, and whether OPALAVA is connected.                                                   |
| `changes/migrations.json`                  | Every migration recorded as applied, with its date and whether it falls in the period.                                                                                                                                                                                      |
| `changes/versions.json`                    | The BautaBase, Node.js and PostgreSQL versions running, the versions servers reported, and PostgreSQL upgrades from the audit log.                                                                                                                                          |
| `changes/settings-changes.json`            | Audit log entries in the period for configuration, access, security and software changes: when, what, who (member id), the setting keys changed (not their values), and each entry's chain hash.                                                                            |
| `supply-chain/sbom.cdx.json`               | A [CycloneDX 1.5](https://cyclonedx.org/) software bill of materials of BautaBase's own runtime dependencies, from npm's lockfile: name, version, package URL, licence, SHA-512 and the dependency graph. Development-only packages are left out.                           |
| `SHA256SUMS`, `VERIFY.txt`                 | The files' hashes in `sha256sum` format, and how to verify the pack.                                                                                                                                                                                                        |
| `public-key.pem`, `public-key.fingerprint` | The key that signed the pack, and its fingerprint.                                                                                                                                                                                                                          |
| `manifest.json`, `manifest.sig`            | Every other file with its size and SHA-256, and the signature over the manifest.                                                                                                                                                                                            |

### What never goes in

A pack holds facts about the installation, not its data. It never contains secrets (keys, tokens, passwords, password hashes, the JWT secret, the vault key, connection strings with passwords), personal data (names, e-mail addresses, IP addresses, your app's users), or rows from your tables. Members appear by id; an e-mail address anywhere in a collected value is replaced by the member's id or by `[email]`, and every configured secret value is removed. Before the pack is signed, every file is scanned for e-mail addresses, JWTs, BautaBase tokens and secret keys, private keys, cloud access keys, passwords in URLs or assignments, and the configured secret values. If anything is found, no pack is made and the request fails with `500 evidence_scan_failed`, naming the file.

## Verifying a pack

Each pack is signed with an Ed25519 key that BautaBase generates the first time a pack is made. The private key is kept in the database, sealed with `VAULT_KEY` like the [OPALAVA connector's](security.md#opalava-connector) key (and resealed when you [rotate the JWT secret or the vault key](security.md#rotating-the-jwt-secret)). It never leaves the server. Studio shows the key's fingerprint, the SHA-256 of its public key in DER form, under Settings → Compliance.

Give your auditor the fingerprint separately from the pack, for example in your audit request. A pack re-signed with another key is internally consistent; only the fingerprint shows it did not come from your installation.

With BautaBase (offline: nothing is sent anywhere):

```sh
bauta evidence verify evidence-q4.tar.gz --fingerprint 3f9a1c0e5b7d2a4c8e6f1b3d5a7c9e0f
```

It checks that every file listed in the manifest is present and unchanged, that no file was added, that the signature matches the manifest, and that the key matches the fingerprint (at least its first 32 hexadecimal characters). It exits with `1` and names each problem otherwise. `--json` prints `{ok, pack_id, key_id, key_fingerprint, files_checked, problems}`.

Without BautaBase, from inside the extracted folder:

```sh
tar -xzf evidence-q4.tar.gz && cd ev_*/
openssl pkeyutl -verify -pubin -inkey public-key.pem -rawin -in manifest.json -sigfile manifest.sig
sha256sum -c SHA256SUMS
sha256sum SHA256SUMS      # must equal the hash manifest.json lists for SHA256SUMS
openssl pkey -pubin -in public-key.pem -outform DER | sha256sum   # the fingerprint
```

**Replacing the key.** Settings → Compliance → **Replace key** (or `POST /admin/v1/compliance/evidence/rotate-key`) makes a new key for future packs. Older packs keep their own key in the pack and still verify; tell your auditor the new fingerprint.

## Control mapping

`mapping.json` maps each file to controls it is evidence relevant to. The table is versioned (`bauta-evidence-controls/2026.12`); a changed table gets a new version, and each pack names the version it used.

| File                              | SOC 2 (2017 TSC)    | ISO/IEC 27001:2022 Annex A | GDPR Art. 32(1) |
| --------------------------------- | ------------------- | -------------------------- | --------------- |
| `posture/gates.json`              | CC7.1               | 8.8, 8.9                   | (d)             |
| `posture/audit.json`              | CC7.1               | 8.8, 8.9                   | (d)             |
| `audit-log/chain.json`            | CC7.2               | 8.15                       | (b)             |
| `access/members.json`             | CC6.1, CC6.2, CC6.3 | 5.15, 5.18, 8.2            | (b)             |
| `access/tokens.json`              | CC6.1, CC6.3        | 5.17, 5.18, 8.2            | (b)             |
| `access/api-keys.json`            | CC6.1               | 5.17, 8.24                 | (b)             |
| `access/authentication.json`      | CC6.1               | 5.17, 8.5                  | (b)             |
| `data-protection/rls.json`        | CC6.1               | 5.15, 8.3                  | (b)             |
| `data-protection/encryption.json` | CC6.1, CC6.7        | 8.24                       | (a)             |
| `data-protection/backups.json`    | A1.2, A1.3          | 8.13                       | (b), (c), (d)   |
| `sentinel/sentinel.json`          | CC6.6, CC7.2        | 8.16, 8.20                 | (b)             |
| `changes/migrations.json`         | CC8.1               | 8.32                       |                 |
| `changes/versions.json`           | CC8.1               | 8.32                       |                 |
| `changes/settings-changes.json`   | CC7.2, CC8.1        | 8.9, 8.15, 8.32            | (b)             |
| `supply-chain/sbom.cdx.json`      | CC7.1               | 5.21, 8.8                  |                 |

## Limits

- A pack shows what one installation reports about itself when the pack is made. Facts about the period come from what BautaBase keeps: security events and logs follow their retention settings, and `sentinel/sentinel.json` and `audit-log/chain.json` give the oldest record kept, so a period longer than retention shows what is left.
- The posture audit's latest findings, the loaded rules and the TLS check are those of the server that answered the request. With several servers whose configuration may differ, generate a pack from each.
- The SBOM is made from the `package-lock.json` that ships with the container image and a source checkout. When BautaBase runs from an npm install, which has no lockfile of its own, `supply-chain/sbom.cdx.json` reports the SBOM as unknown. The SBOM covers BautaBase's npm dependencies. The container image's operating system packages (PostgreSQL client tools, ffmpeg) are covered by the image's own SBOM, published with each release (see [releasing](releasing.md)).
- The newest 50 archives are kept for download; older packs stay in the history without their archive.
