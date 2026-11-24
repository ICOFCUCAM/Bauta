# Platform-wide audit and remediation, November 2026

Branch `stopalava/platform-wide-remediation`, 50 commits on top of `main`
(`be2d407`). Each commit fixes defects that were reproduced first; its
message gives the severity, the reproduction and the fix, and its test fails
without the change (checked by stashing the fix and re-running the test).

## Summary

| Severity | Meaning                                                                   | Fixed  |
| -------- | ------------------------------------------------------------------------- | ------ |
| P0       | Data loss or takeover by an ordinary user                                 | 2      |
| P1       | Security bypass, outage or silent data loss under realistic conditions    | 10     |
| P2       | Security weakness, wrong behaviour users depend on, accessibility blocker | 28     |
| P3       | Narrow edge case, misleading output, accessibility or polish              | 23     |
|          | **Total**                                                                 | **63** |

The two P0s:

- **Signed upload URLs with `x-upsert`** let any user who could insert into a
  bucket overwrite any other user's object (`b862410`).
- **Read-only SQL** (`/admin/v1/database/explain` and the AI assistant's
  tools) could be escaped with a crafted `E''` string, so a `read_only`
  member could run writes as the database owner (`4b374d1`).

## Changes by area

### Security (commits 1–10)

| #   | Commit    | Change                                                                           |
| --- | --------- | -------------------------------------------------------------------------------- |
| 1   | `b862410` | Storage: signed upload URLs with x-upsert can't overwrite other users' objects   |
| 2   | `4b374d1` | Read-only SQL: one statement, no vault key, no Explain Analyze without sql:write |
| 3   | `832f38f` | S3 API: refuse x-amz-* headers that were not signed                              |
| 4   | `5037685` | Auth: discard a pre-set password when the owner first proves the address         |
| 5   | `476c0df` | Auth: an unverified provider email never becomes the account's email             |
| 6   | `d85292c` | Webhooks: a receiver can no longer wedge or double-send deliveries               |
| 7   | `b100ff0` | Realtime: one listener after a database outage, not one per failed retry         |
| 8   | `d1b5b34` | Backups: an in-place restore can no longer prune the backup it restores          |
| 9   | `8b14c5b` | Backups and PITR: pass the URL's TLS settings to the PostgreSQL tools            |
| 10  | `e678080` | Studio: Enter in the command palette no longer also presses the focused button   |

### Backend and API (commits 11–21)

| #   | Commit    | Change                                                                                  |
| --- | --------- | --------------------------------------------------------------------------------------- |
| 11  | `4d89305` | REST: GET /rpc calls run in a read-only transaction, as in PostgREST                    |
| 12  | `734748b` | Sentinel: preflight requests go through IP blocks and rate limits                       |
| 13  | `787f57f` | Sentinel and storage CORS match the path as the router decodes it                       |
| 14  | `d829a3c` | Sentinel: inspect text bodies sent to Edge Functions                                    |
| 15  | `9da821b` | Sentinel: a malformed percent sequence no longer stops URL decoding                     |
| 16  | `539b3cb` | Never store URL credentials in security events; redact the vault key in support bundles |
| 17  | `0f5eadb` | Auth: SMS caps, resend intervals and code guesses hold under concurrency                |
| 18  | `fe25a70` | Storage: moving into another bucket applies its rules, encryption and quota             |
| 19  | `d2717ca` | Realtime: DELETE events only reach roles allowed to read the table                      |
| 20  | `5614342` | Realtime: a connection ends when its token expires or its session ends                  |
| 21  | `9722025` | Edge Functions: outbound request bodies count against the egress budget                 |

### Studio (frontend) (commits 22–31)

| #   | Commit    | Change                                                                         |
| --- | --------- | ------------------------------------------------------------------------------ |
| 22  | `025d67e` | Studio: New function never replaces a live one; Settings never deploys a draft |
| 23  | `38ec0b9` | Studio SQL editor: Explain keeps the query; schema load failures are shown     |
| 24  | `13bd6bc` | Studio: code editors no longer trap keyboard focus                             |
| 25  | `f2ddc04` | Studio: a transient error on reload no longer signs you out                    |
| 26  | `706d75c` | Studio: offer the table editor only to credentials that can use it             |
| 27  | `227cf95` | Auth admin: search users across all pages, not just the one shown              |
| 28  | `6d53aa4` | Studio: one Copy helper that always works or says so                           |
| 29  | `872868a` | Studio: the navigation drawer on narrow screens works from the keyboard        |
| 30  | `70842fd` | Studio table editor: forms keep what you typed; filters never say empty        |
| 31  | `a6dcbca` | Studio: deletions leave the page cleanly; retention asks before deleting       |

### Operations and developer experience (commits 32–41)

| #   | Commit    | Change                                                                     |
| --- | --------- | -------------------------------------------------------------------------- |
| 32  | `725559c` | Shutdown: let in-flight requests finish before stopping their workers      |
| 33  | `0dcc452` | Compose: pass .env to the server, and give shutdown time to drain          |
| 34  | `aea4442` | Keep local backups out of git and out of Docker build contexts             |
| 35  | `aa43d71` | Docs and logs: commands that work in the shipped image                     |
| 36  | `914ab59` | restore-backup works on a database named postgres, and reports errors      |
| 37  | `aef1e9f` | Backups: an interrupted backup no longer stays "running" forever           |
| 38  | `00dfa75` | CLI: stopalava --version and -v print the version                          |
| 39  | `794cb0f` | SDK READMEs: install instructions that work while packages are unpublished |
| 40  | `e9671ed` | Function schedules: compute the next run with the database's clock         |
| 41  | `920f914` | Storage imports: release skipped downloads; re-copy changed files          |

### Hardening (commits 42–49)

| #   | Commit        | Change                                                                                         |
| --- | ------------- | ---------------------------------------------------------------------------------------------- |
| 42  | `19f3cc5`     | Images and media: bound memory and ffmpeg work per server                                      |
| 43  | `5d449e8`     | Studio: every text colour reaches 4.5:1 contrast, in both themes                               |
| 44  | `7795c0e`     | Studio: nothing runs past the screen edge at phone width                                       |
| 45  | `4a5548a`     | Sentinel rule feed: refuse rollbacks, expired feeds and disguised plain-HTTP URLs              |
| 46  | `a98d045`     | Auth: resend can't revive abandoned changes; expired bans don't sign users out                 |
| 47  | `044eaf9`     | Impersonation: no credential changes, no signing the user out, sign-out ends it                |
| 48  | `433c1e6`     | Studio: the S3 keys table scrolls on phones; the browser suite runs whole                      |
| 49  | `d6cd794`     | Admin members: MFA-pending sessions can't manage sessions; only owners touch owner invitations |
| 50  | (this commit) | This report and the CHANGELOG entry                                                            |

The batches are not exactly ten each: the backend batch holds eleven commits
(11–21) and the Studio batch ten (22–31), so the branch was pushed after
commits 10, 21, 31, 41 and 50.

## How it was verified

- **Per commit:** a test that reproduces the defect, run with and without the
  fix. Integration tests ran against a throwaway PostgreSQL 16 cluster
  (`TEST_ADMIN_DATABASE_URL`), browser tests with Playwright and Chromium.
- **Per batch:** `npm run format:check`, `lint`, `typecheck`, `test:unit` and
  `build`, plus a scan of the diff for secrets.
- **Studio browser suite:** all 26 tests pass in one run (`433c1e6`). It now
  includes a contrast check (every visible text element, light and dark,
  seven pages) and an overflow check (eleven pages at 390px).

## Not verified here

- **Against a TLS PostgreSQL server:** the backup and PITR TLS mapping
  (`8b14c5b`) is covered by a unit test only.
- **Docker images:** no Docker daemon was available. The compose changes
  were checked with `docker compose config`, not by running containers.
- **SDKs:** the Python, Dart, Swift and Kotlin SDK test suites were not run.
  Only the install-from-source steps in their READMEs were checked.
- **Full integration suite:** it was not completed in a single run (it
  exceeded the session's background time limit). Every file a commit touched
  was run on its own. Baseline failures in the PITR tests are load-related
  and pass on their own.

## Known open items

- **`test/integration/storage-s3.test.ts` never exits** after all its tests
  pass. It also hangs on `main`, so a handle is left open in the test or the
  S3 code. Run it with a timeout until this is fixed.
- **Realtime presence after reconnect:** when the database listener
  reconnects, presence state is not re-synchronised for clients already
  connected, so they can show stale presence until it changes again (RT6).
  Not fixed.
- **Licence:** `LICENSE` and the package `license` fields still say
  Apache-2.0. The product is no longer described as open source, so the
  licence should be decided and replaced by the owner. It was deliberately
  not changed here.
- **The audit covered:** server code, Studio, the CLI, compose files, docs
  and SDK READMEs. It did not cover the SDK sources, the marketing site or
  third-party dependencies (`npm audit` reports no known vulnerabilities in
  production dependencies at the time of writing).

## Ratings (1–10, after this work)

| Area                 | Rating | Evidence                                                                                                           |
| -------------------- | ------ | ------------------------------------------------------------------------------------------------------------------ |
| Security             | 7      | 2 P0 and 10 P1 fixed; WAF decoding, CORS and preflight ordering corrected; licence and RT6 open                    |
| Backend and API      | 7      | Fixes to rpc, storage moves, realtime authorisation and expiry, and egress; the full integration run not completed |
| Studio               | 8      | 26/26 browser tests; WCAG contrast, keyboard access and 390px layout now tested                                    |
| Operations           | 7      | Shutdown order, compose `.env`, restore on `postgres`, interrupted backups; no Docker or TLS run here              |
| Developer experience | 6      | CLI `--version`; working install docs; SDKs still unpublished; one test file hangs                                 |
| Documentation        | 7      | Docs corrected wherever behaviour changed; operator commands checked in the image layout                           |
