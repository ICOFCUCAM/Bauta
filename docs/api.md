# API reference

All endpoints take credentials in one of two ways:

- `apikey: <anon or service_role key>`: the project key.
- `Authorization: Bearer <access_token>`: a signed-in user. This takes precedence over `apikey`.

A machine-readable OpenAPI 3.1 description is served at `GET /openapi.json`. The official client library is [`@stopalava/client`](../packages/client/README.md).

Errors always have this shape:

```json
{ "error": "machine_readable_code", "message": "Human readable message", "request_id": "…" }
```

Every response carries an `X-Request-Id` header. Send your own `X-Request-Id` (8–128 characters from `A-Za-z0-9._-`) to correlate logs across services.

Every response also carries `RateLimit-Limit`, `RateLimit-Remaining` and `RateLimit-Reset` (seconds until the window resets), so clients can pace themselves. 429 responses include `Retry-After`.

## Auth (`/auth/v1`)

| Method & path                          | Auth    | Description                                                                                    |
| -------------------------------------- | ------- | ---------------------------------------------------------------------------------------------- |
| `POST /signup`                         | key     | `{email, password, data?}` → session                                                           |
| `POST /token?grant_type=password`      | key     | `{email, password}` → session                                                                  |
| `POST /token?grant_type=refresh_token` | key     | `{refresh_token}` → new session (rotates the token)                                            |
| `GET /user`                            | user    | Current user                                                                                   |
| `PUT /user`                            | user    | `{password?, data?}`. A password change revokes all _other_ sessions.                          |
| `POST /logout?scope=local\|global`     | user    | Revoke this session (`local`) or every session (`global`)                                      |
| `GET /admin/users?page=&per_page=`     | service | List users                                                                                     |
| `POST /admin/users`                    | service | `{email, password, user_metadata?, app_metadata?}`                                             |
| `PUT /admin/users/{id}`                | service | `{user_metadata?, app_metadata?, ban_duration?: seconds \| "none"}`. Banning revokes sessions. |
| `DELETE /admin/users/{id}`             | service | Delete user                                                                                    |

A session is `{access_token, token_type, expires_in, expires_at, refresh_token, user}`.

**Password policy:** at least 8 characters, at most 256, not on the common-password list, not a single repeated character, and must not contain the email's local part.

**Refresh-token reuse:** presenting a refresh token that was already exchanged revokes the whole session and returns `401 refresh_token_reused`. This is the signal that the token was copied.

| Error code                        | Status | Meaning                                                  |
| --------------------------------- | ------ | -------------------------------------------------------- |
| `invalid_credentials`             | 400    | Wrong email or password. Deliberately doesn't say which. |
| `too_many_attempts`               | 429    | Account or IP is locked out after repeated failures      |
| `weak_password`                   | 422    | Fails the password policy                                |
| `user_already_exists`             | 422    | Email already registered                                 |
| `user_banned`                     | 403    | User is banned                                           |
| `token_expired` / `invalid_token` | 401    | Bad or expired access token                              |

## REST (`/rest/v1`)

| Method & path               | Description                                     |
| --------------------------- | ----------------------------------------------- |
| `GET /{table}`              | Read rows                                       |
| `HEAD /{table}`             | Count only, in `Content-Range: */N`             |
| `POST /{table}`             | Insert one object or an array of up to 1000     |
| `PATCH /{table}?filters`    | Update matching rows. **A filter is required.** |
| `DELETE /{table}?filters`   | Delete matching rows. **A filter is required.** |
| `POST\|GET /rpc/{function}` | Call a SQL function with named arguments        |
| `GET /`                     | Schema description (service key)                |
| `POST /_reload`             | Reload the schema cache (service key)           |

**Query parameters**

| Parameter         | Example                                                                 |
| ----------------- | ----------------------------------------------------------------------- |
| `select`          | `select=id,title,author:user_id` (with `alias:column`)                  |
| `order`           | `order=created_at.desc.nullslast,id`                                    |
| `limit`, `offset` | `limit=20&offset=40`. `limit` is capped at 1000.                        |
| Column filter     | `status=eq.active`                                                      |
| Logic             | `or=(status.eq.active,and(priority.gte.3,done.is.false))`, `not.or=(…)` |

**Operators:** `eq neq gt gte lt lte` · `like ilike` (`*` is a wildcard) · `is` (`null`, `true`, `false`, `unknown`) · `in.(a,b,"c d")` · `cs cd` (contains / contained by, for arrays and jsonb) · `fts wfts` (full-text search) · any operator can be prefixed with `not.`.

**Headers**

| Header                                      | Effect                                                               |
| ------------------------------------------- | -------------------------------------------------------------------- |
| `Prefer: return=representation`             | Return affected rows (default: no body)                              |
| `Prefer: count=exact`                       | Total in `Content-Range: 0-19/240`                                   |
| `Prefer: resolution=merge-duplicates`       | Upsert on the primary key, or `?on_conflict=col1,col2`               |
| `Prefer: resolution=ignore-duplicates`      | `ON CONFLICT DO NOTHING`                                             |
| `Accept: application/vnd.pgrst.object+json` | Return a single object. Responds 406 unless exactly one row matches. |

**Database errors** map to HTTP like this: RLS or a missing grant → 403, unique violation → 409, foreign key → 409, not-null / check / bad value → 400, statement timeout (15 s) → 504.

## Storage (`/storage/v1`)

| Method & path                             | Auth     | Description                                                                           |
| ----------------------------------------- | -------- | ------------------------------------------------------------------------------------- |
| `POST /bucket`                            | service  | `{id, public?, file_size_limit?, allowed_mime_types?: ["image/*"]}`                   |
| `GET /bucket`                             | key/user | Buckets visible to the caller                                                         |
| `DELETE /bucket/{id}`                     | service  | Bucket must be empty                                                                  |
| `POST /object/{bucket}/{path}`            | key/user | Upload the raw body. `Content-Type` is stored. `x-upsert: true` overwrites.           |
| `PUT /object/{bucket}/{path}`             | key/user | Upload or replace                                                                     |
| `GET /object/{bucket}/{path}`             | key/user | Download, subject to RLS                                                              |
| `GET /object/public/{bucket}/{path}`      | none     | Download from a public bucket                                                         |
| `POST /object/sign/{bucket}/{path}`       | key/user | `{expiresIn}` (1 s – 7 days) → `{signedURL}`. Caller must be able to read the object. |
| `GET /object/sign/{bucket}/{path}?token=` | none     | Download through a signed URL                                                         |
| `DELETE /object/{bucket}/{path}`          | key/user | Delete, subject to RLS                                                                |
| `POST /object/list/{bucket}`              | key/user | `{prefix?, limit?, offset?}`                                                          |

By default, authenticated users fully control the objects they upload, and public buckets are readable by anyone. Add policies on `storage.objects` for anything else.

## Realtime (`/realtime/v1/websocket`)

Connect with `?apikey=<key>` and, for a signed-in user, `&access_token=<jwt>`.

```jsonc
// client → server
{ "type": "subscribe", "id": "s1", "table": "messages", "event": "INSERT", "filter": { "room": "eq.general" } }
{ "type": "unsubscribe", "id": "s1" }
{ "type": "ping", "id": "p" }

// server → client
{ "type": "connected", "role": "authenticated" }
{ "type": "subscribed", "id": "s1" }
{ "type": "change", "id": "s1", "table": "messages", "event": "INSERT", "record": { … } }
{ "type": "change", "id": "s1", "table": "messages", "event": "DELETE", "old": { "id": 7 } }
{ "type": "error", "id": "s1", "message": "…" }
```

`event` is `INSERT`, `UPDATE`, `DELETE` or `*`, or pass `events: [...]` for several. Limits: 100 subscriptions per connection and 50 connections per IP. Close code `4001` means the token is invalid or expired; reconnect with a fresh token.

## Sentinel (`/sentinel/v1`, service key)

| Method & path                                                                  | Description                                                                                                                                                |
| ------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `GET /report?hours=24`                                                         | Threat report: totals, new techniques, categories, top attackers and rules, blocks, recommendations, posture                                               |
| `GET /audit`                                                                   | Run the posture audit now                                                                                                                                  |
| `GET /events?ip=&kind=&min_severity=&limit=`                                   | Security event log                                                                                                                                         |
| `GET /audit-log?action=&target=&limit=`                                        | Append-only trail of admin actions: user create, update, ban, unban and delete; bucket create and delete; IP block and unblock; rule changes; feed updates |
| `GET /blocks` · `POST /blocks {ip, seconds?, reason?}` · `DELETE /blocks/{ip}` | Manage IP blocks                                                                                                                                           |
| `GET /rules` · `POST /rules {rule}` · `DELETE /rules/{id}`                     | List rules; manage custom rules                                                                                                                            |
| `POST /rules/update`                                                           | Check the signed rule feed now                                                                                                                             |
| `POST /test {path?, query?, body?, headers?, ua?, auth?}`                      | Dry-run the WAF on a sample                                                                                                                                |

## Operations

| Path                | Auth    | Description                                                    |
| ------------------- | ------- | -------------------------------------------------------------- |
| `GET /health`       | none    | `{status, version}`                                            |
| `GET /health/live`  | none    | Liveness probe                                                 |
| `GET /health/ready` | none    | Readiness: database and realtime listener. 503 when not ready. |
| `GET /metrics`      | service | Prometheus metrics                                             |
| `GET /openapi.json` | none    | OpenAPI 3.1 description of every endpoint                      |
