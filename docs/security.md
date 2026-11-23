# Security model

## What Stopalava protects against

| Threat                                                      | Control                                                                                                                                                                                                                  |
| ----------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Users reading or modifying other users' data                | PostgreSQL RLS. Every request runs as a database role with the caller's JWT claims.                                                                                                                                      |
| SQL injection through the API                               | Identifiers are validated against the live schema and quoted. Values are always bind parameters. Operators come from an allow-list.                                                                                      |
| Mass updates or deletes                                     | `PATCH` and `DELETE` without a filter are refused                                                                                                                                                                        |
| Token forgery and algorithm confusion                       | Tokens must be HS256, issuer-pinned and signed with your secret. `alg: none` and RS/ES tokens are rejected and flagged.                                                                                                  |
| Stolen refresh tokens                                       | Rotation on every use. Reusing a token revokes the whole session family and raises a `token_reuse` event.                                                                                                                |
| Password guessing                                           | scrypt (N=2¹⁵) hashing, a password policy, per-account and per-IP lockout, constant-time comparison, and a dummy hash for unknown accounts so timing doesn't reveal which accounts exist                                 |
| Path traversal in storage                                   | Object names never become filesystem paths. Files are stored by UUID.                                                                                                                                                    |
| Stored XSS through uploads                                  | `nosniff`, a sandboxing CSP, and forced download for any type a browser could execute                                                                                                                                    |
| Prototype pollution                                         | The JSON parser rejects `__proto__` and `constructor.prototype`                                                                                                                                                          |
| Realtime data leaks                                         | Each event is re-read under the subscriber's role, so RLS applies                                                                                                                                                        |
| Credential leakage in logs                                  | Authorization, apikey and cookie headers and token query parameters are redacted                                                                                                                                         |
| Probing, scanning and floods                                | Sentinel: signatures, behaviour detection, rate limits, automatic expiring blocks                                                                                                                                        |
| Account takeover with stolen passwords                      | TOTP MFA (`aal2`) usable in RLS; secrets encrypted at rest (AES-256-GCM); code replay and guessing limits; factor changes need `aal2`                                                                                    |
| OAuth account takeover by pre-registering a victim's email  | OAuth logins link to an existing account by email only when both sides proved ownership of the address                                                                                                                   |
| Email-link abuse (open redirects, token theft, enumeration) | Redirects limited to `SITE_URL` and an allow-list; single-use, expiring, hashed tokens; codes burned after 5 wrong guesses; recovery and OTP endpoints never reveal whether an account exists; per-user email rate limit |
| OAuth CSRF and code interception                            | Single-use expiring `state`; PKCE between Stopalava and the provider and between the app and Stopalava; auth codes burn on first use                                                                                     |
| Privilege escalation through the custom claims hook         | Protected claims (`sub`, `role`, `aal`, `session_id`…) are restored after the hook runs                                                                                                                                  |
| Unauthorized realtime channel access                        | Private channels authorized by RLS on `realtime.messages`; payload and rate limits per connection                                                                                                                        |
| SSRF through webhooks                                       | Private, loopback, link-local/metadata, CGNAT, ULA, NAT64 and IPv4-mapped targets refused at creation, before each delivery, and at connection time (defeats DNS rebinding); no redirects; response size capped          |
| Webhook spoofing                                            | HMAC-SHA256 signatures with timestamps                                                                                                                                                                                   |
| Signed upload URLs abused for other paths                   | Upload tokens are bound to a single bucket and path, and permission is checked against RLS when signing                                                                                                                  |

## Sentinel detection layers

1. **Signatures.** `rules/core.json` holds 26 rules across SQL injection, XSS, traversal, command injection, SSRF, JNDI/Log4Shell, SSTI, prototype pollution, NoSQL operators, CRLF, scanner user-agents, vulnerable-software probes and JWT forgery. Before matching, inputs are normalized against evasion tricks: up to three layers of URL encoding, HTML and `\u` escapes, full-width Unicode (NFKC), null bytes and SQL inline comments. Each match adds its severity to the request's score. A score of `SENTINEL_BLOCK_SCORE` (default 5) or more is rejected with 403; lower scores are logged.
2. **Reputation.** Every match, permission error and suspicious behaviour adds points to the source IP. Reaching 3 × `SENTINEL_BLOCK_SCORE` within 10 minutes blocks the IP for `SENTINEL_BLOCK_SECONDS`.
3. **Behaviour.** These detectors need no signature, so they also catch techniques nobody has written a rule for yet:

   | Detector                       | Trigger                                                                   |
   | ------------------------------ | ------------------------------------------------------------------------- |
   | Content discovery              | ≥ 25 distinct 404 paths in 5 min                                          |
   | Token guessing                 | ≥ 60 responses with status 401 in 5 min                                   |
   | Account brute force            | `SENTINEL_BRUTE_FORCE_THRESHOLD` failures per account in 15 min → lockout |
   | Credential stuffing / spraying | 3× that threshold per IP across any accounts → IP block                   |
   | Request flood                  | More than 3× the per-minute rate limit → IP block                         |
   | Session hijack                 | Refresh-token reuse                                                       |
   | RLS probing                    | Repeated permission-denied errors                                         |
   | Realtime flood                 | More than 50 sockets per IP                                               |

4. **Signed rule feed.** Signatures for new attack techniques can be delivered without upgrading Stopalava. Feeds must be Ed25519-signed (`npm run sign-feed`). Unsigned or tampered feeds, and feeds served over plain HTTP, are refused, and rule patterns are screened for ReDoS before loading. The last good feed is persisted, so it survives restarts and feed outages.

5. **Posture audit and threat report.** These check for the configuration mistakes real attacks exploit, and turn the observed attacks into recommendations. See `GET /sentinel/v1/audit` and `GET /sentinel/v1/report`.

### Tuning false positives

- Run `POST /sentinel/v1/test` with the payload that was blocked to see which rules fired.
- Override a bundled rule by adding a custom rule with the **same id**: lower its `severity`, or narrow its `targets` or `pattern`. Custom rules take precedence over feed rules, which take precedence over core rules.
- Add trusted infrastructure (monitoring, internal services) to `SENTINEL_ALLOWLIST`.

## Known limitations

- Sentinel reduces risk; it is not a guarantee. Strict RLS policies remain your primary control. Act on the audit's findings.
- Rate, reputation and lockout counters are per instance. Blocks are shared through Postgres every 30 seconds.
- Access tokens are stateless and stay valid until they expire after logout or a ban. Keep `ACCESS_TOKEN_TTL` short.
- Realtime DELETE events reveal the deleted row's primary key to all subscribers of that table.
- Behind a reverse proxy, set `TRUST_PROXY=true` **only** if the proxy overwrites `X-Forwarded-For`. Otherwise clients can spoof their IP and dodge blocks.

## Reporting vulnerabilities

See [SECURITY.md](../SECURITY.md).
