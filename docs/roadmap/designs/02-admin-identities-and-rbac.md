# Design 02: Admin identities and role-based access

Register items: RISK-04, SEC-24, ST-ORG-03, ST-ORG-04, ST-ORG-08, X-04 (build order #2).

## Problem

Every administrative action, from Studio and from automation, uses one credential: the `service_role` key. It never expires, can't be scoped or revoked without rotating the JWT secret (which signs out every user), and the audit log can only say "service_role" did something. A leaked browser session or CI secret is a full compromise.

## Goal

> Every person and every automation gets its own credential, with only the permissions it needs, that expires, can be revoked on its own, and is named in the audit log. The service key stays as a break-glass credential.

## Permissions

Permissions are `area:action` strings. Read permissions never allow changes. No permission reveals the service key: a token that could read it could do anything.

| Permission                                                 | Allows                                                                                           |
| ---------------------------------------------------------- | ------------------------------------------------------------------------------------------------ |
| `project:read`                                             | Overview, schema, generated types, OpenAPI, the public anon key                                  |
| `sql:read` / `sql:write`                                   | Run SQL read-only / any SQL as the database owner                                                |
| `data:read` / `data:write`                                 | REST API on every table, bypassing RLS (table editor)                                            |
| `users:read` / `users:write`                               | Auth admin API (list, create, update, ban, delete users, factors, passkeys, links)               |
| `storage:read` / `storage:write`                           | Buckets and files, bypassing storage policies                                                    |
| `functions:read` / `functions:write` / `functions:secrets` | Edge Functions code, settings, logs, schedules / project secrets                                 |
| `webhooks:read` / `webhooks:write`                         | Database webhooks and deliveries                                                                 |
| `security:read` / `security:write`                         | Sentinel report, events, audit findings / blocks, rules, feed updates                            |
| `audit:read`                                               | The admin audit log                                                                              |
| `backups:read` / `backups:write` / `backups:restore`       | Backups and PITR status / take, verify, delete, restore points, drills / any restore or recovery |
| `metrics:read`                                             | Prometheus metrics                                                                               |
| `realtime:broadcast`                                       | Server-side broadcast                                                                            |
| `access:manage`                                            | Access tokens and team members                                                                   |

## Roles

Roles are named permission sets, used for team members (stage B) and offered as presets when creating tokens.

| Role          | Permissions                                                                                                                                                                    |
| ------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| **owner**     | everything; the only role that can add, change or remove owners                                                                                                                |
| **admin**     | everything                                                                                                                                                                     |
| **developer** | `project:read`, `sql:*`, `data:*`, `users:read`, `storage:*`, `functions:*`, `webhooks:*`, `security:read`, `backups:read`, `audit:read`, `metrics:read`, `realtime:broadcast` |
| **security**  | `project:read`, `security:*`, `audit:read`, `users:read`, `backups:read`, `metrics:read`                                                                                       |
| **read_only** | every `:read` permission                                                                                                                                                       |
| **billing**   | `project:read`, `metrics:read`                                                                                                                                                 |

## Enforcement: one policy, default deny

A single `preHandler` hook decides every request made with an admin credential. Each route pattern and method maps to exactly one permission. A route with no rule is **denied** to admin credentials, so a new endpoint can't become reachable by accident. A test asserts that every registered route has an explicit decision.

Admin credentials then act with service-role power inside the database for that request (so the table editor, storage browser and auth admin API work unchanged), but only on routes their permissions allow. `POST /admin/v1/sql` is checked after the body is parsed: `read_only: true` needs `sql:read`; anything else needs `sql:write`.

## Stage A: scoped access tokens (shipped in v0.13.0)

- Format: `stp_pat_` + 32 random bytes (base64url). Only the SHA-256 is stored, plus a 12-character prefix for display. It is shown once.
- Fields: name, scopes, expiry (required, at most 365 days, default 90), created by, last used (time and IP), revoked (time and by whom).
- Accepted wherever the service key is: in `Authorization: Bearer` or `apikey`.
- A token can't create a token with permissions it doesn't have (no escalation).
- Resolved through a 10-second cache; revoking clears it on the server that revoked, and other servers within 10 seconds.
- Expired or revoked tokens get `401`, and their use is recorded as a Sentinel event (a leaked credential being tried).
- The audit log names the actor: `token:<name> (stp_pat_abcd…)`.
- API: `GET /admin/v1/me`; `GET/POST /admin/v1/tokens`; `DELETE /admin/v1/tokens/{id}` (`access:manage`).
- Studio: sign in with an access token or the service key. Navigation and buttons follow the permissions, and an **Access** page creates, lists and revokes tokens.
- Posture: a finding when Studio or automation keeps using the service key while tokens exist is not reliable, so instead: tokens unused for 90 days, and tokens with every permission.

## Stage B: team members (shipped in v0.14.0)

- `stopalava.admin_members`: email, name, role, password hash (scrypt, the project's password policy), TOTP secret (encrypted), status (`invited`, `active`, `disabled`), last sign-in.
- Separate from `auth.users`: an app's own sign-up, account deletion or auth settings never touch the people who run it.
- Invite by email (or a one-time link shown once when email isn't configured), accept by setting a password.
- Studio sign-in: email and password, then a TOTP code. MFA is required for owners and admins in production (`ADMIN_REQUIRE_MFA`, default on).
- Sessions: `stp_ses_` tokens, hashed, 12 hours absolute and 1 hour idle, revocable, listed per member. Sign-in is rate limited and brute-force protected by Sentinel.
- A member's tokens are limited to the member's role: changing the role or disabling the member takes effect on their tokens at once.
- At least one active owner must always remain.
- Members create and revoke their own tokens without `access:manage`; seeing and revoking everyone's tokens needs it.
- A role change, disabling or removal clears every cached credential on the server that made it; other servers follow within the 10-second cache window.
- Not built: passkeys for members, and SSO (SAML / OIDC) for Studio. Those are register items for later.
