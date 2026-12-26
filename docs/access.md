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

### Custom roles

Besides the built-in roles, owners and admins can build roles from the permission list (Studio → Access → **Custom roles**, or `GET/POST /admin/v1/roles`, `PATCH/DELETE /admin/v1/roles/:name`). A custom role is assigned to members, and offered when inviting, like a built-in one; its members' tokens are capped by it in the same way. It cannot hold `access:manage`, `licence:manage`, `sql:owner` (SQL as the database owner, which could change the members table itself) or `functions:privileged` (function code that gets the service key), so it never lets its members widen their own access; `sql:read` and `sql:write` (which run as the restricted SQL role) are allowed. Changing a role applies to its members at once on this server and within 30 seconds on the others; a role that members have can't be deleted. Its name is 3 to 31 lowercase letters, digits or `_`. Every change is audited (`role.create`, `role.update`, `role.delete`).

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

## Provisioning (SCIM)

An identity provider (Okta, Entra ID, OneLogin, JumpCloud…) can keep BautaBase's people in step with its directory over SCIM 2.0 (RFC 7643 and 7644). There are two bases, each with its own tokens:

| Base             | Provisions                         | Groups become                                                              |
| ---------------- | ---------------------------------- | -------------------------------------------------------------------------- |
| `/scim/v2`       | The project's users (`auth.users`) | `app_metadata.groups`: in every access token, so RLS policies can use them |
| `/admin/scim/v2` | Studio members                     | A role, through the mappings an owner sets in Studio                       |

In Studio, **Members and roles → Provisioning (SCIM) → New SCIM token**. Give the provider the base URL and the token (`bauta_scim_…`, shown once, kept only as a hash). A token works on its own base only, and revoking it stops provisioning at once.

- **Users and Groups:** list (with `filter=userName eq "…"`, `externalId eq "…"` or, for groups, `displayName eq "…"`, and `startIndex`/`count` paging), get, create, replace (PUT), change (PATCH, including the filtered `members[value eq "…"]` path) and delete. `ServiceProviderConfig`, `ResourceTypes` and `Schemas` describe what is supported. Bulk operations, sorting, ETags and password changes are not.
- **Deactivating** (`active: false`) a user bans them for good and ends their sessions everywhere; activating lifts only that ban, never one an administrator set for a while. A member is disabled and their Studio sessions end.
- **Members** the provider creates are invited until their first single sign-on (see [Team access](studio.md)), then active. Their role comes from **Member roles from groups**: one line per group, `group, role, precedence`. The lowest precedence among a member's groups wins; `*` is the role of a member in no mapped group (read only when unset). A change of role ends the member's sessions. The provider never chooses a role directly.
- **Owners** are never set, changed, disabled or removed by SCIM: a group can't map to owner, and changing an owner over SCIM is refused (403). Owners are chosen in Studio.
- Every change is in the audit log (`scim.users.*`, `scim.members.*`, `scim.token.*`, `scim.role_mappings.update`).

## Privileged access

Studio → **Privileged access** (`#/privileged`). Three controls for the operations that are hard to undo; every step is in the tamper-evident audit log (`privileged.*` actions).

### Protected operations (two-person rule)

Owners and admins choose which operations need a second person: restoring a backup, point-in-time restore and recovery, dropping the PITR slot, database failover, a PostgreSQL major upgrade, changing the database password, re-sealing secrets, activating or revoking a signing key, rotating an API key, changing a member's role or status, removing a member, resetting a member's two-factor, rotating the OPALAVA or evidence key, and purging a queue (`GET /admin/v1/privileged/policy` lists them). Protection needs at least two active owners or admins. In production (`NODE_ENV=production`) BautaBase turns protection on once, by itself, as soon as there are two: for restores and point-in-time recovery, dropping the PITR slot, failover, major upgrades, changing or removing members and resetting their two-factor, SQL on `bauta.*`, erasing a user, releasing the legal hold, full-access tokens and revoking a signing key. If the policy was already set by hand, it is left as it is; what you remove afterwards stays removed.

A protected operation is refused with **428** `approval_required` until another owner or admin approves it:

1. The member asks for that operation on that exact path, with a reason: Studio offers this when the operation is refused, or `POST /admin/v1/privileged/requests {"kind":"approval","method":"POST","path":"/admin/v1/backups/<id>/restore","reason":"..."}`.
2. Another owner or admin who could do the operation themselves approves it (`POST /admin/v1/privileged/requests/:id/approve`, or reject with a note). Nobody decides on their own request.
3. The requester repeats the action within an hour. Studio adds the approval by itself; over the API, send `X-Bauta-Approval: <request id>`. An approval works once, for that member and that path.

Removing protection is itself protected: it needs an approval of `PUT /admin/v1/privileged/policy` (or a break-glass). Requests wait 24 hours for a decision.

### Roles for a while (just-in-time elevation)

A member asks for a higher role (admin, developer, security, read-only or billing) for up to 8 hours with a reason (`{"kind":"elevation","role":"admin","minutes":60,"reason":"..."}`). Once another owner or admin approves it, the member's Studio sessions have both roles' permissions; it ends by itself, or earlier with **End now** (`POST /admin/v1/privileged/requests/:id/end`). `GET /admin/v1/me` shows `member.elevated` while it lasts. It applies to Studio sessions, not to access tokens.

### Break-glass

In an emergency an owner, or the holder of the service key, opens a break-glass window of up to 60 minutes with a reason (`POST /admin/v1/privileged/break-glass {"reason":"...","minutes":30}`). Until it ends, that person's protected operations need no approval. Every owner is emailed at once, a `security.break_glass` error is written to the logs (alert rules can page on it), and every operation used under it is audited as `privileged.break_glass_used`. With the service key, a protected operation always needs a break-glass: the service key cannot ask for approvals. In production, a break-glass opened with the service key is also what lets the key be used from a browser, Studio included (see [Studio security](studio.md#security)); it can be started from the browser, and it ends early with `POST /admin/v1/privileged/requests/:id/end`.

## Organisation

One BautaBase project can be the **organisation** that the others trust for their Studio sign-in (Studio → **Organisation**). It becomes an OpenID Connect provider for its own team members at `<its address>/org/v1`. A member then signs in to any of the organisation's projects with their organisation account and two-factor.

1. In the organisation's Studio, **Add project** with its name and address (`POST /admin/v1/org/projects {"name","url","roles"}`), optionally limited to some of the organisation's roles. A client id and secret are made for it; the secret is shown once.
2. In that project's Studio, open Settings → Team access → Single sign-on and enter the issuer, client id and secret shown. Choose its email domains (`*` lets in every member the organisation vouches for) and the role new people get there.
3. Signing in there with **Organisation account** opens the organisation's Studio, where the member (signed in, two-factor done) approves that one sign-in.

What crosses between projects is only a signed statement, valid for five minutes, that this member (email, name and their role in the organisation, in `bauta_org_role`) is signing in to the project they approved. The authorization code works once, within 60 seconds, with PKCE, and only for the project's registered address. Each project still decides who may enter and with which role, and keeps its own members, sessions and audit log (`org.sign_in` in the organisation's, `member.sign_in` in the project's). No password, session or key leaves either project. Removing a project from the organisation stops new sign-ins at once; sessions already open there last until they end or are revoked there. The provider is only offered while the organisation has at least one project.

## Create a token

Every member can create tokens for their own scripts, limited to their role, and see and revoke only their own. With `access:manage`, you see and revoke everyone's.

In **Studio → Your account → Access tokens → Generate new token** (or on the Access page), there are two steps:

1. **Configure.** Give the token a name and an expiry: 7 days is recommended; 30 to 365 days, an exact date, or, for owners only, never. Choose **Scoped** (the default) or **Full access**. A scoped token starts with no access; set each group (Project; Database; Application services; Infrastructure and delivery; Account and organization) to None, Read or Write, start from a role, or tick single permissions under _Fine-grained permissions_. Optionally list the addresses or CIDR ranges the token may be used from.
2. **Review** what the token can do, then generate it.

The token is shown **once**; only its SHA-256 hash and its last four characters are stored, so the list can show it as `stp_pat_AbCd••••••••wXyZ`.

A **full-access** token has no fixed scopes: it can do whatever its member's role allows now and after the role changes (every permission, for one made with the service key). Only a signed-in member or the service key can make one. Studio marks these tokens _Legacy: full access_ and suggests scoped tokens instead.

### Managing tokens

The ⋮ menu on each token:

- **Rename**, and **Allowed addresses**: change the name or the IP allow-list (`PATCH /admin/v1/tokens/{id}`). Requests from other addresses get `403 token_ip_not_allowed` and are counted as refused. Changes apply at once on every server.
- **Activity**: requests per day and address over the last 30 days (reads, writes and refused), and the audited changes made with or to the token (`GET /admin/v1/tokens/{id}/activity`). Usage is kept for 180 days.
- **Regenerate**: a new value with the same name, permissions and allowed addresses, lasting as long as the old one was meant to. The old value stops at once or keeps working for 1 hour to 7 days (`POST /admin/v1/tokens/{id}/regenerate` with `grace_hours`), so whatever uses it can be updated first. Only the token's own member can regenerate a member's token, because the new value is their credential; an admin revokes it instead.
- **Revoke**.

Tokens that expire within 7 days are listed at the top of the page, and the advisors raise them while they are in use.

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

| Permission                                           | Allows                                                                                                                                                                                                                      |
| ---------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `project:read`                                       | Overview, schema, generated types, the public anon key; database tools that only read (snapshot, diff, checks, objects, size, statistics)                                                                                   |
| `sql:read` / `sql:write`                             | Read-only SQL, connections and Explain / SQL that changes app tables and schemas, run as the [restricted SQL role](deployment.md#the-sql-role-for-developers)                                                               |
| `sql:owner`                                          | Any SQL as the database owner; migrations, previews, Explain Analyze, maintenance, cancelling connections, rollbacks, database objects, cron jobs, branches, wrappers, pipelines and replicas. Owners and admins only       |
| `data:read` / `data:write`                           | REST API on every table, bypassing RLS (the table editor)                                                                                                                                                                   |
| `users:read` / `users:write`                         | List and view / create, change, ban and delete users                                                                                                                                                                        |
| `storage:read` / `storage:write`                     | List and download / upload, move, delete files and manage buckets                                                                                                                                                           |
| `storage:quarantine`                                 | Quarantined uploads: list and inspect their metadata, release them into their bucket or delete them                                                                                                                         |
| `functions:read` / `functions:write`                 | View / deploy, configure, invoke and delete Edge Functions                                                                                                                                                                  |
| `functions:privileged`                               | Deploy or change functions that run with the service key (`service_key: true`): a new deploy, new code, a rollback, a preview or its promotion. Owners and admins only, since such code can do anything the service key can |
| `functions:secrets`                                  | Project secrets for Edge Functions                                                                                                                                                                                          |
| `webhooks:read` / `webhooks:write`                   | Database webhooks                                                                                                                                                                                                           |
| `security:read` / `security:write`                   | Security settings, signing keys, the JWT secret status, diagnostics, deployment gates, the Issues inbox / changing them                                                                                                     |
| `sentinel:read` / `sentinel:write`                   | Sentinel: threat report, events, posture audit, rules, incidents, baselines / IP blocks, rules, exceptions, the rule feed, incidents                                                                                        |
| `opalava:read` / `opalava:write`                     | OPALAVA: the connection and its security decisions / acting on decisions (connecting stays with owners)                                                                                                                     |
| `audit:read`                                         | The admin audit log: search, saved searches, verify                                                                                                                                                                         |
| `audit:export`                                       | Export the audit log and download its archives (every export is audited)                                                                                                                                                    |
| `backups:read` / `backups:write` / `backups:restore` | View / take, test and delete backups, restore points and drills / restore and recover                                                                                                                                       |
| `metrics:read`                                       | Prometheus metrics; observability dashboards, health, usage, alert rules (read)                                                                                                                                             |
| `logs:read`                                          | Search and export logs and traces, and storage download records (they contain user ids and IP addresses)                                                                                                                    |
| `alerts:write`                                       | Alert rules, alert channels and log drains                                                                                                                                                                                  |
| `realtime:broadcast`                                 | Server-side broadcasts                                                                                                                                                                                                      |
| `access:manage`                                      | Access tokens                                                                                                                                                                                                               |

No permission reveals the service key: a token that could read it could do anything. Get it on the server with `node dist/keys.js` (in a checkout, `npm run keys`).

## Roles

Roles are ready-made sets of permissions.

| Role             | Permissions                                                                                                                                                                                            |
| ---------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `owner`, `admin` | everything                                                                                                                                                                                             |
| `developer`      | `project:read`, SQL, data, `users:read`, storage, functions (with secrets), webhooks, `security:read`, `backups:read`, `audit:read`, `metrics:read`, `logs:read`, `alerts:write`, `realtime:broadcast` |
| `security`       | `project:read`, security, Sentinel, OPALAVA, `storage:quarantine`, `audit:read`, `audit:export`, `users:read`, `backups:read`, `metrics:read`, `logs:read`, `alerts:write`                             |
| `read_only`      | every `:read` permission except `sentinel:read` and `opalava:read`                                                                                                                                     |
| `billing`        | `project:read`, `metrics:read`                                                                                                                                                                         |

**Sentinel and OPALAVA** are for the people who run security: owners, admins and the `security` role. Developers and read-only members don't see them, in Studio or through the API, and the Issues inbox leaves out Sentinel's audit findings and incidents for them. `security:read` alone no longer opens Sentinel or OPALAVA: a custom role or token that should keep them needs `sentinel:read` / `opalava:read` (and `:write` to act). Tokens and custom roles made before this change keep `security:*` but lose Sentinel and OPALAVA until the new permissions are added.

## Good practice

- One token per person and per automation, so revoking one doesn't break the others, and the audit log says who did what.
- Prefer short expiries for laptops (7 to 30 days); rotate automation tokens before they expire.
- Limit automation tokens to the addresses they run from.
- Regenerate with a grace period instead of making a second token, so the old value ends by itself.
- The advisors flag tokens unused for 90 days, tokens with every permission (including full-access tokens), tokens that never expire, and tokens in use that expire within 7 days.

## API

| Method & path                           | Description                                                                                                                                                               |
| --------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `GET /admin/v1/me`                      | The acting credential and its permissions                                                                                                                                 |
| `GET /admin/v1/tokens`                  | Tokens (never the token itself), the permission catalog, groups, roles and limits                                                                                         |
| `POST /admin/v1/tokens`                 | `{name, scopes \| role \| full_access, expires_in_days? \| expires_at?, allowed_cidrs?}` → `201` with `token`, shown once; `expires_in_days: null` never expires (owners) |
| `PATCH /admin/v1/tokens/{id}`           | `{name?, allowed_cidrs?}`                                                                                                                                                 |
| `POST /admin/v1/tokens/{id}/regenerate` | `{grace_hours?: 0-168, expires_in_days?, expires_at?}` → `201` with the new `token` and `previous`                                                                        |
| `GET /admin/v1/tokens/{id}/activity`    | `{token, usage, audit}`                                                                                                                                                   |
| `DELETE /admin/v1/tokens/{id}`          | Revoke                                                                                                                                                                    |
