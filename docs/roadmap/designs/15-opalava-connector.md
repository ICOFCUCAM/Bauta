# Design 15: BautaBase and OPALAVA, connected without being joined

Status: proposal, nothing built. Internal note: `scripts/site-pages.mjs` publishes only the files in `DOC_GROUPS`, and nothing under `docs/roadmap/` is listed.

The exact wire format is [`docs/protocols/bauta-opalava-1.md`](../../protocols/bauta-opalava-1.md), with test vectors beside it. Field names below are illustrative; the protocol file is authoritative.

## The rule

BautaBase and OPALAVA are separate products in separate repositories (`ICOFCUCAM/Bauta`, now `ICOFCUCAM/Bauta`, and `ICOFCUCAM/Opalava`). They share **no code, no package, no database, no secret and no network trust**. The only thing they share is a written, versioned protocol with test vectors. Either product works fully without the other, and compromising one must not hand over the other.

This follows the architecture document's section 4: BautaBase enforces, OPALAVA advises, and OPALAVA never sits in the path of a request or a query.

## What each side already has (studied 22 December 2026)

| Need                    | BautaBase today                                                                                      | OPALAVA today (`apps/api`, `apps/orchestrator`)                                                                                                   |
| ----------------------- | ---------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------- |
| Local enforcement       | Sentinel rules, IP blocks, session revocation, user ban, step-up MFA, upload quarantine, rate limits | — (by design)                                                                                                                                     |
| Security events         | Sentinel events, auth audit trail, `risky_sign_in`, `mass_download`, `function_cpu_limit`            | Endpoint event ingestion with tenant binding, metadata-first contract                                                                             |
| Tamper evidence         | Hash-chained audit log with external anchors (migration 0056)                                        | Hash-chained `audit_log`, write-once evidence store                                                                                               |
| Signing                 | —                                                                                                    | Ed25519 over canonical JSON (`opalava-json-c14n-v1`) with key ids, expiry, offline grace, anti-rollback sequence (endpoint policies and releases) |
| Machine identity        | —                                                                                                    | One-use enrollment tokens, revocable per-device credentials (`x-opalava-device-token`), per-credential rate limits                                |
| Response with control   | —                                                                                                    | Endpoint containment with the two-person rule, reversible actions, rollback, audit                                                                |
| Testing with permission | `bauta gates --json` (ten deployment gates)                                                          | Authorization hard gate: no engine runs against a target without verified ownership and an approved, expiring scope                               |

So nearly every primitive exists. The connector reuses OPALAVA's endpoint patterns and BautaBase's enforcement, and adds only the protocol between them.

## Shape: outbound only, from BautaBase

The architecture document draws OPALAVA sending decisions to a BautaBase enforcement agent. This design keeps that flow but changes its direction: **BautaBase makes every connection. OPALAVA never connects to BautaBase.**

```
BautaBase installation                                   OPALAVA
┌───────────────────────────────┐                    ┌──────────────────────────────┐
│ Sentinel (enforcement point)  │                    │ Backend sources module       │
│   │ events (metadata only)    │  1. POST events    │   verify installation key    │
│   ▼                           │ ─────────────────► │   tenant binding, rate limit │
│ Connector (off by default)    │   signed by BautaBase  │   ▼                          │
│   spool → sign → send         │                    │ Threat intel, cases,         │
│   pull → verify → decide      │  2. GET decisions  │ AI analyst, response         │
│   │                           │ ─────────────────► │   (two-person rule for       │
│   ▼                           │ ◄───────────────── │    high-impact decisions)    │
│ Decisions inbox (Studio)      │  signed by OPALAVA │                              │
│   auto-apply only what the    │                    │                              │
│   admin opted into            │                    │                              │
└───────────────────────────────┘                    └──────────────────────────────┘
```

Why this direction is better:

- **No inbound port and no BautaBase credential held by OPALAVA.** A compromised OPALAVA can, at worst, publish signed decisions, and BautaBase caps, scopes and expires every one of them. It cannot call BautaBase's admin API, because it has no key for it.
- **Self-hosted, firewalled and offline installations work.** Outbound HTTPS is enough, and when the link is down nothing breaks.
- **BautaBase controls its own pace.** It spools and batches events, and backs off when OPALAVA is slow, with no back-pressure on requests.

## Enrollment and keys

1. In OPALAVA, a tenant owner creates a one-use enrollment token for a "BautaBase installation" source. This mirrors the endpoint `enrollment-tokens` flow, but is a separate source kind with its own principal role.
2. In BautaBase (Studio → Settings → OPALAVA, or `bauta opalava connect`), an owner pastes the OPALAVA URL and the token. BautaBase generates its own Ed25519 key pair, keeping the private key sealed in the vault, and sends the public key with the token.
3. OPALAVA returns an installation credential and an installation id, and shows the fingerprint of BautaBase's key. BautaBase shows the fingerprint of OPALAVA's decision-signing key, which it pins. **The owner compares the fingerprints in both screens before BautaBase trusts any decision.** BautaBase never trusts a key just because it arrived over the network.
4. Either side can end the connection on its own. Revoking the credential in OPALAVA stops ingestion. Disconnecting in BautaBase deletes the credential, forgets the pinned key, and lifts every restriction OPALAVA caused.

Key rotation works the way OPALAVA's endpoint verify keys already do: several key ids can be valid at once, and a new key is pinned by a decision signed with the old one, plus an owner confirmation in BautaBase.

## Events (BautaBase → OPALAVA)

- **Envelope:** `{protocol: "bauta-opalava/1", installation_id, sequence, sent_at, events: [...]}`, canonicalised with `opalava-json-c14n-v1` and signed with BautaBase's key. The sequence number lets OPALAVA spot gaps and replays.
- **Event kinds:** a closed list. Sentinel event kinds, auth security events (failed and risky sign-ins, MFA changes, token reuse), admin audit actions, `mass_download`, `upload_quarantined`, `function_cpu_limit`, posture (`bauta gates` results) and the audit chain head.
- **Metadata only, matching OPALAVA's own invariant.** No row data, request bodies, file contents, emails or tokens. User ids are pseudonymised by default as an HMAC with an installation key: OPALAVA can correlate one user across events but cannot name them unless the owner switches that on. IP addresses are sent, since they are what blocking acts on, and the docs say so.
- **Spool:** a bounded table in BautaBase. When it is full, the oldest events are dropped and the drop count is itself sent. Sending runs on one server at a time, using the existing leader lock.
- **Audit anchors:** each batch carries BautaBase's current audit chain head. OPALAVA keeps it in its write-once evidence store, which makes OPALAVA the independent anchor for BautaBase's tamper-evident audit log (security.md, "Anchors").

## Decisions (OPALAVA → BautaBase)

BautaBase fetches `GET decisions?after=<sequence>`. Each decision is an envelope signed by OPALAVA:

`{decision_id, installation_id, sequence, issued_at, not_before, expires_at, action, scope, reason, case_ref}`

**Actions are a closed list of things BautaBase can already do, each with a hard ceiling in BautaBase:**

| Action                 | Scope                                      | Ceiling BautaBase enforces                               |
| ---------------------- | ------------------------------------------ | -------------------------------------------------------- |
| `block_ip`             | address or prefix (≤ /24 IPv4, ≤ /48 IPv6) | 24 h; never the trusted proxy or Studio allowlist ranges |
| `rate_limit`           | address, route or user                     | 24 h; cannot go below the configured floor               |
| `revoke_session`       | session id                                 | —                                                        |
| `revoke_user_sessions` | pseudonymous user id                       | —                                                        |
| `require_mfa`          | pseudonymous user id                       | 7 d                                                      |
| `suspend_export`       | admin export routes                        | 24 h                                                     |
| `quarantine_object`    | bucket and object                          | until an admin releases it                               |
| `recommend`            | anything                                   | never applied, only shown                                |

There is no SQL action, no "run this", no role or permission change, no key rotation, no deletion and nothing targeting `service_role` or Studio owners. Anything outside the table is rejected and logged.

**BautaBase checks every decision before using it:**

- the signature is valid, under a pinned key;
- `installation_id` is this installation, and the scope fits the action;
- the decision is inside `not_before` and `expires_at`, and its lifetime is not longer than the ceiling;
- `decision_id` has not been seen before (replay), and the sequence moves forward;
- local caps hold, such as at most N blocks per hour, so a burst of decisions cannot lock out every user.

**Who applies it.** Every action class is off by default. A valid decision lands in Studio's **Security decisions** inbox, where an admin applies or dismisses it. The owner can switch individual classes to automatic. `block_ip` and `revoke_session` are the usual first candidates; `suspend_export` and `require_mfa` normally stay manual.

**Withdrawing.** OPALAVA withdraws a decision by publishing a signed `withdraw` that names the earlier `decision_id`. BautaBase lifts the restriction.

**Fail safe.** Every applied restriction expires on its own. If OPALAVA disappears, nothing new arrives, existing restrictions run out, and Sentinel's local rules keep working. An OPALAVA outage is never a BautaBase outage.

**Audit trail.** Every decision BautaBase receives, applies, dismisses, rejects or expires goes into BautaBase's audit log (actor `opalava`). Every decision OPALAVA issues stays in its own audit log and case.

## OPALAVA testing BautaBase

Testing goes through OPALAVA's existing authorization hard gate, unchanged. The connector is not a permission to test. A BautaBase owner proves ownership with the DNS TXT or signed-statement method and approves a bounded, expiring scope. BautaBase's `bauta gates --json` document can be sent as posture evidence, but it never replaces OPALAVA's own tests.

## OPALAVA watching the server BautaBase runs on

Sentinel sees only what reaches BautaBase as a request. OPALAVA's Linux endpoint agent (`apps/endpoint-agent`, `apps/endpoint-sensor`, `apps/endpoint-sensor-ebpf` in the OPALAVA repository, about 20,000 lines of Rust) runs beside BautaBase in the operating system and covers attacks that never pass through BautaBase: a stolen SSH key, a poisoned dependency, a reverse shell started from the database, a cryptominer, someone editing BautaBase's files or settings.

The rule above still holds. The agent enrolls into OPALAVA as an ordinary device with OPALAVA's own one-use token and device credential. It holds no BautaBase key, credential or database access, BautaBase does not know it is there, and nothing in BautaBase changes.

### What the agent does today (read 23 December 2026)

All 334 agent tests pass (`cargo test`: 263 library, 71 daemon). The running daemon (`src/main.rs`) uses:

| On the server       | How                                                                                                   | Use for a BautaBase server                                                                  |
| ------------------- | ----------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------- |
| New processes       | procfs every 30 s, plus eBPF `exec`/`exit` events from the separate privileged sensor                 | A shell or downloader started by `postgres` or BautaBase's `node` process; unknown binaries |
| Network connections | procfs socket snapshots, plus eBPF `connect` events, linked to the process that made them             | `postgres` connecting out (data theft), mining pools, new listening ports                   |
| DNS answers         | AF_PACKET capture in the sensor (UDP/53 only)                                                         | Lookups of known-bad domains from the server                                                |
| SSH sign-ins        | `sshd` lines from the journal, metadata only (policy switch `ssh_auth_monitoring`)                    | Brute force, sign-ins from new places, root sign-ins                                        |
| File changes        | inotify on approved folders, plus a SHA-256 baseline compared over time                               | Changes to BautaBase's program, `.env`, systemd units, `authorized_keys`, cron              |
| Malware             | explicit ClamAV scan of one file, through a local `clamd`                                             | Checking a suspicious file found by the above                                               |
| Its own trust       | Ed25519-signed policy and signed updates with anti-rollback, the same canonical JSON as this protocol | It cannot be retargeted by a forged policy or a downgraded binary                           |

It sends metadata only: no file contents, command lines, environment variables or packet payloads. Detection logic runs in OPALAVA, not on the server.

### What it does not do yet

- **No response on the host.** `LinuxEnforcer::apply()` always refuses (`PrivilegedExecutionGate`). Isolating the device, killing a process or blocking a destination is planned and tested as a plan, never executed. On a BautaBase server it is detect-only.
- **Some collectors exist but are not wired into the daemon:** persistence checks (`persistence_collect.rs`), the resource budget (`resource_budget.rs`), and blocking files before they open (`file_open_guard.rs` is only a check helper).
- **No CPU or memory caps.** The systemd units drop privileges and use `ProtectSystem=strict`, but set no `CPUQuota` or `MemoryMax`.
- **Not production-ready by its own register.** `docs/ENDPOINT_INTELLIGENCE_GAP_REGISTER.md` says live DNS observation must not be called operational until runtime, end-to-end and deployment checks pass, and the README says a healthy heartbeat is not proof of protection. DNS over TCP, TLS or HTTPS is not captured. The local event spool is permission-protected and bounded but not encrypted at rest.

### How to run it on a BautaBase server

1. **Detect only.** Even after host response ships, OPALAVA must not isolate a BautaBase database server or kill `postgres` by itself: that is an outage. Host response for a BautaBase server needs the two-person rule, and OPALAVA should prefer a connector decision (`block_ip`, `revoke_user_sessions`) that BautaBase can check and apply.
2. **A BautaBase host policy in OPALAVA.** Watch BautaBase's install folder, its environment file, systemd units, `/root/.ssh` and users' `authorized_keys`, cron. Exclude the Postgres data folder, the storage folder, function scratch folders and logs: they change constantly, add noise and cost CPU, and hold customer data.
3. **Expected processes.** `node` (BautaBase), `postgres`, BautaBase's function workers, `clamd` if enabled. A shell, `curl`, `wget` or an interpreter started by `postgres` or `node` is the strongest signal on a BautaBase server.
4. **Caps before production.** Add `CPUQuota` and `MemoryMax` to the agent's units, or wire `resource_budget.rs`, so the agent cannot starve Postgres.
5. **Link in OPALAVA only.** In OPALAVA, an operator links the device to the BautaBase installation (backend source) of the same tenant. OPALAVA then puts host events and BautaBase's events on one timeline. For example, Sentinel scores a SQL injection from an address, and a minute later the host shows `postgres` starting `/bin/sh`. BautaBase is not told about the link and sends nothing new.
6. **Shared ClamAV.** BautaBase's upload scanning and the agent can use the same local `clamd`.

Nothing here is built. Before it is offered for BautaBase servers: steps 2–5 in OPALAVA, a soak test of the agent next to a busy BautaBase and Postgres, and OPALAVA's own production gates for the agent.

## Naming clean-up needed in OPALAVA first

OPALAVA still uses "BAUTA" as an internal name for its own ownership verification, left over from an earlier brand namespace. `docs/OPALAVA_INTEGRATION_LOG.md` says none remain, but they do:

- `apps/api/src/authorization/authorization-verification.service.ts`: `BAUTA_AWS_*`, `BAUTA_AZURE_*`, `BAUTA_GCP_*`, `BAUTA_GITHUB_APP_*`, `BAUTA_GITLAB_*`, the "BAUTA verification principal", and the `bauta-verification-` external id prefix;
- the customer-facing DNS record `_bauta-verification.<domain>`;
- `apps/portal/components/AuthorizationPanel.tsx` (6 places);
- the database function `bauta_notification_budget` (migrations 0056 and 0077);
- `docs/BAUTA_AUTHORIZATION_VERIFICATION.md`, `BAUTA_SBOM_INGESTION.md` and `BAUTA_WEBHOOK_SSRF_PROTECTION.md`, plus test fixtures.

Now that BautaBase is a separate product that OPALAVA will test, this name would make an OPALAVA verification record look like it belongs to BautaBase. The fix:

- rename to `OPALAVA_*`, still reading the old variable names with a warning, as BautaBase did for `STOPALAVA_*`;
- accept both `_opalava-verification` and `_bauta-verification` for one release, then only the new one;
- rename the function in a forward-only migration.

Likewise, "Sentinel" stays BautaBase's name, as OPALAVA's own BUILD_PLAN §0.1 already says. The architecture document's "OPALAVA Sentinel" should be called something else on the OPALAVA side, such as **Runtime Intelligence**. Here BautaBase's Sentinel is the enforcement point, and OPALAVA does not inspect requests inline.

## Where the code goes

- **Protocol:** `docs/protocols/bauta-opalava-1.md` with `test-vectors/` (keys, canonical bytes, signatures, valid and invalid decisions). The same file goes in both repos, with a test in each that checks its hash, so neither side can drift without the other noticing. There is no shared npm package, because a package would be a code dependency between them.
- **BautaBase:** `src/opalava/` (enroll, spool, sign, send, pull, verify, apply), a migration for the spool and decision tables, Studio settings and the decisions inbox, and `bauta opalava connect|status|disconnect`. It uses only Node's built-in Ed25519, with no new dependency, and is off unless connected.
- **OPALAVA:** a "Backend sources" module beside `endpoint/`, reusing its enrollment, credential guard, rate limiter, c14n signer and containment approvals. It gets its own principal role (`backend_source`) and tables, so endpoint device credentials can never call these routes, and the reverse.

## Tests that must pass before it is called done

- **Both repos:**
  - the shared test vectors verify;
  - a decision signed with an unpinned key, for another installation, expired, replayed, over its ceiling or with an unknown action is rejected;
  - a burst over the local caps is refused.
- **BautaBase:**
  - with OPALAVA unreachable, requests are unaffected and the spool stays within its bound;
  - disconnecting lifts every OPALAVA restriction;
  - nothing auto-applies until the owner opts in;
  - no event carries a row value, body, email or token.
- **OPALAVA:**
  - an installation credential cannot read another tenant's sources, cases or decisions;
  - an endpoint device token is refused on backend source routes;
  - high-impact decisions need the second approval.
