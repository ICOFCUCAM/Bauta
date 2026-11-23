# Design 03: Coordinating security across servers

Register items: RISK-05, SEC-01, OPS-13 (build order #3).

## Problem

Stopalava runs on several servers behind a load balancer, but Sentinel keeps its counters in each server's memory. With N servers:

- An attacker gets N times every limit: requests per minute, auth requests, password guesses per account, 401s and 404s before a block.
- IP blocks reach other servers only after up to 30 seconds (polling). Custom rules and revoked access tokens reach them only after a restart, or up to 10 seconds later.

## Goal

> Limits mean the same with one server or twenty, and a block, a rule or a revocation applies everywhere within about a second, with no extra infrastructure required.

## Shared counters

`SharedCounters` keeps Sentinel's checks synchronous and fast: no network round trip on the request path.

- Each counter is a key in a **fixed window** aligned to wall-clock boundaries, e.g. `rate:<ip>` per minute, `login:acct:<email>` per 15 minutes, `rep:<ip>` per 10 minutes.
- A server counts locally and adds what it last learned from the other servers: `estimate = others + local`.
- Every `SENTINEL_SYNC_MS` (default 1000 ms), each server sends its new counts to the shared store in one batch and gets the totals back.
- A counter read or counted on this server in the last 30 seconds is refreshed at every sync, by a read rather than a write. So a lockout check on one server sees the guesses made on another within one sync interval. (The first version refreshed only counters with new local counts, and the multi-server tests caught it.)
- Lag is bounded: across N servers, an attacker gets at most about one sync interval of extra requests per server before the shared total applies.
- Resetting a counter (a successful sign-in clears the account's failures, an unblock clears reputation) removes it everywhere.
- **Backends:**

| `SENTINEL_STORE`     | Shared through                                              | For                                                           |
| -------------------- | ----------------------------------------------------------- | ------------------------------------------------------------- |
| `postgres` (default) | An `UNLOGGED` table, with one upsert per sync per server    | Any deployment; no extra service                              |
| `redis`              | `INCRBY` + `PEXPIRE` in one pipeline per sync (`REDIS_URL`) | Large deployments, or keeping counter writes off the database |
| `memory`             | Nothing                                                     | A single server, or tests                                     |

- **When the store is unreachable,** counting continues locally: every server still enforces its own limits. An error is logged, the posture audit reports it, and syncing resumes by itself.
- Distinct 404 paths (scan detection) are counted per server and summed. A path seen by two servers counts twice: it errs towards blocking a scanner slightly sooner.

## Instant messages between servers

One Postgres connection per server `LISTEN`s on `stopalava_coordination`. Messages carry the sending server's id, so a server ignores its own.

| Message             | Effect on other servers                                                               |
| ------------------- | ------------------------------------------------------------------------------------- |
| `block` / `unblock` | The IP block list changes immediately (the 30-second sync stays as a safety net)      |
| `rules`             | Custom rules are reloaded                                                             |
| `access`            | A revoked token or ended session is forgotten from the cache; member changes clear it |

It reconnects with backoff like the realtime listener. Messages missed while disconnected are covered by the periodic syncs and the 10-second credential cache.

## Visibility

- Each server records a heartbeat in `sentinel.nodes`. The threat report and Studio's Security page show the store, the servers seen in the last minute, and the last sync error.
- Metrics: `stopalava_sentinel_sync_failures_total` and `stopalava_sentinel_servers`.
- Posture: a finding when `memory` is used while other servers are active, and when syncing has failed for over a minute.
