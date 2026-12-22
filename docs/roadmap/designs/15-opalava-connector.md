# Design 15: Bauta and OPALAVA, connected without being joined

Status: proposal, nothing built. Internal note: `scripts/site-pages.mjs` publishes only the files in `DOC_GROUPS`, and nothing under `docs/roadmap/` is listed.

The exact wire format is [`docs/protocols/bauta-opalava-1.md`](../../protocols/bauta-opalava-1.md), with test vectors beside it. Field names below are illustrative; the protocol file is authoritative.

## The rule

Bauta and OPALAVA are separate products in separate repositories (`ICOFCUCAM/stopalava`, now `ICOFCUCAM/Bauta`, and `ICOFCUCAM/Opalava`). They share **no code, no package, no database, no secret and no network trust**. The only thing they share is a written, versioned protocol with test vectors. Either product works fully without the other, and compromising one must not hand over the other.

This follows the architecture document's section 4: Bauta enforces, OPALAVA advises, and OPALAVA never sits in the path of a request or a query.

## What each side already has (studied 22 December 2026)

| Need                    | Bauta today                                                                                          | OPALAVA today (`apps/api`, `apps/orchestrator`)                                                                                                   |
| ----------------------- | ---------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------- |
| Local enforcement       | Sentinel rules, IP blocks, session revocation, user ban, step-up MFA, upload quarantine, rate limits | — (by design)                                                                                                                                     |
| Security events         | Sentinel events, auth audit trail, `risky_sign_in`, `mass_download`, `function_cpu_limit`            | Endpoint event ingestion with tenant binding, metadata-first contract                                                                             |
| Tamper evidence         | Hash-chained audit log with external anchors (migration 0056)                                        | Hash-chained `audit_log`, write-once evidence store                                                                                               |
| Signing                 | —                                                                                                    | Ed25519 over canonical JSON (`opalava-json-c14n-v1`) with key ids, expiry, offline grace, anti-rollback sequence (endpoint policies and releases) |
| Machine identity        | —                                                                                                    | One-use enrollment tokens, revocable per-device credentials (`x-opalava-device-token`), per-credential rate limits                                |
| Response with control   | —                                                                                                    | Endpoint containment with the two-person rule, reversible actions, rollback, audit                                                                |
| Testing with permission | `bauta gates --json` (ten deployment gates)                                                          | Authorization hard gate: no engine runs against a target without verified ownership and an approved, expiring scope                               |

So nearly every primitive exists. The connector reuses OPALAVA's endpoint patterns and Bauta's enforcement, and adds only the protocol between them.

## Shape: outbound only, from Bauta

The architecture document draws OPALAVA sending decisions to a Bauta enforcement agent. This design keeps that flow but changes its direction: **Bauta makes every connection. OPALAVA never connects to Bauta.**

```
Bauta installation                                   OPALAVA
┌───────────────────────────────┐                    ┌──────────────────────────────┐
│ Sentinel (enforcement point)  │                    │ Backend sources module       │
│   │ events (metadata only)    │  1. POST events    │   verify installation key    │
│   ▼                           │ ─────────────────► │   tenant binding, rate limit │
│ Connector (off by default)    │   signed by Bauta  │   ▼                          │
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

- **No inbound port and no Bauta credential held by OPALAVA.** A compromised OPALAVA can, at worst, publish signed decisions, and Bauta caps, scopes and expires every one of them. It cannot call Bauta's admin API, because it has no key for it.
- **Self-hosted, firewalled and offline installations work.** Outbound HTTPS is enough, and when the link is down nothing breaks.
- **Bauta controls its own pace.** It spools and batches events, and backs off when OPALAVA is slow, with no back-pressure on requests.

## Enrollment and keys

1. In OPALAVA, a tenant owner creates a one-use enrollment token for a "Bauta installation" source. This mirrors the endpoint `enrollment-tokens` flow, but is a separate source kind with its own principal role.
2. In Bauta (Studio → Settings → OPALAVA, or `bauta opalava connect`), an owner pastes the OPALAVA URL and the token. Bauta generates its own Ed25519 key pair, keeping the private key sealed in the vault, and sends the public key with the token.
3. OPALAVA returns an installation credential and an installation id, and shows the fingerprint of Bauta's key. Bauta shows the fingerprint of OPALAVA's decision-signing key, which it pins. **The owner compares the fingerprints in both screens before Bauta trusts any decision.** Bauta never trusts a key just because it arrived over the network.
4. Either side can end the connection on its own. Revoking the credential in OPALAVA stops ingestion. Disconnecting in Bauta deletes the credential, forgets the pinned key, and lifts every restriction OPALAVA caused.

Key rotation works the way OPALAVA's endpoint verify keys already do: several key ids can be valid at once, and a new key is pinned by a decision signed with the old one, plus an owner confirmation in Bauta.

## Events (Bauta → OPALAVA)

- **Envelope:** `{protocol: "bauta-opalava/1", installation_id, sequence, sent_at, events: [...]}`, canonicalised with `opalava-json-c14n-v1` and signed with Bauta's key. The sequence number lets OPALAVA spot gaps and replays.
- **Event kinds:** a closed list. Sentinel event kinds, auth security events (failed and risky sign-ins, MFA changes, token reuse), admin audit actions, `mass_download`, `upload_quarantined`, `function_cpu_limit`, posture (`bauta gates` results) and the audit chain head.
- **Metadata only, matching OPALAVA's own invariant.** No row data, request bodies, file contents, emails or tokens. User ids are pseudonymised by default as an HMAC with an installation key: OPALAVA can correlate one user across events but cannot name them unless the owner switches that on. IP addresses are sent, since they are what blocking acts on, and the docs say so.
- **Spool:** a bounded table in Bauta. When it is full, the oldest events are dropped and the drop count is itself sent. Sending runs on one server at a time, using the existing leader lock.
- **Audit anchors:** each batch carries Bauta's current audit chain head. OPALAVA keeps it in its write-once evidence store, which makes OPALAVA the independent anchor for Bauta's tamper-evident audit log (security.md, "Anchors").

## Decisions (OPALAVA → Bauta)

Bauta fetches `GET decisions?after=<sequence>`. Each decision is an envelope signed by OPALAVA:

`{decision_id, installation_id, sequence, issued_at, not_before, expires_at, action, scope, reason, case_ref}`

**Actions are a closed list of things Bauta can already do, each with a hard ceiling in Bauta:**

| Action                 | Scope                                      | Ceiling Bauta enforces                                   |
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

**Bauta checks every decision before using it:**

- the signature is valid, under a pinned key;
- `installation_id` is this installation, and the scope fits the action;
- the decision is inside `not_before` and `expires_at`, and its lifetime is not longer than the ceiling;
- `decision_id` has not been seen before (replay), and the sequence moves forward;
- local caps hold, such as at most N blocks per hour, so a burst of decisions cannot lock out every user.

**Who applies it.** Every action class is off by default. A valid decision lands in Studio's **Security decisions** inbox, where an admin applies or dismisses it. The owner can switch individual classes to automatic. `block_ip` and `revoke_session` are the usual first candidates; `suspend_export` and `require_mfa` normally stay manual.

**Withdrawing.** OPALAVA withdraws a decision by publishing a signed `withdraw` that names the earlier `decision_id`. Bauta lifts the restriction.

**Fail safe.** Every applied restriction expires on its own. If OPALAVA disappears, nothing new arrives, existing restrictions run out, and Sentinel's local rules keep working. An OPALAVA outage is never a Bauta outage.

**Audit trail.** Every decision Bauta receives, applies, dismisses, rejects or expires goes into Bauta's audit log (actor `opalava`). Every decision OPALAVA issues stays in its own audit log and case.

## OPALAVA testing Bauta

Testing goes through OPALAVA's existing authorization hard gate, unchanged. The connector is not a permission to test. A Bauta owner proves ownership with the DNS TXT or signed-statement method and approves a bounded, expiring scope. Bauta's `bauta gates --json` document can be sent as posture evidence, but it never replaces OPALAVA's own tests.

## Naming clean-up needed in OPALAVA first

OPALAVA still uses "BAUTA" as an internal name for its own ownership verification, left over from an earlier brand namespace. `docs/OPALAVA_INTEGRATION_LOG.md` says none remain, but they do:

- `apps/api/src/authorization/authorization-verification.service.ts`: `BAUTA_AWS_*`, `BAUTA_AZURE_*`, `BAUTA_GCP_*`, `BAUTA_GITHUB_APP_*`, `BAUTA_GITLAB_*`, the "BAUTA verification principal", and the `bauta-verification-` external id prefix;
- the customer-facing DNS record `_bauta-verification.<domain>`;
- `apps/portal/components/AuthorizationPanel.tsx` (6 places);
- the database function `bauta_notification_budget` (migrations 0056 and 0077);
- `docs/BAUTA_AUTHORIZATION_VERIFICATION.md`, `BAUTA_SBOM_INGESTION.md` and `BAUTA_WEBHOOK_SSRF_PROTECTION.md`, plus test fixtures.

Now that Bauta is a separate product that OPALAVA will test, this name would make an OPALAVA verification record look like it belongs to Bauta. The fix:

- rename to `OPALAVA_*`, still reading the old variable names with a warning, as Bauta did for `STOPALAVA_*`;
- accept both `_opalava-verification` and `_bauta-verification` for one release, then only the new one;
- rename the function in a forward-only migration.

Likewise, "Sentinel" stays Bauta's name, as OPALAVA's own BUILD_PLAN §0.1 already says. The architecture document's "OPALAVA Sentinel" should be called something else on the OPALAVA side, such as **Runtime Intelligence**. Here Bauta's Sentinel is the enforcement point, and OPALAVA does not inspect requests inline.

## Where the code goes

- **Protocol:** `docs/protocols/bauta-opalava-1.md` with `test-vectors/` (keys, canonical bytes, signatures, valid and invalid decisions). The same file goes in both repos, with a test in each that checks its hash, so neither side can drift without the other noticing. There is no shared npm package, because a package would be a code dependency between them.
- **Bauta:** `src/opalava/` (enroll, spool, sign, send, pull, verify, apply), a migration for the spool and decision tables, Studio settings and the decisions inbox, and `bauta opalava connect|status|disconnect`. It uses only Node's built-in Ed25519, with no new dependency, and is off unless connected.
- **OPALAVA:** a "Backend sources" module beside `endpoint/`, reusing its enrollment, credential guard, rate limiter, c14n signer and containment approvals. It gets its own principal role (`backend_source`) and tables, so endpoint device credentials can never call these routes, and the reverse.

## Tests that must pass before it is called done

- **Both repos:**
  - the shared test vectors verify;
  - a decision signed with an unpinned key, for another installation, expired, replayed, over its ceiling or with an unknown action is rejected;
  - a burst over the local caps is refused.
- **Bauta:**
  - with OPALAVA unreachable, requests are unaffected and the spool stays within its bound;
  - disconnecting lifts every OPALAVA restriction;
  - nothing auto-applies until the owner opts in;
  - no event carries a row value, body, email or token.
- **OPALAVA:**
  - an installation credential cannot read another tenant's sources, cases or decisions;
  - an endpoint device token is refused on backend source routes;
  - high-impact decisions need the second approval.
