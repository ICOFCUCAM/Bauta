# Protocol bauta-opalava/1

The only thing BautaBase and OPALAVA share. This file, `bauta-opalava-1.vectors.json` and `bauta-opalava-1.gen-vectors.mjs` are kept **byte-identical** in both repositories (`docs/protocols/`). A test in each repository checks their SHA-256 against the value in that repository's test, and runs the vectors through its own implementation. Changing any of them means changing both repositories in step.

The words MUST, MUST NOT and MAY are used as in RFC 2119.

## 1. Roles and direction

- **BautaBase** is a backend installation. It enforces. It makes every connection.
- **OPALAVA** is the security platform. It advises. It never connects to BautaBase and holds no BautaBase credential.

BautaBase sends events and fetches decisions over HTTPS. Nothing in this protocol lets OPALAVA call BautaBase.

## 2. Canonical JSON and signatures

Every signed object is canonicalised with **`opalava-json-c14n-v1`**:

- `null`, booleans and strings are written as `JSON.stringify` writes them.
- Numbers MUST be safe integers (−2⁵³+1 … 2⁵³−1). Fractions, exponents, `NaN` and infinities are refused.
- Arrays keep their order.
- Object keys are sorted by UTF-16 code units (JavaScript's default sort). A key whose value is `undefined` is left out. The keys `__proto__`, `prototype` and `constructor` are refused.
- No whitespace.

Signatures are **Ed25519** over the UTF-8 bytes of the canonical form, encoded as unpadded base64url.

A **public key** is sent as the base64 (standard, padded) encoding of its DER SubjectPublicKeyInfo. Its **fingerprint** is the lowercase hex SHA-256 of that DER, shown to people as its first 32 hex characters in eight groups of four (`a1b2 c3d4 …`).

A **signed message** is `{"payload": <object>, "signature": "<base64url>"}`. The signature covers `canonical(payload)` only.

## 3. Common payload fields

Every payload has these fields:

| Field | Type | Rule |
| --- | --- | --- |
| `protocol` | string | exactly `"bauta-opalava/1"` |
| `kind` | string | the message kind, below |
| `installationId` | string | the id OPALAVA assigned at enrollment (a UUID); in `enroll`, the empty string |
| `keyId` | string | the signer's key id, 1–64 of `[A-Za-z0-9._-]` |

**UUIDs** are always written in lowercase: `^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$`. This holds for every UUID in this protocol: `installationId`, `decisionId`, event `id`, `sessionId`, and the `decisionId` of `withdraw` and of `detail`. A UUID with an uppercase letter is malformed.

**Timestamps** are ISO 8601 strings in UTC with millisecond precision and a `Z` suffix (`2026-12-22T10:00:00.000Z`). A timestamp MUST name a real instant and be written exactly as JavaScript's `Date.prototype.toISOString` writes it, so `2026-02-30T00:00:00.000Z` and `2026-12-22T10:00:00.000+00:00` are malformed.

**Lengths** of strings are counted in UTF-16 code units (JavaScript's `length`).

### Error answers

Every error answer on the routes of this protocol has the body `{"error": <code>, "message": <text>}`. The code is one of those named in this document. `message` is for people and MUST NOT be parsed. A `409 sequence_conflict` adds `"expected": <integer>`. A `429` carries the code `rate_limited` and a `Retry-After` header.

## 4. Enrollment

1. In OPALAVA, a tenant owner creates a one-use **enrollment token** for a "BautaBase installation" source. The token expires within 24 hours.
2. BautaBase generates its own Ed25519 key pair and keeps the private key sealed. It sends:

   `POST {opalava}/integration/v1/backend-sources/enroll`, carrying a signed message whose payload is `{protocol, kind: "enroll", installationId: "", keyId, enrollmentToken, publicKey, name, bautaVersion}`.

   Signing with the key being enrolled proves BautaBase holds it.
3. OPALAVA answers `201` with `{installationId, credential, tenantId, opalavaKeys: [{keyId, publicKey}], bautaKeyFingerprint}`.
   - `credential` is a secret of at least 32 random bytes. It is sent as `x-opalava-source-token` on every later request. OPALAVA MUST store only a hash of it, and MUST NOT accept it on any route except those in this protocol. Endpoint device tokens MUST NOT be accepted on these routes, and this credential MUST NOT be accepted on endpoint routes.
4. **Out-of-band check.** BautaBase pins every key in `opalavaKeys` and shows its fingerprint, and OPALAVA shows `bautaKeyFingerprint`. A pinned key is **unconfirmed** until an owner has confirmed in BautaBase that its fingerprint matches what OPALAVA's own screen shows; then it is **confirmed**. BautaBase MUST NOT apply, or offer to apply, any decision signed by an unconfirmed key. Such decisions are fetched and verified, then **held** (see 6.2) until the key is confirmed.

Enrollment errors: `400 invalid_enrollment` (bad shape or signature), `401 enrollment_token_invalid` (unknown, used or expired; one-use even on failure after a valid token), `409 protocol_unsupported`.

## 5. Events: BautaBase → OPALAVA

`POST {opalava}/integration/v1/backend-sources/events` with header `x-opalava-source-token`. The body is a signed message, signed with BautaBase's enrolled key, whose payload is:

| Field | Type | Rule |
| --- | --- | --- |
| `kind` | string | `"events"` |
| `sequence` | integer | starts at 1 and goes up by exactly 1 per batch |
| `sentAt` | timestamp | when the batch was signed |
| `events` | array | 0–500 events; an empty batch is a heartbeat |
| `dropped` | integer | events discarded since the last batch because the spool was full |
| `auditHead` | object or `null` | `{id: integer, hash: 64 lowercase hex}`, BautaBase's audit chain head when the batch was signed |

The body MUST NOT exceed 1 MiB. BautaBase sends at least one batch, possibly empty, every 5 minutes while connected.

**An event** is:

| Field | Type | Rule |
| --- | --- | --- |
| `id` | string | lowercase UUID, unique per installation |
| `at` | timestamp | when it happened |
| `type` | string | one of the types below |
| `severity` | string | `info`, `low`, `medium`, `high` or `critical` |
| `ip` | string | optional; IPv4 or IPv6, no port and no zone identifier (`%…`) |
| `userRef` | string | optional; `u_` and 32 lowercase hex characters: a pseudonym, see below |
| `route` | string | optional; method and path template, such as `POST /auth/v1/token`, never the query string; at most 300 characters |
| `status` | integer | optional; HTTP status, 100–599 |
| `count` | integer | optional; how many times, when one event summarises several; at least 1. An event that summarises nothing is not sent, and `0` is refused |
| `detail` | object | optional; at most 16 keys, values are strings of ≤ 200 characters, integers or booleans; see "What `detail` may contain" |

**Event types (a closed list):**

- `sentinel.blocked`, `sentinel.rule_match`, `sentinel.rate_limited`
- `auth.sign_in_failed`, `auth.risky_sign_in`, `auth.refresh_token_reuse`, `auth.mfa_changed`
- `admin.action` (`detail.action` is the audit action, such as `user.delete`)
- `storage.mass_download`, `storage.upload_quarantined`
- `functions.cpu_limit`
- `posture.gates` (`detail` carries `result` and the pass, fail, warn and unknown counts)
- `decision.applied`, `decision.dismissed`, `decision.rejected`, `decision.expired`, `decision.lifted` (`detail.decisionId`, and for `rejected` also `detail.code`; see 6.3)

An event of any other type MUST be refused by OPALAVA.

**What events MUST NOT contain:** row data, request or response bodies, query strings, headers, cookies, tokens, keys, passwords, email addresses, phone numbers, names, file contents and file names. `userRef` is `"u_" + hex(HMAC-SHA256(pseudonymKey, userId))[0:32]`. `pseudonymKey` is a 32-byte secret that BautaBase keeps and never sends, so OPALAVA can relate events about one user without learning who it is. BautaBase keeps the mapping from `userRef` back to the user, so that it can act on decisions.

**What `detail` may contain.** Neither the keys nor the values of `detail` may name or carry forbidden content. OPALAVA MUST refuse the batch (`400 invalid_batch`) when:

- a key, lowercased and with `_` and `-` removed, contains any of `email`, `password`, `token`, `cookie`, `header`, `body`, `query` or `name` (so `fileName`, `userEmail` and `refresh_token` are refused too); or
- a string value looks like an email address (`/[^\s@]+@[^\s@]+\.[^\s@]+/`) or a JWT (`/eyJ[A-Za-z0-9_-]{4,}\.[A-Za-z0-9_-]{4,}\./`).

OPALAVA MAY refuse further keys that name forbidden content. BautaBase's own sanitizer MUST NOT produce any of these, whatever its sources hold.

**OPALAVA's answer:**

- `200 {"accepted": <sequence>}` on success. A batch with the same `sequence` and the same canonical payload as one already accepted is answered `200` again and not stored twice.
- `401 source_token_invalid`: unknown or revoked credential. BautaBase stops sending and fetching, and shows the connection as revoked (see 7).
- `400 invalid_batch`: bad shape, an unknown event type, a forbidden field, or a bad signature.
- `409 sequence_conflict`: the same sequence with a different payload, or a gap. The body carries `"expected": <next sequence>`.
  - If `expected` is lower than `sequence`, OPALAVA has lost batches: BautaBase resends from `expected`, or, if those batches are gone, sends `expected` with `dropped` counting the events that were lost.
  - If `expected` is greater than `sequence`, OPALAVA holds batches BautaBase no longer knows of (for example after BautaBase's database was restored): BautaBase resends the same batch's events under `expected`.
  - Either way OPALAVA MUST ignore an event whose `id` it already holds for that installation, so a resend never stores an event twice.
- `413 batch_too_large`.
- `429 rate_limited`, with `Retry-After`.

OPALAVA MUST reject a batch whose `sentAt` is more than 15 minutes ahead of its clock. Old `sentAt` values are allowed, because batches may wait in the spool.

## 6. Decisions: OPALAVA → BautaBase

BautaBase fetches `GET {opalava}/integration/v1/backend-sources/decisions?after=<sequence>&limit=<1..100>` with header `x-opalava-source-token`, at least once a minute while connected. The answer is `200 {"decisions": [<signed message>…], "latestSequence": <integer>}`, in sequence order. `latestSequence` is the highest decision sequence available to this installation (`0` when there is none), so BautaBase can tell whether more pages wait. A bad `after` or `limit` is `400 invalid_request`; an unknown or revoked credential is `401 source_token_invalid`.

Each signed message is signed with an OPALAVA key from `opalavaKeys` (or one announced later, see `announce_key`), and its payload is:

| Field | Type | Rule |
| --- | --- | --- |
| `kind` | string | `"decision"` |
| `decisionId` | string | lowercase UUID |
| `sequence` | integer | a positive safe integer; starts at 1 per installation and goes up by 1 |
| `issuedAt`, `notBefore`, `expiresAt` | timestamps | `notBefore` ≤ `expiresAt` |
| `action` | string | one of the actions below |
| `scope` | object | as the action requires; no other keys |
| `reason` | string | 1–500 characters, shown to BautaBase's admin |
| `caseRef` | string | optional; OPALAVA's case id, at most 100 characters |

### 6.1 Actions (a closed list)

| `action` | `scope` | Longest lifetime (`expiresAt − notBefore`) |
| --- | --- | --- |
| `block_ip` | `{cidr}`: an IPv4 address or prefix of /24 or longer, or IPv6 of /48 or longer | 24 hours |
| `rate_limit` | `{target: "ip", value: <ip>}`, `{target: "user", value: <userRef>}` or `{target: "route", value: <route>}`, plus `perMinute`: integer from 1 to 10000 | 24 hours |
| `revoke_session` | `{sessionId}` (lowercase UUID) | 1 hour (time to apply) |
| `revoke_user_sessions` | `{userRef}` | 1 hour (time to apply) |
| `require_mfa` | `{userRef}` | 7 days |
| `suspend_export` | `{}` | 24 hours |
| `quarantine_object` | `{bucket, name}`: a bucket id of 1–100 characters and an object name of 1–1024 characters | 7 days |
| `recommend` | `{}` | 30 days (only shown) |
| `withdraw` | `{decisionId}` (an earlier decision, lowercase UUID) | 24 hours (time to apply) |
| `announce_key` | `{keyId, publicKey}` | 30 days |

For `revoke_session`, `revoke_user_sessions` and `withdraw`, the action itself is permanent, and the lifetime is only how long it may be applied. `quarantine_object` stays until BautaBase's admin releases the object. Everything else is lifted by BautaBase when it expires.

`rate_limit` counts requests per minute separately for each counted thing: for `target: "ip"` the address, for `target: "user"` the user, and for `target: "route"` **each client IP on that route**. A route limit is never one counter shared by every client, so it cannot be used to shut a route for everyone.

`announce_key` adds an OPALAVA signing key. It is the only way to rotate OPALAVA's key without enrolling again.

- BautaBase pins the announced key as unconfirmed (step 4 of enrollment) and MUST NOT trust it until an owner confirms its fingerprint out of band.
- An announced key that has not been confirmed by the announcement's `expiresAt` is dropped. A confirmed key stays pinned until it is replaced (by enrolling again) or BautaBase disconnects; the announcement's `expiresAt` no longer applies to it.
- OPALAVA MUST show the announced key's fingerprint from the moment the decision is issued, so the owner can compare it with what BautaBase shows before OPALAVA switches to signing with that key.

### 6.2 What BautaBase checks, in this order

BautaBase checks each decision in this order. The first check that fails is the rejection code.

1. `protocol_mismatch`: the message is not `{payload, signature}` with an object payload; `protocol` is not `bauta-opalava/1`; `kind` is not `decision`; or any common or decision field other than `action` and `scope` is missing or has the wrong type or format. These are: `installationId` (lowercase UUID), `keyId` (§3), `decisionId` (lowercase UUID), `sequence` (a positive safe integer), `issuedAt`, `notBefore` and `expiresAt` (timestamps as in §3), `reason` (a string of 1–500 characters), and `caseRef` (absent, or a string of at most 100 characters).
2. `unknown_key`: `keyId` is not pinned at all (neither confirmed nor unconfirmed).
3. `bad_signature`: the signature does not verify under that key.
4. `wrong_installation`: `installationId` is not this installation.
5. `replayed`: this `decisionId` was already received.
6. `sequence_regressed`: `sequence` is not greater than the last one accepted.
7. `unknown_action`: `action` is not in 6.1.
8. `bad_scope`: `scope` is missing a field, has an extra one, or a value is out of range (including CIDR prefix limits, `perMinute`, lowercase UUIDs and the `quarantine_object` lengths).
9. `lifetime_exceeds_ceiling`: `expiresAt − notBefore` is longer than the action's limit, or `notBefore` is after `expiresAt`.
10. `expired`: `expiresAt` is in the past.
11. `not_yet_valid`: `notBefore` is more than 5 minutes in the future. Such a decision is kept and checked again later, not discarded.

**Held.** When the key is pinned but unconfirmed, and checks 1 to 6 pass, the decision is **held**: it is neither applied nor rejected, and BautaBase sends no feedback for it yet. Its `decisionId` and `sequence` count as received. Once an owner confirms the key, BautaBase runs every check again (5 and 6 do not count the decision against itself), and the decision goes on as any other. A held decision whose `expiresAt` passes first is reported as `decision.expired`. The vectors write this result as `"held"`.

A decision that passes every check is **valid**. What BautaBase does with a valid decision is BautaBase's own policy, not this protocol's:

- It applies it automatically, only for action classes an owner has switched on.
- Otherwise it queues it for an admin.

Whatever the policy, BautaBase MUST NOT apply, or offer to apply, a decision before its `notBefore`. A decision whose `notBefore` is in the future but within the 5-minute grace is valid; BautaBase waits until `notBefore`, then applies or queues it.

BautaBase MAY refuse a valid decision for local reasons, such as rate caps, protected address ranges or protected accounts. It reports that as `decision.rejected` with `detail.code: "local_policy"`.

### 6.3 Feedback

BautaBase reports what happened to every decision it received, in a later events batch, using the `decision.*` event types. A rejection carries the code from 6.2 or `local_policy`.

OPALAVA MUST NOT show a decision as **in effect** until it receives `decision.applied` for it.

- For the one-shot actions (`revoke_session`, `revoke_user_sessions`, `withdraw`), `decision.applied` means **done**: the action has happened, and nothing remains in effect.
- For lasting actions, the decision is in effect from `decision.applied` until `decision.expired` or `decision.lifted`.

## 7. BautaBase key rotation and disconnecting

- `POST …/keys`: a signed message, signed with BautaBase's **current** key, whose payload is `{protocol, kind: "key_rotation", installationId, keyId, newKeyId, newPublicKey, sentAt}`. Its answer is `200 {"bautaKeyFingerprint": …}`. From then on, OPALAVA accepts only the new key, and OPALAVA's screen shows the new fingerprint.
- `POST …/disconnect`: a signed message whose payload is `{protocol, kind: "disconnect", installationId, keyId, sentAt}`. OPALAVA revokes the credential and answers `200 {}`.
- Both routes answer `400 invalid_request` for a bad shape or a bad signature, and `401 source_token_invalid` for an unknown or revoked credential.
- **Disconnecting in BautaBase** also works when OPALAVA cannot be reached. BautaBase deletes its credential, forgets the pinned keys and lifts every restriction that came from OPALAVA, except `quarantine_object`: quarantined objects stay in quarantine for an admin to review and release.
- **Revocation.** An OPALAVA operator can revoke the credential at any time. BautaBase then gets `401 source_token_invalid`, stops sending and fetching, and shows the connection as revoked. Restrictions already applied stay until they expire or BautaBase disconnects.

## 8. Failure behaviour

- If OPALAVA is unreachable, BautaBase keeps serving requests. Events wait in a bounded spool, and the oldest are dropped and counted in `dropped`. Restrictions already applied expire on their own schedule.
- If BautaBase stops sending, OPALAVA shows the installation as silent once no batch has arrived for 15 minutes.

## 9. Test vectors

`bauta-opalava-1.vectors.json` is written by `bauta-opalava-1.gen-vectors.mjs`, which is deterministic and checks every expected result against its own small reference checkers. The file contains:

- four fixed test key pairs (`bauta`, `opalava`, `other`, `announced`), given as 32-byte seeds and public keys, with their fingerprints. They are test keys only and MUST NOT be accepted by a production build;
- canonicalisation cases: an input, plus either the expected canonical string or `"error"`;
- one signed `enroll` message and two signed `events` batches;
- event cases (`events.cases`): one event each, with `"accepted"` or `"invalid_batch"` as OPALAVA's verdict on a batch carrying it;
- decisions, each with the time of the check (`checkAt`) and the expected result: `"valid"`, `"held"`, or a rejection code from 6.2. They are checked against the installation id `installationId`, with `lastSequence` and `seenDecisionIds` as the state before each one. The keys in `pinnedKeys` are pinned and confirmed; those in `pinnedUnconfirmedKeys` are pinned but unconfirmed. Key ids are those of `keys`.

Both implementations MUST produce exactly the canonical strings and signatures in the file, and MUST reach the expected result for every decision and event case.

## Changes

Clarifications made without changing the wire format; the protocol stays `bauta-opalava/1`.

1. **Unconfirmed keys (§4, §6.2).** `unknown_key` means the key id is not pinned at all. A decision signed by a pinned, unconfirmed key is held: neither applied nor rejected, and checked again once the key is confirmed. New result `held` and key `announced` in the vectors.
2. **Malformed fields (§6.2 check 1).** A missing or malformed common or decision field (`installationId`, `keyId`, `decisionId`, `sequence`, the timestamps, `reason`, `caseRef`) is `protocol_mismatch`, not the nearest later check.
3. **Lowercase UUIDs, quarantine lengths and timestamps (§3, §6.1).** Every UUID is lowercase. `bucket` is 1–100 characters and `name` 1–1024. A timestamp is a real instant written as `toISOString` writes it.
4. **`notBefore` (§6.2).** A decision within the 5-minute grace is valid, but BautaBase MUST NOT apply it before `notBefore`.
5. **`count` (§5)** is at least 1.
6. **409 with `expected` above `sequence` (§5).** BautaBase resends the batch's events under `expected`. OPALAVA ignores events whose `id` it already holds.
7. **`rate_limit` on a route (§6.1)** is counted per client IP, never globally.
8. **`announce_key` (§6.1).** An unconfirmed announced key is dropped at `expiresAt`; a confirmed one stays. OPALAVA shows the announced key's fingerprint as soon as it is announced.
9. **Disconnect and revocation (§7).** Disconnecting lifts everything except `quarantine_object`. After a `401`, applied restrictions stay until they expire or BautaBase disconnects. The disconnect answer is `200 {}`.
10. **"In effect" (§6.3).** Only after `decision.applied`. For one-shot actions that means done; lasting actions stop on `decision.expired` or `decision.lifted`.
11. **Error bodies (§3, §6, §7).** `{"error", "message"}`, plus `expected` on `409`. `keys` and `disconnect` use `invalid_request`. `latestSequence` is defined.
12. **`detail` (§5).** Keys naming forbidden content, and values that look like an email address or a JWT, are refused.
13. **Event `ip` (§5)** carries no zone identifier.
