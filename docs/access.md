# Team members, access tokens and permissions

Two kinds of credential replace the shared service key for day-to-day work:

- **Team members:** people with their own email sign-in, password, two-factor authentication, role and short sessions.
- **Access tokens:** scoped, expiring credentials for automation (or for a person's scripts).

Both use the same permissions, and the audit log names who acted.

## Team members

### Invite

In **Studio → Access → Invite member**, enter the email and a role, or use `POST /admin/v1/members {email, role}` (needs `access:manage`).

- With email set up (`SMTP_URL`), the invitation is emailed. The link is also shown once, so you can pass it on yourself.
- The link works once, for 7 days. Inviting the same email again issues a new link.
- The first owner is invited with the service key, or with a token that has `access:manage`.

The invitee opens the link, chooses a name and a password (the project's password policy applies), and signs in at `/studio` with email and password.

### Two-factor authentication

- Members set up TOTP from their **Account** page with any authenticator app (1Password, Google Authenticator, Authy…).
- With `ADMIN_REQUIRE_MFA` (on by default in production; switchable under **Project settings → Team access**, which also lists the members still without it), owners and admins must set it up at their first sign-in, and can do nothing else until they do.
- After setup, every sign-in asks for a 6-digit code. Each code works once, and five wrong codes end the attempt.
- Lost device: an owner or admin uses **Reset 2FA** on the member, who then sets it up again.
- The posture audit flags owners and admins without MFA.

### Sessions

- Sign-in gives a session (`stp_ses_…`), sent like a token. By default it ends after **1 hour without use** and **12 hours** after sign-in. Owners set both under **Project settings → Team access** (`ADMIN_SESSION_IDLE_MINUTES`, 5 minutes to a day; `ADMIN_SESSION_HOURS`, 1 hour to 30 days). The idle limit applies to every session at once; the length applies to new sign-ins.
- Members see their sessions on the Account page and can end any of them. Changing the password ends all other sessions.
- Wrong passwords are counted per account and per IP, like app sign-ins: after repeated failures, sign-in is locked for a while.

### Your profile and activity

- **Name:** members change their own name on the Account page. It shows in the sidebar, the members list and the audit log.
- **Email:** members change their address with their current password. A link goes to the new address (valid as long as a password-reset link) and the old address is told. The address changes only when the link is used; every session then ends, and the member signs in with the new address. Members who sign in through single sign-on take their address from the identity provider.
- **Theme:** light, dark or the system's, kept in the browser.
- **Your activity:** the Account page's second tab lists what you did, from the audit log, newest first, including entries made under an earlier address.

### Roles and the rules about owners

- A member's role decides their permissions (see Roles below). Changing a role or disabling a member ends their sessions at once. Their tokens are limited to the new role, or stop working entirely when the member is disabled or removed.
- Only owners can add, change or remove owners.
- Nobody can change their own role or status.
- The last active owner can't be demoted, disabled or removed.

### Members API

| Method & path                                                    | Description                                                                                                                                 |
| ---------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------- |
| `POST /admin/v1/session`                                         | Sign in `{email, password}` → `{access_token, expires_at, mfa}`. `mfa` is `pending` (send a code next), `setup` (set up MFA first) or `ok`. |
| `POST /admin/v1/session/mfa`                                     | `{code}`: complete a pending sign-in                                                                                                        |
| `DELETE /admin/v1/session`                                       | Sign out                                                                                                                                    |
| `POST /admin/v1/invites/accept`                                  | `{token, name, password}`                                                                                                                   |
| `POST /admin/v1/me/mfa`, `POST /admin/v1/me/mfa/verify`          | Set up TOTP: get the secret, then confirm with `{code}`                                                                                     |
| `PUT /admin/v1/me/password`                                      | `{current_password, password}`                                                                                                              |
| `GET /admin/v1/me/sessions`, `DELETE /admin/v1/me/sessions/{id}` | Your sessions                                                                                                                               |
| `PATCH /admin/v1/me`                                             | `{name}`: your name                                                                                                                         |
| `POST /admin/v1/me/email`                                        | `{email, password}` → 202: send a confirmation link to the new address                                                                      |
| `POST /admin/v1/session/email-change`                            | `{token}`: confirm the change (no sign-in needed)                                                                                           |
| `GET /admin/v1/me/audit`                                         | Your own audit entries: `?action=` prefix, `?limit=`, `?before=` (the `next` of the previous page)                                          |
| `GET/POST /admin/v1/members`                                     | List members; invite `{email, role}` (`access:manage`)                                                                                      |
| `PATCH /admin/v1/members/{id}`                                   | `{role}` or `{status: "active" \| "disabled"}`                                                                                              |
| `DELETE /admin/v1/members/{id}`                                  | Remove a member                                                                                                                             |
| `POST /admin/v1/members/{id}/reset-mfa`                          | Remove a member's MFA                                                                                                                       |

# Access tokens

The service key can do anything, never expires, and the audit log can only call it "service_role". For people and automation, use **access tokens** instead:

- **Scoped:** each token has only the permissions its job needs.
- **Expiring:** tokens last 1 to 365 days (90 by default).
- **Revocable:** each token can be revoked on its own, taking effect within seconds.
- **Named:** the audit log records `token:<name> (stp_pat_abcd…)`.

Keep the service key for emergencies and server-side code that truly needs everything.

## Create a token

Every member can create tokens for their own scripts, limited to their role, and see and revoke only their own. With `access:manage`, you see and revoke everyone's.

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

| Permission                                           | Allows                                                                                                                                            |
| ---------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------- |
| `project:read`                                       | Overview, schema, generated types, the public anon key; database tools that only read (snapshot, diff, checks, objects, size, statistics)         |
| `sql:read` / `sql:write`                             | Read-only SQL, connections and Explain / any SQL as the database owner, previews, Explain Analyze, maintenance, cancelling connections, rollbacks |
| `data:read` / `data:write`                           | REST API on every table, bypassing RLS (the table editor)                                                                                         |
| `users:read` / `users:write`                         | List and view / create, change, ban and delete users                                                                                              |
| `storage:read` / `storage:write`                     | List and download / upload, move, delete files and manage buckets                                                                                 |
| `functions:read` / `functions:write`                 | View / deploy, configure, invoke and delete Edge Functions                                                                                        |
| `functions:secrets`                                  | Project secrets for Edge Functions                                                                                                                |
| `webhooks:read` / `webhooks:write`                   | Database webhooks                                                                                                                                 |
| `security:read` / `security:write`                   | Threat report, events, audit / IP blocks, rules, rule feed                                                                                        |
| `audit:read`                                         | The admin audit log                                                                                                                               |
| `backups:read` / `backups:write` / `backups:restore` | View / take, test and delete backups, restore points and drills / restore and recover                                                             |
| `metrics:read`                                       | Prometheus metrics; observability dashboards, health, usage, alert rules (read)                                                                   |
| `logs:read`                                          | Search and export logs and traces (they contain user ids and IP addresses)                                                                        |
| `alerts:write`                                       | Alert rules, alert channels and log drains                                                                                                        |
| `realtime:broadcast`                                 | Server-side broadcasts                                                                                                                            |
| `access:manage`                                      | Access tokens                                                                                                                                     |

No permission reveals the service key: a token that could read it could do anything. Get it on the server with `node dist/keys.js` (in a checkout, `npm run keys`).

## Roles

Roles are ready-made sets of permissions.

| Role             | Permissions                                                                                                                                                                                            |
| ---------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `owner`, `admin` | everything                                                                                                                                                                                             |
| `developer`      | `project:read`, SQL, data, `users:read`, storage, functions (with secrets), webhooks, `security:read`, `backups:read`, `audit:read`, `metrics:read`, `logs:read`, `alerts:write`, `realtime:broadcast` |
| `security`       | `project:read`, security, `audit:read`, `users:read`, `backups:read`, `metrics:read`, `logs:read`, `alerts:write`                                                                                      |
| `read_only`      | every `:read` permission                                                                                                                                                                               |
| `billing`        | `project:read`, `metrics:read`                                                                                                                                                                         |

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
