# Protocol bauta-opalava/1

The only thing Bauta and OPALAVA share. This file and `bauta-opalava-1.vectors.json` are kept **byte-identical** in both repositories (`docs/protocols/`). A test in each repository checks their SHA-256 against the value in that repository's test, and runs the vectors through its own implementation. Changing either file means changing both repositories in step.

The words MUST, MUST NOT and MAY are used as in RFC 2119.

## 1. Roles and direction

- **Bauta** is a backend installation. It enforces. It makes every connection.
- **OPALAVA** is the security platform. It advises. It never connects to Bauta and holds no Bauta credential.

Bauta sends events and fetches decisions over HTTPS. Nothing in this protocol lets OPALAVA call Bauta.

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
| `installationId` | string | the id OPALAVA assigned at enrollment (UUID); in `enroll`, the empty string |
| `keyId` | string | the signer's key id, 1–64 of `[A-Za-z0-9._-]` |

Timestamps are ISO 8601 strings in UTC with millisecond precision and a `Z` suffix (`2026-12-22T10:00:00.000Z`).

## 4. Enrollment

1. In OPALAVA, a tenant owner creates a one-use **enrollment token** for a "Bauta installation" source. The token expires within 24 hours.
2. Bauta generates its own Ed25519 key pair and keeps the private key sealed. It sends:

   `POST {opalava}/integration/v1/backend-sources/enroll`, carrying a signed message whose payload is `{protocol, kind: "enroll", installationId: "", keyId, enrollmentToken, publicKey, name, bautaVersion}`.

   Signing with the key being enrolled proves Bauta holds it.
3. OPALAVA answers `201` with `{installationId, credential, tenantId, opalavaKeys: [{keyId, publicKey}], bautaKeyFingerprint}`.
   - `credential` is a secret of at least 32 random bytes. It is sent as `x-opalava-source-token` on every later request. OPALAVA MUST store only a hash of it, and MUST NOT accept it on any route except those in this protocol. Endpoint device tokens MUST NOT be accepted on these routes, and this credential MUST NOT be accepted on endpoint routes.
4. **Out-of-band check.** Bauta shows the fingerprint of every key in `opalavaKeys`, and OPALAVA shows `bautaKeyFingerprint`. Bauta MUST NOT apply, or offer to apply, any decision until an owner has confirmed in Bauta that the OPALAVA fingerprints match what OPALAVA's own screen shows. Until then, decisions are fetched and verified but kept as unconfirmed.

Enrollment errors: `400 invalid_enrollment` (bad shape or signature), `401 enrollment_token_invalid` (unknown, used or expired; one-use even on failure after a valid token), `409 protocol_unsupported`.

## 5. Events: Bauta → OPALAVA

`POST {opalava}/integration/v1/backend-sources/events` with header `x-opalava-source-token`. The body is a signed message, signed with Bauta's enrolled key, whose payload is:

| Field | Type | Rule |
| --- | --- | --- |
| `kind` | string | `"events"` |
| `sequence` | integer | starts at 1 and goes up by exactly 1 per batch |
| `sentAt` | timestamp | when the batch was signed |
| `events` | array | 0–500 events; an empty batch is a heartbeat |
| `dropped` | integer | events discarded since the last batch because the spool was full |
| `auditHead` | object or `null` | `{id: integer, hash: 64 lowercase hex}`, Bauta's audit chain head when the batch was signed |

The body MUST NOT exceed 1 MiB. Bauta sends at least one batch, possibly empty, every 5 minutes while connected.

**An event** is:

| Field | Type | Rule |
| --- | --- | --- |
| `id` | string | UUID, unique per installation |
| `at` | timestamp | when it happened |
| `type` | string | one of the types below |
| `severity` | string | `info`, `low`, `medium`, `high` or `critical` |
| `ip` | string | optional; IPv4 or IPv6, no port |
| `userRef` | string | optional; `u_` and 32 lowercase hex characters: a pseudonym, see below |
| `route` | string | optional; method and path template, such as `POST /auth/v1/token`, never the query string |
| `status` | integer | optional; HTTP status |
| `count` | integer | optional; how many times, when one event summarises several |
| `detail` | object | optional; at most 16 keys, values are strings of ≤ 200 characters, integers or booleans |

**Event types (a closed list):**

- `sentinel.blocked`, `sentinel.rule_match`, `sentinel.rate_limited`
- `auth.sign_in_failed`, `auth.risky_sign_in`, `auth.refresh_token_reuse`, `auth.mfa_changed`
- `admin.action` (`detail.action` is the audit action, such as `user.delete`)
- `storage.mass_download`, `storage.upload_quarantined`
- `functions.cpu_limit`
- `posture.gates` (`detail` carries `result` and the pass, fail, warn and unknown counts)
- `decision.applied`, `decision.dismissed`, `decision.rejected`, `decision.expired`, `decision.lifted` (`detail.decisionId`, and for `rejected` also `detail.code`; see 6.3)

An event of any other type MUST be refused by OPALAVA.

**What events MUST NOT contain:** row data, request or response bodies, query strings, headers, cookies, tokens, keys, passwords, email addresses, phone numbers, names, file contents and file names. `userRef` is `"u_" + hex(HMAC-SHA256(pseudonymKey, userId))[0:32]`. `pseudonymKey` is a 32-byte secret that Bauta keeps and never sends, so OPALAVA can relate events about one user without learning who it is. Bauta keeps the mapping from `userRef` back to the user, so that it can act on decisions.

**OPALAVA's answer:**

- `200 {"accepted": <sequence>}` on success. A batch with the same `sequence` and the same canonical payload as one already accepted is answered `200` again and not stored twice.
- `401 source_token_invalid`: unknown or revoked credential. Bauta stops sending and shows the connection as revoked.
- `400 invalid_batch`: bad shape, an unknown event type, a forbidden field, or a bad signature.
- `409 sequence_conflict`: the same sequence with a different payload, or a gap. The body carries `{"expected": <next sequence>}`. Bauta resends from `expected`, or, if those batches are gone, sends `expected` with `dropped` counting what was lost.
- `413 batch_too_large`.
- `429`: with `Retry-After`.

OPALAVA MUST reject a batch whose `sentAt` is more than 15 minutes ahead of its clock. Old `sentAt` values are allowed, because batches may wait in the spool.

## 6. Decisions: OPALAVA → Bauta

Bauta fetches `GET {opalava}/integration/v1/backend-sources/decisions?after=<sequence>&limit=<1..100>` with header `x-opalava-source-token`, at least once a minute while connected. The answer is `200 {"decisions": [<signed message>…], "latestSequence": <integer>}`, in sequence order. Each signed message is signed with an OPALAVA key from `opalavaKeys`, and its payload is:

| Field | Type | Rule |
| --- | --- | --- |
| `kind` | string | `"decision"` |
| `decisionId` | string | UUID |
| `sequence` | integer | starts at 1 per installation and goes up by 1 |
| `issuedAt`, `notBefore`, `expiresAt` | timestamps | `notBefore` ≤ `expiresAt` |
| `action` | string | one of the actions below |
| `scope` | object | as the action requires; no other keys |
| `reason` | string | 1–500 characters, shown to Bauta's admin |
| `caseRef` | string | optional; OPALAVA's case id, at most 100 characters |

### 6.1 Actions (a closed list)

| `action` | `scope` | Longest lifetime (`expiresAt − notBefore`) |
| --- | --- | --- |
| `block_ip` | `{cidr}`: an IPv4 address or prefix of /24 or longer, or IPv6 of /48 or longer | 24 hours |
| `rate_limit` | `{target: "ip", value: <ip>}`, `{target: "user", value: <userRef>}` or `{target: "route", value: <route>}`, plus `perMinute`: integer from 1 to 10000 | 24 hours |
| `revoke_session` | `{sessionId}` (UUID) | 1 hour (time to apply) |
| `revoke_user_sessions` | `{userRef}` | 1 hour (time to apply) |
| `require_mfa` | `{userRef}` | 7 days |
| `suspend_export` | `{}` | 24 hours |
| `quarantine_object` | `{bucket, name}`: a bucket id and an object name | 7 days |
| `recommend` | `{}` | 30 days (only shown) |
| `withdraw` | `{decisionId}` (an earlier decision) | 24 hours (time to apply) |
| `announce_key` | `{keyId, publicKey}` | 30 days |

For `revoke_session`, `revoke_user_sessions` and `withdraw`, the action itself is permanent, and the lifetime is only how long it may be applied. `quarantine_object` stays until Bauta's admin releases the object. Everything else is lifted by Bauta when it expires.

`announce_key` adds an OPALAVA signing key. Bauta MUST NOT trust the new key until an owner confirms its fingerprint out of band, as in step 4 of enrollment. It is the only way to rotate OPALAVA's key without enrolling again.

### 6.2 What Bauta checks, in this order

Bauta checks each decision in this order. The first check that fails is the rejection code.

1. `protocol_mismatch`: `protocol` is not `bauta-opalava/1`, or `kind` is not `decision`.
2. `unknown_key`: `keyId` is not a pinned, confirmed OPALAVA key.
3. `bad_signature`: the signature does not verify under that key.
4. `wrong_installation`: `installationId` is not this installation.
5. `replayed`: this `decisionId` was already received.
6. `sequence_regressed`: `sequence` is not greater than the last one accepted.
7. `unknown_action`: `action` is not in 6.1.
8. `bad_scope`: `scope` is missing a field, has an extra one, or a value is out of range (including CIDR prefix limits and `perMinute`).
9. `lifetime_exceeds_ceiling`: `expiresAt − notBefore` is longer than the action's limit, or `notBefore` is after `expiresAt`.
10. `expired`: `expiresAt` is in the past.
11. `not_yet_valid`: `notBefore` is more than 5 minutes in the future. Such a decision is kept and checked again later, not discarded.

A decision that passes every check is **valid**. What Bauta does with a valid decision is Bauta's own policy, not this protocol's:

- It applies it automatically, only for action classes an owner has switched on.
- Otherwise it queues it for an admin.

Bauta MAY refuse a valid decision for local reasons, such as rate caps, protected address ranges or protected accounts. It reports that as `decision.rejected` with `detail.code: "local_policy"`.

### 6.3 Feedback

Bauta reports what happened to every decision it received, in a later events batch, using the `decision.*` event types. A rejection carries the code from 6.2 or `local_policy`. OPALAVA MUST NOT treat a decision as having taken effect until it receives `decision.applied`.

## 7. Bauta key rotation and disconnecting

- `POST …/keys`: a signed message, signed with Bauta's **current** key, whose payload is `{protocol, kind: "key_rotation", installationId, keyId, newKeyId, newPublicKey, sentAt}`. Its answer is `200 {"bautaKeyFingerprint": …}`. From then on, OPALAVA accepts only the new key, and OPALAVA's screen shows the new fingerprint.
- `POST …/disconnect`: a signed message whose payload is `{protocol, kind: "disconnect", installationId, keyId, sentAt}`. OPALAVA revokes the credential and answers `200`. Disconnecting in Bauta also works when OPALAVA cannot be reached: Bauta deletes its credential, forgets the pinned keys and lifts every restriction that came from OPALAVA.
- An OPALAVA operator can revoke the credential at any time. Bauta then gets `401 source_token_invalid`.

## 8. Failure behaviour

- If OPALAVA is unreachable, Bauta keeps serving requests. Events wait in a bounded spool, and the oldest are dropped and counted in `dropped`. Restrictions already applied expire on their own schedule.
- If Bauta stops sending, OPALAVA shows the installation as silent once no batch has arrived for 15 minutes.

## 9. Test vectors

`bauta-opalava-1.vectors.json` contains:

- two fixed test key pairs (`bauta`, `opalava`), given as 32-byte seeds and public keys, with their fingerprints. They are test keys only and MUST NOT be accepted by a production build;
- canonicalisation cases: an input, plus either the expected canonical string or `"error"`;
- one signed `enroll` message and one signed `events` batch;
- decisions, each with the time of the check (`checkAt`) and the expected result, either `"valid"` or a rejection code from 6.2. They are checked against the installation id `installationId`, with `lastSequence` and `seenDecisionIds` as the state before each one.

Both implementations MUST produce exactly the canonical strings and signatures in the file, and MUST reach the expected result for every decision.
