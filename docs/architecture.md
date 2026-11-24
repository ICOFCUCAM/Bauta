# Architecture

![Applications reach PostgreSQL through Sentinel; Auth, Storage, Realtime, Edge Functions and Webhooks run on it, on your own infrastructure](images/architecture/overview.svg)

Stopalava is a single Node.js process in front of PostgreSQL. All authorization lives in the database. The HTTP layer handles authentication, translation and defence.

```
             ┌──────────────────────────── Stopalava ────────────────────────────┐
 client ───▶ │ Sentinel (onRequest)  →  route  →  Sentinel (preHandler, body)  →  │
             │   blocklist · rate limit · WAF on path/query/headers              │
             │                                                                   │
             │  /auth/v1      /rest/v1      /storage/v1     /realtime/v1   /sentinel/v1
             │     │             │               │               │              │
             │     └──── Database.asUser(claims) ───────────────┘              │
             │            BEGIN; SET LOCAL ROLE <role>;                        │
             │            set_config('request.jwt.claims', …)                  │
             └──────────────────────────────┬────────────────────────────────────┘
                                            ▼
                                       PostgreSQL
                       RLS policies · auth.uid() · triggers → NOTIFY
```

## Request lifecycle

![Sentinel inspects each request at onRequest, preHandler and onResponse; rejected requests never reach the database](images/architecture/sentinel.svg)

1. **`onRequest`**: Sentinel checks the IP blocklist, per-IP and per-auth-endpoint rate limits, and runs the WAF over the path, query, headers, user agent and credentials. Rejected requests never reach routing or the database.
2. **Body parsing**: JSON parsing rejects `__proto__` and `constructor.prototype` keys outright. Storage uploads use a raw-buffer parser in their own scope.
3. **`preHandler`**: the WAF inspects the parsed body.
4. **Handler**: the caller's identity comes from the `Authorization: Bearer` user token or, failing that, the `apikey` project key. Database work runs inside `Database.asUser`, a transaction that switches to the `anon`, `authenticated` or `service_role` role and exposes the JWT claims to SQL. **Row-level security decides what the request may touch.**
5. **`onResponse`**: Sentinel's behavioural detectors look at the outcome (404 bursts, 401 bursts) and metrics are recorded.

## Why identifiers can't be injected

The REST layer introspects the exposed schema (`SchemaCache`). Every table, column and function name in a request is looked up in that cache and quoted. Unknown names return 400 or 404 and are never interpolated. Every value travels as a bind parameter (`$n`). Operators come from a fixed allow-list. `limit` and `offset` are parsed as integers and capped.

## Realtime

![Realtime: only the primary key travels through NOTIFY and each row is re-read as the subscriber, so RLS applies](images/architecture/realtime.svg)

Tables opt in with `SELECT realtime.enable('public.t')`. That installs an `AFTER` row trigger which sends `pg_notify('stopalava_realtime', {schema, table, type, pk})`. Only the primary key travels through NOTIFY: this avoids the 8 KB payload limit and keeps row data out of the notification channel. One dedicated connection `LISTEN`s and reconnects with exponential backoff. For each subscriber, the row is re-read **as that subscriber** with their subscription filter applied, so RLS governs realtime exactly as it governs REST. Expired tokens are disconnected.

## Storage

![Storage: metadata in storage.objects under RLS, bytes on disk or in an S3-compatible bucket](images/architecture/storage.svg)

Object metadata lives in `storage.objects`, with RLS. Bytes live in an object backend (`src/storage/backends.ts`): on disk at `STORAGE_DIR/<bucket>/<object-uuid>`, or in an S3-compatible bucket at `<prefix><bucket>/<object-uuid>` (a small Signature V4 client, `src/storage/s3.ts`). User-supplied object names never become filesystem paths, which removes path traversal by construction. The file is written to a temporary name and renamed before the metadata transaction commits, so a failed write leaves no row behind. Downloads are served with `nosniff`, a sandboxing CSP, and `Content-Disposition: attachment` for any type a browser could execute.

## Sentinel

| Component   | File                      | Role                                                                            |
| ----------- | ------------------------- | ------------------------------------------------------------------------------- |
| Rule engine | `src/sentinel/rules.ts`   | Validation (including the ReDoS heuristic), normalization, matching             |
| Runtime     | `src/sentinel/index.ts`   | Hooks, reputation, rate limits, brute force, blocks, event buffer, feed updates |
| Auditor     | `src/sentinel/auditor.ts` | Posture checks and threat report                                                |
| Admin API   | `src/sentinel/routes.ts`  | Service-role management endpoints                                               |

State that must survive restarts or be shared between instances is stored in the `sentinel` schema: events, blocks, the last good feed and custom rules. Hot counters (rate windows, reputation, login failures, 401 and 404 counts) are fixed windows counted in memory and synced every second to a shared store (an `UNLOGGED` Postgres table, or Redis), so every server enforces the same totals. Blocks, rule changes and revocations reach the other servers at once over `LISTEN`/`NOTIFY` (`src/sentinel/counters.ts`, `src/coordination.ts`). Security events are buffered and written in batches every two seconds.

## Migrations

`src/db/migrate.ts` applies `migrations/NNNN_*.sql` (source `core`), then the project's own `MIGRATIONS_DIR` (source `app`). Each migration runs in its own transaction under a Postgres advisory lock, so several instances can boot at once. Applied migrations are recorded in `stopalava.schema_migrations` with a SHA-256 checksum. Editing an applied migration stops the server from starting.

## Source map

```
src/
  index.ts         process entrypoint: config, listen, graceful shutdown
  server.ts        app assembly: logging, request ids, CORS, errors, health, metrics
  config.ts        validated environment configuration
  context.ts       shared dependencies + caller identity helpers
  metrics.ts       dependency-free Prometheus registry
  db/              pool, per-request role impersonation, migrations
  auth/            JWT, password hashing, auth routes
  rest/            schema cache, query builder, REST routes
  realtime/        LISTEN/NOTIFY fan-out over WebSocket
  storage/         buckets, objects, signed URLs
  sentinel/        rules, runtime, auditor, admin routes
```
