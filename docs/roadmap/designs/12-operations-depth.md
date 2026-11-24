# Design 12: Operating webhooks, Sentinel, realtime and functions

Register items: WH-03, WH-04, WH-06, WH-07, WH-08 (webhooks), SEC-02, SEC-03, SEC-04, SEC-05, SEC-14, SEC-16, SEC-19, SEC-21, SEC-23 (Sentinel operations), RT-08, RT-09, RT-10, RT-12, RISK-11 (realtime), FN-04, FN-15, FN-16, FN-19 (functions), AUTH-17, AUTH-21, ST-AUTH-02 (auth), ST-TBL-01 to ST-TBL-04, ST-HOME-04, DB-16 (Studio and database), and ST-TBL-05, ST-TBL-07, ST-TBL-08, ST-TBL-12, ST-AUTH-03, ST-HOME-08 (already built). The guides are [api.md](../../api.md), [security.md](../../security.md#operating-sentinel), [functions.md](../../functions.md), [login-providers.md](../../login-providers.md#testing-a-provider), [database.md](../../database.md#connection-encryption) and [studio.md](../../studio.md).

## Goal

> Make the features that already work safe to operate day to day: change them gradually, see what they are doing, undo mistakes, and prove they still do their job.

## 1. Webhooks

- **One request builder** (`deliveryRequest`) serves deliveries, previews and test events, so a preview is byte-for-byte what receivers get (with a placeholder id and the current timestamp).
- **Idempotency key** `<webhook id>:<delivery id>` is stable across retries and replays; replays add `x-stopalava-replay: n`. Receivers that dedupe are safe by construction.
- **Retry policy per webhook** (attempts, first backoff, cap, timeout) replaces the constants; the defaults keep the old behaviour.
- **Replay** is bounded (1,000), counts first (`dry_run`), and refuses to repeat successful deliveries without `confirm`: the server, not the UI, enforces the warning.

## 2. Sentinel

- **Stages** live in `sentinel.rule_modes` and are loaded by every server (the existing `rules` coordination message). `off` rules are not evaluated; `observe` matches are recorded at severity 1 and excluded from the score. The previous stage is kept for one-step rollback.
- **Simulator** replays a rule over `stopalava.logs` (path with query, user agent). Bodies and most headers are deliberately not logged, so those targets are reported as not replayable rather than silently ignored.
- **Exceptions** are narrow by construction (a rule plus a path prefix or an IP, with a note and optional expiry). A global exception would hide a rule switched off; that is what `off` is for, and it shows in coverage and the audit.
- **Coverage** runs `rules/corpus.json` against the live rule set, modes and overrides included. The same corpus drives the unit tests, so adding a rule means adding a sample.
- **Incidents** copy events in as JSON, so evidence outlives event retention; status changes and actions are written to the timeline automatically.
- **History**: scheduled audits (and explicit runs) are stored with a score; page views of the audit aren't, so the history reflects the schedule.
- **Feed health** is persisted (last success, consecutive failures) so a restart doesn't hide a failing feed.

## 3. Realtime

- **Quotas** come from configuration: per server, IP and user, plus channels and subscriptions per connection.
- **Backpressure** uses the socket's `bufferedAmount`: above the limit, messages to that client are dropped and counted; at twice the limit it is closed with 4008. The server never queues without bound for a slow reader.
- **Debugger**: an in-memory ring of the last 1,000 events per server. Private channel payloads are never kept; public ones are truncated (anyone may read them by joining anyway).
- **Load test**: `runLoad` is a library function used by the test suite (300 clients) and `npm run bench:realtime` for real servers.

## 4. Functions

- **Lockfiles**: `deno cache --lock` records integrity at deploy; with a lockfile, resolution is `--frozen`. Deno re-verifies jsr and URL modules from its cache but npm packages only on download, so npm integrity is also compared with the registry metadata the cached tarball was verified against. The ready marker records which lockfile a build was verified with, so a different one is checked again.
- **Previews** are separate builds with their own runtime name (`<name>~preview`), so they never share warm processes or state with production. The preview id in a header is the capability for the code; the function's own key requirement still applies.
- **Tests** run as real requests in the sandbox. Promotion runs them against the preview and deploys through the ordinary route, so it is versioned and audited like any deploy.
- **Secrets**: earlier values are kept encrypted (10 versions); a scope hides a secret from other functions (their `Deno.env.get` returns undefined rather than a permission error); last use is written at most once a minute per secret.

## 5. Auth

- **Impersonation** is a separate permission. Tokens are short (at most an hour and the access token lifetime, so early revocation outlives them), read-only by default, carry who and why, and are revoked through the same session-revocation path as sign-outs. Writes with a writable token are audited per request.
- **Provider diagnostics** never sign anyone in. The credential probe sends a made-up authorization code: providers answer `invalid_grant` only after authenticating the client, `invalid_client` when they can't.

## 6. Studio and database

- Column and constraint tools generate SQL and hand it to the existing review flow (risk check, preview on a copy, run), so they add no new way to change the schema.
- Database TLS is reported from `pg_stat_ssl`; `DATABASE_REQUIRE_TLS` refuses to start unencrypted. The connection URL is not rewritten, because `pg_dump` and `pg` interpret `sslmode` differently.

## Not in this design

- Presence authorization UI (RT-04) and a durable replay cursor for realtime (RT-06).
- Provider configuration from Studio (ST-AUTH-01, AUTH-20): providers stay in environment variables.
- Risk-based sessions and adaptive MFA (SEC-08, SEC-09, SEC-11).
