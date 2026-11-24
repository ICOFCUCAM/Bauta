# Design 11: Trust, retention and sign-in security

Register items: RISK-06, AUTH-12 to AUTH-15, AUTH-24 (sessions and tokens), AUTH-04 to AUTH-06, AUTH-08, AUTH-11 (hooks, templates, CAPTCHA), SEC-15, WH-13, RISK-10 (retention), SEC-17, SEC-18, RISK-07, RISK-08 (profiles and drift), FN-05, FN-06 (function versions), DB-46, DB-48, DB-50 (table editor), RISK-13 (compatibility). RT-01 stays partial. The guides are [security.md](../../security.md), [configuration.md](../../configuration.md#security-profiles), [api.md](../../api.md#tokens-and-claims), [functions.md](../../functions.md#versions-and-rollback) and [studio.md](../../studio.md).

## Goal

> Close the gaps a security review of a production deployment would find first: tokens that outlive a sign-out, a single shared signing secret, data that grows forever, permissive defaults, and no way to undo a bad deploy.

## 1. Instant session revocation

Access tokens stay stateless on the hot path; a revoked-session set makes them stoppable.

- `auth.session_revocations` is filled by triggers on `auth.refresh_tokens`: a family revoked or deleted becomes a revoked session. The database is the source of truth, so every path (sign-out, admin, ban, delete, SQL) is covered.
- The trigger sends `session_revoked` on the coordination channel. Each server holds the set in memory, seeded on start and re-synced periodically; entries older than the access token lifetime are dropped, because those tokens have expired anyway.
- The request that revoked a session re-syncs before answering, so a client that signs out and immediately retries its old token is refused even before the notification arrives.
- MFA upgrades a session in place by rotating its refresh-token family. That is not a sign-out, so it sets `stopalava.session_upgrade` for the transaction and the trigger skips it.

## 2. Signing keys

- `auth.signing_keys` holds ES256 or RS256 keys in four states: standby, current (at most one, enforced by a unique index), previous and revoked. Private keys are encrypted with a key derived from `STOPALAVA_JWT_SECRET`.
- Tokens carry `kid`. Verification picks HS256, a key of ours by `kid`, or a third-party issuer by `iss`. Standby and previous keys verify; revoked ones don't. Changes are broadcast (`keys`) so every server reloads.
- The JWKS lists every non-revoked key, so verifiers learn a new key before any token uses it. Rotation is create → activate → revoke the old one later; nobody is signed out.

## 3. Third-party tokens

Issuers are configured, never discovered. Tokens are verified against the issuer's JWKS (cached by jose) and, if set, its audience. The role is forced to `authenticated`: an outside identity provider must never be able to mint `service_role`. `auth.uid()` returns NULL for non-UUID subjects instead of failing.

## 4. Hooks, templates and CAPTCHA

- Hooks are a SQL function or an HTTPS endpoint, with Supabase's event and error shapes. HTTP calls are signed like Standard Webhooks with `AUTH_HOOK_SECRET` and time out after 5 seconds; a failing hook fails the request rather than silently allowing it.
- Templates live in `auth.email_templates`. Variables use Supabase's `{{ .Name }}` syntax, values are HTML-escaped, and a template without the link or code is refused, so a broken template can't lock users out. Studio previews them in a sandboxed frame with no scripts.
- CAPTCHA is checked server-side on sign-up, password sign-in, recovery and one-time codes; server-side callers with the service key are exempt.

## 5. Retention

One engine, two policies: security events (with optional archive) and finished webhook deliveries. Deletion is batched by `ctid` so the tables stay available. Archives are gzip JSON lines written before the delete. The audit log is excluded by design.

## 6. Profiles and drift

`SECURITY_PROFILE` changes defaults only; explicit settings win, except that strict profiles refuse the weakest ones in production so a misconfiguration fails at start-up rather than in an incident. Drift compares a fixed list of non-secret security settings with the approved baseline in `sentinel.config_baseline` and is reported by the posture audit.

## 7. Function versions

A trigger on `stopalava.functions` records each deploy (a version change), so the API, CLI and Studio can't bypass it; the newest 50 are kept. Rollback re-deploys through the normal deploy route, so it is checked and prepared like any other deploy and becomes a new version.

## 8. Table editor

Advanced filters build one PostgREST `and=(...)` logic tree with nested `or(...)` groups. Import parses CSV/TSV in the browser and inserts in batches of 500 through REST, so RLS and constraints apply. The relationship picker offers values from the referenced table.

## Not in this design

- **Old-row DELETE payloads (RT-01).** Row level security can't be evaluated on a row that no longer exists, so sending the old row would leak data to subscribers who couldn't read it. A safe design would evaluate the subscriber's policy inside the deleting transaction; it's deferred.
- **Location estimates for sessions.** That needs an IP geolocation database, which Stopalava doesn't ship.
