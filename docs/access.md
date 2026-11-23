# Access tokens and permissions

The service key can do anything, never expires, and the audit log can only call it "service_role". For people and automation, use **access tokens** instead:

- **Scoped:** each token has only the permissions its job needs.
- **Expiring:** tokens last 1 to 365 days (90 by default).
- **Revocable:** each token can be revoked on its own, taking effect within seconds.
- **Named:** the audit log records `token:<name> (stp_pat_abcd…)`.

Keep the service key for emergencies and server-side code that truly needs everything.

## Create a token

In **Studio → Access → New access token**, give the token a name, choose an expiry, and pick its permissions, or start from a role. The token is shown **once**; only its SHA-256 hash is stored.

With the API (you need `access:manage`):

```bash
curl -X POST $URL/admin/v1/tokens -H "apikey: $SERVICE_ROLE_KEY" -H 'content-type: application/json' \
  -d '{"name": "ci-deploy", "scopes": ["functions:read", "functions:write"], "expires_in_days": 30}'
```

`{"role": "developer"}` can be sent instead of `scopes`. A token can only create tokens with permissions it has itself, so a token can't escalate.

## Use a token

Send it wherever the service key works, in `apikey` or `Authorization: Bearer`:

```bash
curl $URL/rest/v1/orders -H "apikey: stp_pat_…"
```

You can also paste it on Studio's sign-in page: Studio shows only the pages the token may see. `GET /admin/v1/me` tells you which permissions the credential has.

Every route needs exactly one permission. A request with a token that lacks it gets `403 insufficient_permission`, and the error names the permission. Routes for signed-in users (sign-in, `/auth/v1/user`, realtime sockets) refuse tokens with `403 token_not_allowed`. A token that is unknown, expired or revoked gets `401 invalid_token`, and Sentinel records an `admin_token_rejected` event, because that is usually a leaked or forgotten credential.

When a token calls an Edge Function (for example from Studio's test panel), the token is removed from the request: function code never sees an admin credential.

## Permissions

| Permission                                           | Allows                                                                                |
| ---------------------------------------------------- | ------------------------------------------------------------------------------------- |
| `project:read`                                       | Overview, schema, generated types, the public anon key                                |
| `sql:read` / `sql:write`                             | Read-only SQL / any SQL as the database owner                                         |
| `data:read` / `data:write`                           | REST API on every table, bypassing RLS (the table editor)                             |
| `users:read` / `users:write`                         | List and view / create, change, ban and delete users                                  |
| `storage:read` / `storage:write`                     | List and download / upload, move, delete files and manage buckets                     |
| `functions:read` / `functions:write`                 | View / deploy, configure, invoke and delete Edge Functions                            |
| `functions:secrets`                                  | Project secrets for Edge Functions                                                    |
| `webhooks:read` / `webhooks:write`                   | Database webhooks                                                                     |
| `security:read` / `security:write`                   | Threat report, events, audit / IP blocks, rules, rule feed                            |
| `audit:read`                                         | The admin audit log                                                                   |
| `backups:read` / `backups:write` / `backups:restore` | View / take, test and delete backups, restore points and drills / restore and recover |
| `metrics:read`                                       | Prometheus metrics                                                                    |
| `realtime:broadcast`                                 | Server-side broadcasts                                                                |
| `access:manage`                                      | Access tokens                                                                         |

No permission reveals the service key: a token that could read it could do anything. Get it on the server with `npm run keys`.

## Roles

Roles are ready-made sets of permissions.

| Role             | Permissions                                                                                                                                                               |
| ---------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `owner`, `admin` | everything                                                                                                                                                                |
| `developer`      | `project:read`, SQL, data, `users:read`, storage, functions (with secrets), webhooks, `security:read`, `backups:read`, `audit:read`, `metrics:read`, `realtime:broadcast` |
| `security`       | `project:read`, security, `audit:read`, `users:read`, `backups:read`, `metrics:read`                                                                                      |
| `read_only`      | every `:read` permission                                                                                                                                                  |
| `billing`        | `project:read`, `metrics:read`                                                                                                                                            |

## Good practice

- One token per person and per automation, so revoking one doesn't break the others, and the audit log says who did what.
- Prefer short expiries for laptops (7 to 30 days); rotate automation tokens before they expire.
- The posture audit flags tokens unused for 90 days and tokens with every permission.

## API

| Method & path                  | Description                                                                 |
| ------------------------------ | --------------------------------------------------------------------------- |
| `GET /admin/v1/me`             | The acting credential and its permissions                                   |
| `GET /admin/v1/tokens`         | Tokens (never the token itself), the permission catalog and roles           |
| `POST /admin/v1/tokens`        | `{name, scopes \| role, expires_in_days?}` → `201` with `token`, shown once |
| `DELETE /admin/v1/tokens/{id}` | Revoke                                                                      |

Team members, with email sign-in, MFA and roles, come next (design 02, stage B).
