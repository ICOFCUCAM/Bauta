# API reference

All endpoints take credentials in one of two ways:

- `apikey: <anon or service_role key>`: the project key.
- `Authorization: Bearer <access_token>`: a signed-in user. This takes precedence over `apikey`.

A machine-readable OpenAPI 3.1 description is served at `GET /openapi.json`. The official client library is [`@bauta/client`](../packages/client/README.md).

Errors always have this shape:

```json
{ "error": "machine_readable_code", "message": "Human readable message", "request_id": "…" }
```

### Request validation

Request bodies of the admin groups (Deployments, Organisation, Workflows, Webhooks, Project webhooks, Members, Access, Edge Functions, Backups, Settings) are checked against `/openapi.json` before the handler runs. Only the shape is checked: the types of fields, required fields and nested objects and lists. A body of the wrong shape gets `400` with the error `validation_failed` and a message naming the field, for example `Invalid request body: enabled must be boolean`. Extra fields are allowed, nothing is converted, and no defaults are filled in. Allowed values (enums, patterns, ranges) are still checked by each handler, which keeps its own error codes such as `invalid_expiry`. The check runs before sign-in is checked, so a request with no key and a body of the wrong shape gets `400` rather than `401`; it reveals nothing the public spec doesn't. Auth, REST, Storage and Realtime bodies are not validated this way.

Every response carries an `X-Request-Id` header. Send your own `X-Request-Id` (8–128 characters from `A-Za-z0-9._-`) to correlate logs across services.

Every response also carries `RateLimit-Limit`, `RateLimit-Remaining` and `RateLimit-Reset` (seconds until the window resets), so clients can pace themselves. 429 responses include `Retry-After`.

## Auth (`/auth/v1`)

### Sign-up and sign-in

| Method & path                                           | Auth | Description                                                                                                                                                                                                     |
| ------------------------------------------------------- | ---- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `POST /signup`                                          | key  | `{email, password, data?, redirect_to?}` → session. With `AUTH_EMAIL_CONFIRM=true` → `{user, session: null}` and a confirmation email. `{}` (no email) signs in anonymously when `AUTH_ANONYMOUS_ENABLED=true`. |
| `POST /token?grant_type=password`                       | key  | `{email, password}` → session. `email_not_confirmed` until the email is confirmed.                                                                                                                              |
| `POST /token?grant_type=refresh_token`                  | key  | `{refresh_token}` → new session (rotates the token)                                                                                                                                                             |
| `POST /token?grant_type=pkce`                           | key  | `{auth_code, code_verifier}` → session (finishing OAuth)                                                                                                                                                        |
| `POST /token?grant_type=id_token`                       | key  | `{provider, id_token, nonce?}` → session. For native sign-in with a provider's SDK; each ID token works once.                                                                                                   |
| `POST /token?grant_type=passkey`                        | key  | `{challenge_id, credential}` → an `aal2` session. Get the challenge from `POST /passkeys/authentication/options`.                                                                                               |
| `GET /settings`                                         | key  | Which sign-in methods are enabled (`external.email`, `external.phone`, OAuth providers, `passkeys`)                                                                                                             |
| `POST /otp`                                             | key  | `{email, create_user?, data?, redirect_to?}`: emails a magic link and a 6-digit code. `{phone}`: texts a code (needs `SMS_PROVIDER`).                                                                           |
| `POST /verify`                                          | key  | `{type, email, token}` (6-digit code), `{type: sms \| phone_change, phone, token}` or `{type, token_hash}` (link token) → session                                                                               |
| `GET /verify?token=&type=&redirect_to=`                 | none | Target of email links: verifies, then redirects to the app with `#access_token=…&refresh_token=…&type=…` (or `#error=…`)                                                                                        |
| `POST /recover`                                         | key  | `{email, redirect_to?}`: emails a recovery link and code. Always 200.                                                                                                                                           |
| `POST /resend`                                          | key  | `{type: signup \| email_change, email}` or `{type: sms \| phone_change, phone}`                                                                                                                                 |
| `GET /authorize?provider=&redirect_to=&code_challenge=` | none | Start OAuth (`apple`, `azure`, `discord`, `github`, `gitlab`, `google`, `linkedin`, `slack`, or a custom OpenID Connect provider); redirects to the provider. See [login-providers.md](login-providers.md).     |
| `GET /callback` (`POST` for Apple)                      | none | OAuth return: redirects to the app with `?code=` (PKCE) or `#access_token=` (implicit)                                                                                                                          |

`type` values for `/verify`: `signup`, `magiclink`, `recovery`, `invite`, `email_change`, or `email` (whichever sign-in code was sent last). Codes are single-use, expire after `AUTH_OTP_TTL`, and are burned after 5 wrong guesses. Endpoints that send email never reveal whether an account exists.

Redirect targets must be on `SITE_URL` or listed in `AUTH_REDIRECT_URLS`; anything else falls back to `SITE_URL`.

`/signup` and `/token?grant_type=password` also accept `phone` instead of `email`. See [phone-and-passkeys.md](phone-and-passkeys.md) for phone sign-in and its SMS-pumping protection.

### Passkeys

| Method & path                                                                      | Auth    | Description                                                                                                           |
| ---------------------------------------------------------------------------------- | ------- | --------------------------------------------------------------------------------------------------------------------- |
| `POST /passkeys/registration/options`                                              | user    | → `{challenge_id, options}` for `navigator.credentials.create()`. Needs `aal2` once the account has a passkey or MFA. |
| `POST /passkeys/registration/verify`                                               | user    | `{challenge_id, credential, friendly_name?}` → the passkey                                                            |
| `POST /passkeys/authentication/options`                                            | key     | → `{challenge_id, options}` for `navigator.credentials.get()`                                                         |
| `GET /passkeys` · `PATCH /passkeys/{id} {friendly_name}` · `DELETE /passkeys/{id}` | user    | List, rename, remove (remove needs `aal2` on protected accounts)                                                      |
| `DELETE /admin/users/{id}/passkeys/{passkey_id}`                                   | service | Remove a lost passkey (audited)                                                                                       |

### The signed-in user

| Method & path                               | Auth | Description                                                                                                                                                                                                                                                                                               |
| ------------------------------------------- | ---- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `GET /user`                                 | user | Current user, with `identities` and `factors`                                                                                                                                                                                                                                                             |
| `PUT /user`                                 | user | `{email?, phone?, password?, data?}`. A new email is confirmed at the new address when confirmation is on; a new phone always by SMS code (`type: phone_change`). A password change revokes all _other_ sessions. Anonymous users become permanent by setting an email.                                   |
| `POST /logout?scope=local\|global\|others`  | user | Revoke this session, every session, or every other session                                                                                                                                                                                                                                                |
| `GET /sessions`                             | user | Active sessions (`id`, `created_at`, `refreshed_at`, `user_agent`, `ip`, `aal`, `current`)                                                                                                                                                                                                                |
| `DELETE /sessions/{id}`                     | user | Revoke one session                                                                                                                                                                                                                                                                                        |
| `GET /devices`                              | user | Devices the user signed in from (`id`, `identified`, `first_seen_at`, `last_seen_at`, `ip`, `user_agent`, `sessions`, `current`)                                                                                                                                                                          |
| `DELETE /devices/{id}`                      | user | Sign a device out: ends its sessions at once and forgets it                                                                                                                                                                                                                                               |
| `GET /user/identities/authorize?provider=…` | user | Link another OAuth provider to this account (supabase-js `linkIdentity`): with `skip_http_redirect=true` the answer is `{url}`, else a redirect. Only with `AUTH_MANUAL_LINKING=true`; needs `aal2` once the user has MFA. An identity already on another account is refused (`identity_already_exists`). |
| `DELETE /user/identities/{id}`              | user | Unlink an OAuth identity (one sign-in method must remain)                                                                                                                                                                                                                                                 |
| `GET /user/export`                          | user | Download what BautaBase holds about you, as JSON; only with `AUTH_SELF_EXPORT=true`, once every `AUTH_SELF_EXPORT_INTERVAL_HOURS`                                                                                                                                                                         |     |

**Devices and sign-in risk.** An app can send its own long-lived random identifier in the `X-Device-Id` header (8–200 printable characters, e.g. a UUID kept in local storage; with supabase-js, `createClient(url, key, { global: { headers: { 'X-Device-Id': id } } })`). BautaBase stores only an HMAC of it. Without the header the device is told apart by its user agent. Access tokens carry `device_id` (the device's record id) and, on the sign-in that first recorded the device, `new_device: true`. A sign-in that must pass MFA first (`AUTH_SIGNIN_RISK_ACTION=mfa`) carries `step_up_required: true`: until the session is verified to `aal2` with `POST /factors/{id}/challenge` and `/verify`, its tokens are refused elsewhere with `403 mfa_step_up_required`, and only `/factors`, `GET /user` and `/logout` accept them. Admins: `GET /admin/users/{id}/devices` and `DELETE /admin/users/{id}/devices/{device_id}` (service key, audited). See [devices and sign-in risk](security.md#devices-and-sign-in-risk).

**User and session risk.** Off by default (`AUTH_RISK_MODE`); then nothing here changes. In enforce mode a risky session's tokens carry `step_up_required: true` until it reaches `aal2`; sensitive actions (`PUT /user` changing email, phone or password, `POST /factors`, passkey registration, OAuth consent, unlinking an identity, `GET /user/export`) can answer `403 insufficient_aal`, `403 risk_blocked` or `400 reauthentication_needed` (then send the code from `POST /reauthenticate` as `nonce`); sign-ins and refreshes can answer `403 user_locked`, `403 password_reset_required`, `403 risk_blocked`, `403 risk_email_otp_required` or `401 session_risk_revoked`. Admins: `GET /admin/v1/auth/risk`, `GET /admin/v1/auth/risk/users/{id}` and `POST /admin/v1/auth/risk/users/{id}/actions`. See [user and session risk](security.md#user-and-session-risk-adaptive-mfa-and-containment).

**Rate limits.** Per client IP, shared by every server: 150 token refreshes, 30 code or link verifications, 30 sign-ups and sign-ins, and 30 Web3 sign-ins per 5 minutes, and 30 anonymous sign-ins per hour (`AUTH_RATE_LIMIT_*`, 0 = off; Authentication → Settings → Rate limits). Over a limit the answer is `429` with `error: over_request_rate_limit`. Emails and text messages have their own limits (`AUTH_EMAIL_RATE_LIMIT`, `AUTH_SMS_RATE_LIMIT`).

**Audit trail.** Sign-ups, sign-ins (`login`, with the provider), session refreshes (`token_refreshed`), account and password changes, password-reset requests, second factors verified or removed, providers unlinked, risky sign-ins (`risky_sign_in`, with the signals and outcome), devices signed out (`device_revoked`), sign-outs, and admins creating, inviting, banning, unbanning and deleting users are written to `auth.audit_log_entries` — the table and payload shape Supabase Auth uses (`actor_id`, `actor_username`, `action`, `log_type`, `traits`) — in the same transaction as the change. Failed sign-ins are security events in Sentinel instead. `GET /auth/v1/admin/audit` (service key, `users:read`) filters by `user_id`, `action`, `q`, `since` and `until`, and pages with the `x-next-cursor` header. Entries are kept 90 days (`AUTH_AUDIT_LOG_RETENTION_DAYS`); `AUTH_AUDIT_LOG=false` stops writing them. The trail is append-only and hash-chained: `GET /auth/v1/admin/audit/verify` (`security:read`) checks it ([how](security.md#auth-audit-trail)).

### Multi-factor authentication (TOTP)

| Method & path                  | Auth | Description                                                                                                                                                                                   |
| ------------------------------ | ---- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `POST /factors`                | user | `{friendly_name?, issuer?}` → `{id, totp: {qr_code, secret, uri}}`. `qr_code` is an SVG `data:` URL to put in an `<img src>`; `secret` is for typing in. Requires `aal2` once MFA is enabled. |
| `GET /factors`                 | user | List factors                                                                                                                                                                                  |
| `GET /factors/aal`             | user | `{current_level, next_level, current_amr}`                                                                                                                                                    |
| `POST /factors/{id}/challenge` | user | → `{id, expires_at}` (5 minutes)                                                                                                                                                              |
| `POST /factors/{id}/verify`    | user | `{challenge_id, code}` → a new session at `aal2` (same session id)                                                                                                                            |
| `POST /factors/recovery-codes` | user | → `{codes, created_at}`: 10 one-time recovery codes, shown only now; earlier codes stop working. Needs a verified factor and `aal2`.                                                          |
| `GET /factors/recovery-codes`  | user | `{total, remaining, created_at}`                                                                                                                                                              |
| `POST /factors/recovery`       | user | `{code}` → this session at `aal2` (amr `mfa/recovery`) and `recovery_codes_remaining`. Each code works once, and only while the user has a verified factor.                                   |
| `DELETE /factors/{id}`         | user | Remove a factor (`aal2` required for verified factors)                                                                                                                                        |

Require MFA in RLS policies with `auth.aal() = 'aal2'`. A code from a time step that was already used is rejected (no replay), and a challenge dies after 5 wrong codes.

### Admin (service key)

| Method & path                                                       | Description                                                                                                                |
| ------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------- |
| `GET /admin/users?page=&per_page=&filter=`                          | List users; `filter` searches all users by part of the email or phone, or the start of the id                              |
| `GET /admin/users/{id}`                                             | One user, with identities and factors                                                                                      |
| `POST /admin/users`                                                 | `{email, password?, email_confirm?, user_metadata?, app_metadata?}`                                                        |
| `PUT /admin/users/{id}`                                             | `{user_metadata?, app_metadata?, email_confirm?, ban_duration?: seconds \| "none"}`. Banning revokes sessions.             |
| `DELETE /admin/users/{id}`                                          | Delete user                                                                                                                |
| `POST /invite`                                                      | `{email, data?, redirect_to?}`: create the user and email an invitation                                                    |
| `POST /admin/generate_link`                                         | `{type, email, new_email?, redirect_to?}` → `{action_link, email_otp}` without sending email (for your own email delivery) |
| `DELETE /admin/users/{id}/factors/{factorId}`                       | Remove an MFA factor (lost device)                                                                                         |
| `GET /admin/users/{id}/sessions`                                    | The user's active sessions: device, IP, created and last used                                                              |
| `DELETE /admin/users/{id}/sessions/{sid}`                           | End one session; its access tokens stop working at once                                                                    |
| `POST /admin/users/{id}/impersonate`                                | `{reason, minutes? (≤ 60), read_only? (default true)}` → a short-lived token to act as the user (see below)                |
| `GET /admin/impersonations` · `POST /admin/impersonations/{id}/end` | Recent impersonations; end one now                                                                                         |

All admin actions are recorded in the audit log.

**User data export and erasure** (these paths are under `/admin/v1`, not `/auth/v1`; [details](security.md#user-data-export-and-erasure)):

| Method & path                                     | Description                                                                                                                                                                                                                                      |
| ------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `GET /admin/v1/auth/users/{id}/export?files=`     | Everything BautaBase holds about the user, as JSON, or with `files=true` a tar archive that also holds their files                                                                                                                               |
| `POST /admin/v1/auth/users/{id}/erase`            | `{dry_run: true}` → the plan and its `fingerprint`; then `{fingerprint, confirm: <email>}` erases the user in one transaction                                                                                                                    |
| `GET` · `PUT /admin/v1/auth/data-subject/columns` | Columns that hold a user id: foreign keys to `auth.users`, and the mapping. `PUT {columns: [{table_schema, table_name, column_name, action, anonymise_columns?}]}` replaces the mapping; `action` is `delete`, `set_null`, `anonymise` or `keep` |
| `GET /admin/v1/auth/erasures`                     | Past erasures: erasure id, counts and who ran them                                                                                                                                                                                               |

### Tokens and claims

A session is `{access_token, token_type, expires_in, expires_at, refresh_token, user}`. Access token claims readable in SQL with `auth.jwt()`:

`sub`, `role` (`authenticated`), `email`, `session_id`, `aal` (`aal1`/`aal2`), `amr` (`[{method, timestamp}]`), `is_anonymous`, `app_metadata` (including `provider`, `providers`), and `user_metadata`. Set `AUTH_HOOK_CUSTOM_ACCESS_TOKEN=schema.fn` to add claims with a SQL function `(event jsonb) returns jsonb` that returns `{"claims": {...}}`. Protected claims (`sub`, `role`, `aal`, `session_id` and others) can't be changed by the hook.

**Impersonation** needs the `users:impersonate` permission (owners and admins). The token has no refresh token, lasts at most an hour (and no longer than `ACCESS_TOKEN_TTL`), and carries an `impersonation` claim `{id, by, reason, read_only}`. A read-only token is refused for anything but reads (`403 impersonation_read_only`); with `read_only: false`, every change made with it is written to the audit log against the administrator. Credentials are never touched while acting as a user: MFA factors, passkeys, linked identities and the password, email or phone are refused (`403 impersonation_credentials`). Ending it (from the admin API, or by signing out with the token; `scope=global` and `others` are refused) revokes the token on every server. Banned users can't be impersonated.

**Login providers:** `GET /admin/v1/auth/providers` lists them with the redirect URI to register; `POST /admin/v1/auth/providers/{name}/test` checks one without signing anyone in (see [login-providers.md](login-providers.md#testing-a-provider)).

**Signing.** Tokens are HS256 with `BAUTA_JWT_SECRET` until you create a signing key (`POST /admin/v1/auth/signing-keys`, `{algorithm: "ES256" | "RS256"}`) and activate it (`POST /admin/v1/auth/signing-keys/{kid}/activate`). Public keys: `GET /auth/v1/.well-known/jwks.json`. Revoke a key with `.../{kid}/revoke`; go back to the shared secret with `POST /admin/v1/auth/signing-keys/deactivate`.

**Third-party tokens.** With `AUTH_THIRD_PARTY_ISSUERS`, access tokens from those issuers are accepted everywhere a BautaBase token is, with role `authenticated`. `auth.uid()` returns NULL when their `sub` isn't a UUID; use `auth.jwt() ->> 'sub'` then.

**Hooks.** `AUTH_HOOK_BEFORE_USER_CREATED`, `AUTH_HOOK_BEFORE_USER_LOGIN` and `AUTH_HOOK_SEND_EMAIL` take a SQL function `(event jsonb) returns jsonb` or an HTTPS URL. HTTP hooks get a JSON POST signed like Standard Webhooks: headers `webhook-id`, `webhook-timestamp` and `webhook-signature: v1,<base64 HMAC-SHA256 of "id.timestamp.body" with AUTH_HOOK_SECRET>`. Return `{"error": {"message": "...", "http_code": 403}}` to reject (the client gets `hook_rejected` with your message and status); anything else allows. A hook that fails or times out (5 s) fails the request. Events:

- before-user-created: `{user: {email, phone, user_metadata}, method}`
- before-user-login: `{user, method, ip}`
- send-email: `{user: {id, email}, email_data: {token, token_hash, redirect_to, email_action_type, site_url, confirmation_url}}`

**CAPTCHA.** With `AUTH_CAPTCHA_PROVIDER`, `POST /signup`, `POST /token?grant_type=password`, `POST /recover` and `POST /otp` need `gotrue_meta_security: {captcha_token}` (as supabase-js sends it) unless called with the service key. Errors: `captcha_failed` (400), `captcha_unavailable` (503).

**Email templates.** `GET /admin/v1/auth/email-templates`, `PUT|DELETE /admin/v1/auth/email-templates/{kind}` (`signup`, `recovery`, `magiclink`, `invite`, `email_change`; `{subject, html, text_body?}`), and `POST .../{kind}/preview`. Variables use Go-template syntax as in Supabase: `{{ .ConfirmationURL }}`, `{{ .Token }}`, `{{ .TokenHash }}`, `{{ .SiteURL }}`, `{{ .Email }}`, `{{ .RedirectTo }}`, `{{ .ExpiresInMinutes }}`. Values are HTML-escaped; a template must contain the link or the code.

**Password policy:** at least 8 characters, at most 256, not on the common-password list, not a single repeated character, and must not contain the email's local part.

**Refresh-token reuse:** presenting a refresh token that was already exchanged revokes the whole session and returns `401 refresh_token_reused`.

| Error code                             | Status | Meaning                                                        |
| -------------------------------------- | ------ | -------------------------------------------------------------- |
| `invalid_credentials`                  | 400    | Wrong email or password. Deliberately doesn't say which.       |
| `email_not_confirmed`                  | 400    | The email hasn't been confirmed yet                            |
| `too_many_attempts`                    | 429    | Account or IP is locked out after repeated failures            |
| `over_email_send_rate_limit`           | 429    | Wait before requesting another email (`AUTH_EMAIL_RATE_LIMIT`) |
| `otp_expired`                          | 403    | Code or link is wrong, used or expired                         |
| `weak_password`                        | 422    | Fails the password policy                                      |
| `user_already_exists` / `email_exists` | 422    | Email already registered                                       |
| `insufficient_aal`                     | 403    | Requires an MFA-verified (`aal2`) session                      |
| `mfa_verification_failed`              | 422    | Wrong TOTP code                                                |
| `user_banned`                          | 403    | User is banned                                                 |
| `token_expired` / `invalid_token`      | 401    | Bad or expired access token                                    |
| `session_revoked`                      | 401    | The token's session was signed out, ended or banned            |
| `hook_rejected`                        | hook's | An auth hook refused the sign-up or sign-in                    |
| `captcha_failed`                       | 400    | Missing or unsolved CAPTCHA                                    |

## REST (`/rest/v1`)

| Method & path               | Description                                                                                                                        |
| --------------------------- | ---------------------------------------------------------------------------------------------------------------------------------- |
| `GET /{table}`              | Read rows                                                                                                                          |
| `HEAD /{table}`             | Count only, in `Content-Range: */N`                                                                                                |
| `POST /{table}`             | Insert one object or an array of up to 1000                                                                                        |
| `PATCH /{table}?filters`    | Update matching rows. **A filter is required.**                                                                                    |
| `DELETE /{table}?filters`   | Delete matching rows. **A filter is required.**                                                                                    |
| `POST\|GET /rpc/{function}` | Call a SQL function with named arguments. `GET` runs read-only (as in PostgREST): a function that writes answers `405`, use `POST` |
| `GET /`                     | Schema description (service key)                                                                                                   |
| `POST /_reload`             | Reload the schema cache (service key)                                                                                              |

**Query parameters**

| Parameter         | Example                                                                      |
| ----------------- | ---------------------------------------------------------------------------- |
| `select`          | `select=id,title,author:user_id` (with `alias:column`)                       |
| `order`           | `order=created_at.desc.nullslast,id`                                         |
| `limit`, `offset` | `limit=20&offset=40`. `limit` is capped at `API_MAX_ROWS` (1000 by default). |
| Column filter     | `status=eq.active`                                                           |
| Logic             | `or=(status.eq.active,and(priority.gte.3,done.is.false))`, `not.or=(…)`      |

**Operators:** `eq neq gt gte lt lte` · `like ilike` (`*` is a wildcard) · `is` (`null`, `true`, `false`, `unknown`) · `in.(a,b,"c d")` · `cs cd` (contains / contained by, for arrays and jsonb) · `fts wfts` (full-text search) · any operator can be prefixed with `not.`.

**Headers**

| Header                                      | Effect                                                                            |
| ------------------------------------------- | --------------------------------------------------------------------------------- |
| `Prefer: return=representation`             | Return affected rows (default: no body)                                           |
| `Prefer: count=exact`                       | Total in `Content-Range: 0-19/240`                                                |
| `Prefer: count=planned`                     | The planner's estimate of the total (no scan), from `EXPLAIN` of the same filters |
| `Prefer: count=estimated`                   | Exact when the estimate is under 10,000 rows, the estimate otherwise              |
| `Prefer: resolution=merge-duplicates`       | Upsert on the primary key, or `?on_conflict=col1,col2`                            |
| `Prefer: resolution=ignore-duplicates`      | `ON CONFLICT DO NOTHING`                                                          |
| `Accept: application/vnd.pgrst.object+json` | Return a single object. Responds 406 unless exactly one row matches.              |
| `Accept: text/csv`                          | Return rows as CSV (RFC 4180; a header row, objects as JSON)                      |
| `Range: 0-24`                               | Page like `offset=0&limit=25` (explicit `limit`/`offset` win)                     |
| `Accept-Profile: schema`                    | Read from another exposed schema (`API_SCHEMAS`)                                  |
| `Content-Profile: schema`                   | Write to (and call functions in) another exposed schema                           |

**Errors** carry PostgREST's fields as well as BautaBase's: `code` (the PostgreSQL SQLSTATE, such as `23505`, or PostgREST's code, such as `PGRST116` when `.single()` finds no row), `details`, `hint`, `message` and `error`. **Numbers**: `bigint` and `numeric` values come back as JSON numbers, as in PostgREST. Integers beyond 2^53 stay strings, so no digit is lost.

**Database errors** map to HTTP like this: RLS or a missing grant → 403, unique violation → 409, foreign key → 409, not-null / check / bad value → 400, statement timeout (15 s) → 504.

### Embedding related rows

Related tables are embedded through foreign keys:

```
GET /rest/v1/posts?select=id,title,author:authors(name),comments(id,body),tags(label)
```

- **Many-to-one** (this table references the other) → an object or `null`.
- **One-to-many** (the other table references this one) → an array.
- **Many-to-many** (through a junction table with foreign keys to both) → an array.
- Rename with `alias:relation(...)`, nest up to 4 levels, and pick the foreign key when there are several: `author:authors!author_id(name)` (a column name or constraint name). An ambiguous relationship returns `300 ambiguous_relationship`.
- Filter, order and limit embedded rows by prefixing the embed name: `comments.approved=eq.true&comments.order=created_at.desc&comments.limit=5`.
- `relation!inner(...)` keeps only parent rows that have a matching embedded row.
- **RLS applies to every embedded table**: rows the caller can't see are simply absent.
- Mutations with `Prefer: return=representation` can embed too: `POST /rest/v1/posts?select=id,author:authors(name)`.

### Aggregates

`select` accepts `count()`, and `column.sum()`, `.avg()`, `.min()`, `.max()`, `.count()`, each with an optional alias and output cast. The other selected columns become the grouping:

```
GET /rest/v1/orders?select=count()                                   → [{ "count": 1204 }]
GET /rest/v1/orders?select=status,total:amount.sum(),n:count()       → one row per status
GET /rest/v1/orders?select=amount.avg()::int&created_at=gte.2026-01-01
```

Filters apply before grouping. Aggregates can't be combined with `*` or embedded resources, only appear at the top level, and run under row level security like any read. Counts are JSON numbers. Turn aggregates off with `API_AGGREGATES=false`.

### Pagination with Range

`Range: 10-19` returns rows 10 to 19. With `Prefer: count=exact`, a page that isn't the whole result answers `206 Partial Content` with `Content-Range: 10-19/240`. A page starting past the end answers `416` with `Content-Range: */240` (only with an exact count: an estimate may be wrong). `HEAD` takes the same preference, and counts exactly when none is given.

### Data API settings

Project settings → API: **Max rows** (`API_MAX_ROWS`) caps every read; **Extra search path** (`API_EXTRA_SEARCH_PATH`) puts more schemas on `search_path` after the requested one, so a function that calls an unqualified extension function resolves it; turning the **Data API** off (`API_ENABLED=false`) answers 503 `data_api_disabled` to everyone but the service role (secret keys, Studio). All three apply at once.

### More than one schema

`API_SCHEMAS=public,inventory` exposes both. The first is the default. Others are chosen per request, as in PostgREST:

- `Accept-Profile: inventory` for `GET` and `HEAD`;
- `Content-Profile: inventory` for `POST`, `PATCH`, `DELETE` and RPC.

The response names the schema in `Content-Profile`. An unexposed schema answers `406`. Platform schemas (`auth`, `storage`, `bauta`, ...) can't be exposed. Grant `USAGE` on the schema, and privileges on its tables, to `anon` and `authenticated` as needed, and protect the tables with row level security.

### JSON paths and casts

`select=profile->>city,site:profile->links->>site,meta->>prio::int` and filters like `profile->>city=eq.London` or `order=profile->>city.desc`. JSON keys may contain letters, digits and `_`. Allowed casts: `text int integer bigint numeric float8 boolean json jsonb date timestamptz uuid`.

### Generated types

`GET /rest/v1/_types` (service key) returns TypeScript types for your schema (`Database`, `Tables<'name'>`, `TablesInsert`, `TablesUpdate`, `Enums`), or run `npm run gen:types -- src/database.types.ts`. Pass the type to the client: `createClient<Database>(url, key)`.

For the other clients add `?lang=` (or `bauta types --lang <language>`). Each gives a row type per table and view, an insert type per table (columns with a default, or that accept null, may be left out) and the enums. JSON keys are the column names exactly; property names follow the language.

| `lang`   | What you get                                                                  | Needs                            |
| -------- | ----------------------------------------------------------------------------- | -------------------------------- |
| `python` | `TypedDict` classes (`NotRequired` for insert-optional keys), `Literal` enums | Python 3.11 or later             |
| `dart`   | Classes with `fromJson` / `toJson`, enhanced enums                            | Dart 3                           |
| `swift`  | `Codable` structs with `CodingKeys`, `String` enums, an `AnyJSON` value       | Swift 5.9 or later               |
| `kotlin` | `@Serializable` data classes and enums                                        | kotlinx.serialization            |
| `csharp` | Records with `JsonPropertyName`, enums with a converter                       | .NET 8 (C# 11), System.Text.Json |

Dates and times are strings, as the API sends them; `numeric` is a floating-point number. The generated files are checked against golden files in `test/golden/types/`, and CI compiles each with its client's toolchain.

### OpenAPI for your tables

`GET /rest/v1/` with `Accept: application/openapi+json` (service key) returns an OpenAPI 3.1 document for the tables, views and functions this project exposes, as PostgREST does. Tables get `get`, `post` (one row or a list; `on_conflict` for upserts), `patch` and `delete`; views get `get`; functions get `POST /rpc/<name>`. Each column is a filter parameter (`?title=eq.Milk`). Row schemas are under `components.schemas`: enums list their values, columns that accept null have `"null"` in their type, and insert bodies leave out columns with a default or that accept null. Without the header, `GET /rest/v1/` returns the plain listing as before. Integration tests check that the rows the API returns match the document.

```sh
curl -H "apikey: $SERVICE_KEY" -H "Accept: application/openapi+json" http://localhost:54321/rest/v1/ > database.openapi.json
```

### Deprecating a table, view or function

Mark it in its comment with `@deprecated <date>`, optionally followed by `sunset=<date>` (when you plan to remove it) and `link=<https URL>` (where clients read how to move):

```sql
COMMENT ON TABLE public.old_things IS 'Use things instead.
@deprecated 2026-12-01 sunset=2027-06-30 link=https://docs.example.com/migrate-things';
```

From the next schema reload every answer from it carries `Deprecation: @<unix time>` (RFC 9745), `Sunset: <HTTP date>` (RFC 8594) and `Link: <url>; rel="deprecation"`. Browsers may read these headers. In the OpenAPI document its operations get `"deprecated": true` and a description with the dates. Removing it is a breaking change: `bauta migration validate` fails on it unless you pass `--allow-breaking` ([CLI](cli.md)).

## GraphQL (`/graphql/v1`)

`POST /graphql/v1 {query, variables, operationName}` with the same keys as REST (`apikey`, `Authorization: Bearer <user token>`). Every table and view of the default schema becomes a collection, shaped like pg_graphql (Supabase's GraphQL API), so existing queries work:

```graphql
query {
  postsCollection(
    filter: { published: { eq: true }, or: [{ title: { ilike: "%engine%" } }] }
    orderBy: [{ created_at: DescNullsLast }]
    first: 10
    after: $cursor
  ) {
    totalCount
    edges {
      cursor
      node {
        nodeId
        id
        title
        author {
          name
        }
        commentsCollection(first: 3) {
          edges {
            node {
              body
            }
          }
        }
      }
    }
    pageInfo {
      hasNextPage
      endCursor
    }
  }
}
mutation {
  insertIntopostsCollection(objects: [{ title: "Hello" }]) {
    affectedCount
    records {
      id
    }
  }
  updatepostsCollection(set: { title: "Hi" }, filter: { id: { eq: 1 } }) {
    affectedCount
  }
  deleteFrompostsCollection(filter: { id: { eq: 1 } }, atMost: 1) {
    affectedCount
  }
}
```

- **Filters:**
  - `eq`, `neq`, `gt`, `gte`, `lt`, `lte`, `in` and `is: NULL | NOT_NULL`;
  - on text also `like`, `ilike` and `startsWith`;
  - combined with `and`, `or` and `not`.
- **Ordering:** `orderBy` with `AscNullsFirst` … `DescNullsLast`. Rows are always ordered by the primary key last, so pages are stable.
- **Relationships:** foreign keys become fields. To-one relations are named after the referenced table; to-many relations are `<table>Collection`. To-one lookups are batched per request, and so are to-many relations over a one-column foreign key: all the parents in a page that ask for the same relation with the same arguments share one query (each parent still gets its own page of `first` rows), and `totalCount` is one grouped count.
- **Read replicas:** with [read replicas](database.md#read-replicas) registered, queries are answered by a healthy replica (the answer's `x-bauta-served-by` says which); mutations always run on the primary.
- **Global ids:** `nodeId` on rows with a primary key, and `node(nodeId:)` to fetch any of them.
- **Types:** `bigint` and `numeric` are strings (`BigInt`, `BigFloat`), and JSON is a string, as in pg_graphql.
- **Mutations are all or nothing:** a request runs in one transaction as the caller, and RLS applies to every table it touches. An error, or more rows affected than `atMost` (default 1), rolls back every mutation in the request.
- **Limits:**
  - `first` defaults to 30 and goes up to 1000;
  - queries nest at most 12 levels;
  - introspection is on unless `GRAPHQL_INTROSPECTION=false`;
  - `GRAPHQL_ENABLED=false` turns the API off.
- **Access tokens:** need `data:read`, or `data:write` for mutations.
- **Not supported:** subscriptions (use Realtime), and functions as fields.

## Semantic search (`/search/v1`)

`POST /search/v1/<index> {query, limit?, min_similarity?}` searches one search index (see [Semantic search](database.md#semantic-search)) with any key; rows are read with the caller's role, so row level security applies as in `/rest/v1`. The answer is `{results: [{key, score, similarity, semantic_rank, text_rank, row}], semantic, min_similarity}`; only rows at or above the close-match threshold count by meaning (rows with the words still count by words); `semantic` is `false`, with a `reason`, when the embedding model could not be reached and only full-text ranking was used. `limit` is 1 to 100 (default 10).

| Admin route (`/admin/v1/embeddings`)                                            |                                                                                                                                        |
| ------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------- |
| `GET /admin/v1/embeddings`                                                      | The service (`configured`, `model`, `dimensions`, `last_error`) and every index with `embedded`, `queued`, `retrying` and `last_error` |
| `POST /admin/v1/embeddings {name, schema?, table, column, text_search_config?}` | Create an index on a text column of a table with a one-column primary key; queues every row (`sql:write`)                              |
| `POST /admin/v1/embeddings/:id/reembed`                                         | Queue every row again                                                                                                                  |
| `POST /admin/v1/embeddings/:id/search {query, limit?}`                          | Try a search as the owner (`data:read`)                                                                                                |
| `DELETE /admin/v1/embeddings/:id`                                               | Remove the index, its trigger and its vectors; the table is untouched                                                                  |

## Storage (`/storage/v1`)

| Method & path                                    | Auth     | Description                                                                                                                                                                                                                       |
| ------------------------------------------------ | -------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `POST /bucket`                                   | service  | `{id, public?, file_size_limit?, allowed_mime_types?: ["image/*"]}`                                                                                                                                                               |
| `GET /bucket`                                    | key/user | Buckets visible to the caller                                                                                                                                                                                                     |
| `DELETE /bucket/{id}`                            | service  | Bucket must be empty                                                                                                                                                                                                              |
| `POST /object/{bucket}/{path}`                   | key/user | Upload the raw body. `Content-Type` is stored. `x-upsert: true` overwrites.                                                                                                                                                       |
| `PUT /object/{bucket}/{path}`                    | key/user | Upload or replace                                                                                                                                                                                                                 |
| `GET /object/{bucket}/{path}`                    | key/user | Download, subject to RLS                                                                                                                                                                                                          |
| `GET /object/public/{bucket}/{path}`             | none     | Download from a public bucket                                                                                                                                                                                                     |
| `POST /object/sign/{bucket}/{path}`              | key/user | `{expiresIn}` (1 s – 7 days) → `{signedURL}`. Caller must be able to read the object.                                                                                                                                             |
| `GET /object/sign/{bucket}/{path}?token=`        | none     | Download through a signed URL                                                                                                                                                                                                     |
| `DELETE /object/{bucket}/{path}`                 | key/user | Delete, subject to RLS                                                                                                                                                                                                            |
| `POST /object/list/{bucket}`                     | key/user | `{prefix?, limit?, offset?}`                                                                                                                                                                                                      |
| `PUT /bucket/{id}`                               | service  | `{public?, file_size_limit?, allowed_mime_types?}`                                                                                                                                                                                |
| `GET /object/info/{bucket}/{path}`               | key/user | Metadata, subject to RLS                                                                                                                                                                                                          |
| `POST /object/move`                              | key/user | `{bucketId, sourceKey, destinationKey, destinationBucket?}`                                                                                                                                                                       |
| `POST /object/copy`                              | key/user | `{bucketId, sourceKey, destinationKey, destinationBucket?}`                                                                                                                                                                       |
| `POST /object/upload/sign/{bucket}/{path}`       | key/user | → `{url, token}`: a signed upload URL valid 2 hours, for one upload. Permission is checked now (RLS); with `x-upsert: true` the signer must also be allowed to update the existing object, and the URL replaces only that object. |
| `PUT /object/upload/sign/{bucket}/{path}?token=` | none     | Upload through a signed upload URL; the object is owned by whoever signed it                                                                                                                                                      |

Uploads may set `cache-control` (served on public objects). Add `?download` or `?download=name.ext` to any download URL to force a download with that filename.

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

`event` is `INSERT`, `UPDATE`, `DELETE` or `*`, or pass `events: [...]` for several. Close code `4001` means the token is invalid or expired; reconnect with a fresh token.

**Order and cost.** Each server delivers changes one at a time, in the order the database committed them, so an `UPDATE` never arrives before the `INSERT` it follows. Every server on the same database receives every change and delivers it to its own clients, so a client sees the same order whichever server it is connected to. Each change costs one RLS check per group of subscribers with the same claims (role, user and the rest of the token, apart from its times), not one per subscription; the row is read once for the group and each subscription's filter is applied to that read. `GET /admin/v1/realtime` reports `rlsChecks` and `changesQueued` (the longest wait seen on this server).

**Quotas** (configurable, see [configuration.md](configuration.md#realtime)): connections per server, per IP and per signed-in user; channels and table subscriptions per connection. A refused connection gets `{"type":"error","code":"too_many_connections"}` and close code `4029`.

**Slow clients:** when more than `REALTIME_MAX_BUFFER_BYTES` (4 MB) is waiting to be sent to one client, further messages to it are dropped; at twice that it is disconnected with close code `4008`. One slow consumer can't exhaust the server's memory; it reconnects and resubscribes.

**Inspecting** (`logs:read`): `GET /admin/v1/realtime` (counts, limits, dropped messages), `/connections` (who is connected, their channels and subscriptions; `DELETE /connections/{id}` disconnects one, `security:write`), `/channels`, and `/log?topic=&kind=` (joins, denials, subscriptions, broadcasts with public payloads truncated, errors). Each server reports its own clients.

**Load testing:** `npm run bench:realtime -- --url https://your-server --key <anon key> --connections 1000 --messages 50` opens that many clients on one channel, broadcasts, and reports connect times, delivery rate and latency percentiles. Run it against servers you operate; from one address, raise `REALTIME_MAX_CONNECTIONS_PER_IP` (or allowlist the address) for the duration. The test suite runs it with 300 clients.

### Image transformations

Resize and convert images on the fly. The URLs mirror Supabase's:

| Method & path                                                | Auth     |                                                                                                                                                |
| ------------------------------------------------------------ | -------- | ---------------------------------------------------------------------------------------------------------------------------------------------- |
| `GET /storage/v1/render/image/public/{bucket}/{path}`        | none     | Public buckets                                                                                                                                 |
| `GET /storage/v1/render/image/authenticated/{bucket}/{path}` | key/user | Subject to RLS                                                                                                                                 |
| `GET /storage/v1/render/image/sign/{bucket}/{path}?token=`   | none     | From `POST /object/sign/...` with `{expiresIn, transform: {...}}`. The parameters are part of the signature; query-string changes are ignored. |

Parameters:

| Parameter         | Values                                                                    |
| ----------------- | ------------------------------------------------------------------------- |
| `width`, `height` | 1–2500                                                                    |
| `resize`          | `cover` (crop to fill, default), `contain` (fit inside), `fill` (stretch) |
| `quality`         | 20–100, default 80                                                        |
| `format`          | `origin` (default), `webp`, `avif`, `jpeg`, `png`                         |

Images are never enlarged. Results are cached on disk and served with an `ETag` (`304` when unchanged) and `X-Transform-Cache: hit|miss`.

- **Accepted sources:** JPEG, PNG, GIF (first frame), WebP and AVIF, identified by their file signature. SVG, HEIC, TIFF and anything disguised as an image return `422` without ever reaching a decoder.
- **Privacy:** EXIF and other metadata, **including GPS location**, is removed from every output. Photo orientation is applied first.
- **Cache size:** rendered variants are cached on disk up to `IMAGE_CACHE_MAX_BYTES` in total (1 GB by default). A variant's time is refreshed when it is served, and when the cache grows past the limit the least recently used variants are removed until it is at 90%; a removed variant is rendered again from the original on its next request.
- **Safety:** inputs larger than `IMAGE_MAX_INPUT_PIXELS` (decompression bombs) or `IMAGE_MAX_INPUT_BYTES` are refused. Decoding runs in separate worker processes, so a decoder crash can't take down the API; the worker is replaced automatically.
- Deleting an object also deletes its cached variants. At most 25 variants are kept per image.

### Broadcast and Presence

On the same WebSocket:

```jsonc
// client → server
{ "type": "join", "id": "j1", "topic": "room:42", "config": { "private": true, "broadcast": { "self": false, "ack": true }, "presence": { "key": "alice" } } }
{ "type": "broadcast", "id": "b1", "topic": "room:42", "event": "cursor", "payload": { "x": 10 } }
{ "type": "presence", "id": "p1", "topic": "room:42", "event": "track", "payload": { "status": "online" } }
{ "type": "presence", "id": "p2", "topic": "room:42", "event": "untrack" }
{ "type": "leave", "id": "l1", "topic": "room:42" }

// server → client
{ "type": "joined", "id": "j1", "topic": "room:42", "private": true, "can_send": true }
{ "type": "broadcast", "topic": "room:42", "event": "cursor", "payload": { "x": 10 } }
{ "type": "presence_state", "topic": "room:42", "state": { "alice": [{ "status": "online", "presence_ref": "…" }] } }
{ "type": "presence_diff", "topic": "room:42", "joins": { … }, "leaves": { … } }
{ "type": "ack", "id": "b1" }
```

- **Public channels** can be joined by anyone with the project key.
- **Private channels** (`config.private: true`) are authorized by RLS policies on `realtime.messages`, per `extension`, as in Supabase: SELECT on `'broadcast'` rows to receive broadcasts, on `'presence'` rows to see presence; INSERT on `'broadcast'` to send, on `'presence'` to track. Either SELECT lets a client join; a policy that doesn't look at `extension` covers both. Use `realtime.topic()` in policies:

```sql
CREATE POLICY "room members" ON realtime.messages FOR SELECT TO authenticated
  USING (EXISTS (SELECT 1 FROM room_members m WHERE 'room:' || m.room_id = realtime.topic() AND m.user_id = auth.uid()));
```

A public and a private channel with the same name are separate channels.

**Limits:** broadcast payloads up to 4 KB (`REALTIME_MAX_PAYLOAD_BYTES`), presence state up to 1 KB, 25 broadcasts/second per connection (`REALTIME_MAX_EVENTS_PER_SECOND`, bursts of twice that), 10 presence updates/second (`REALTIME_MAX_PRESENCE_EVENTS_PER_SECOND`), and 100 channels per connection. With `REALTIME_PRIVATE_ONLY=true`, clients can join only private channels. All of these are under Realtime → Settings and apply without a restart.

Studio's **Realtime → Policies** lists the policies on `realtime.messages` and creates them from templates: receive or send broadcasts, see or share presence, a user's own `user:<id>` topic, and members of a room — each optionally limited to topics matching a pattern such as `room:%`.

**From the server:** `SELECT realtime.send('{"msg":"hi"}', 'event', 'room:42', true)` in SQL, or `POST /realtime/v1/api/broadcast {messages: [{topic, event, payload, private}]}`. The HTTP API requires the service key for public topics and send permission for private ones.

## Webhooks (`/webhooks/v1`, service key)

| Method & path                               | Description                                                                                                                |
| ------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------- |
| `POST /hooks`                               | `{name, table, events: ["INSERT","UPDATE","DELETE"], url, headers?}` → webhook including its signing `secret` (shown once) |
| `GET /hooks` · `GET /hooks/{id}`            | List; one webhook with delivery counts                                                                                     |
| `PATCH /hooks/{id}`                         | `{url?, events?, headers?, enabled?}`                                                                                      |
| `POST /hooks/{id}/rotate-secret`            | New signing secret                                                                                                         |
| `DELETE /hooks/{id}`                        | Delete                                                                                                                     |
| `GET /hooks/{id}/deliveries?status=&limit=` | Delivery history (`pending`, `delivered`, `dead`)                                                                          |
| `POST /deliveries/{id}/retry`               | Retry now                                                                                                                  |
| `POST /hooks/{id}/replay`                   | Replay deliveries: `{statuses?, ids?, since?, until?, dry_run?, confirm?}` (see below)                                     |
| `GET /hooks/{id}/preview?event=`            | The exact body and headers a delivery would send, from the table's newest row                                              |
| `POST /preview`                             | The same for a webhook not created yet: `{table, event, url?, headers?}`                                                   |
| `POST /hooks/{id}/test`                     | Send a test event now (not queued, not retried) → `{ok, status, error, duration_ms}`                                       |

Each delivery is a `POST` with a JSON body `{type, schema, table, record, old_record, webhook, delivery_id, timestamp}` and these headers:

- `x-bauta-signature: t=<unix>,v1=<hex>`, where `v1 = HMAC-SHA256(secret, "<t>.<raw body>")`. Verify it, and reject old timestamps.
- `x-bauta-webhook`
- `x-bauta-delivery`
- `x-bauta-idempotency-key: <webhook id>:<delivery id>`, the same on every retry and replay. Deduplicate on it.
- `x-bauta-replay: <n>` on a replayed delivery, and `x-bauta-test: 1` (with `"test": true` in the body) on a test event.

Events are queued inside the transaction that changed the row, so nothing is sent for rolled-back changes. A delivery succeeds on any 2xx response.

**Retry policy, per webhook:** `max_attempts` (1–20, default 8), `backoff_seconds` (first retry, doubling; default 10), `max_backoff_seconds` (default 3600) and `timeout_ms` per attempt (1000–30000, default 10000), set on create or with `PATCH`. A delivery that runs out of attempts is marked `dead`.

**Replay safely:** `POST /hooks/{id}/replay` replays dead deliveries by default, at most 1,000 at a time; `dry_run: true` only counts them. Replaying deliveries that already succeeded repeats their effects at the receiver, so it answers `409 replay_needs_confirmation` with the count until you send `confirm: true`. Replays keep their delivery id and idempotency key. Every replay is audited.

**SSRF protection:** URLs that resolve to private, loopback, link-local (including cloud metadata), CGNAT or IPv6 ULA addresses are refused. The check runs at creation, before each delivery, and again at connection time, which defeats DNS rebinding. Redirects are not followed. In production, URLs must use `https`.

## Edge Functions

| Method & path                                                                                             | Auth                                    | Description                                                                                                                                                                         |
| --------------------------------------------------------------------------------------------------------- | --------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `ANY /functions/v1/{name}[/{path}]`                                                                       | key/user (unless `verify_jwt` is false) | Invoke. The response is streamed. 404 for unknown functions, 500 for uncaught errors, 502 if the process exits or crashes, 504 on timeout. `x-bauta-*` request headers are dropped. |
| `GET /admin/v1/functions`                                                                                 | service                                 | List functions (and whether the Deno runtime is available)                                                                                                                          |
| `GET /admin/v1/functions/{name}`                                                                          | service                                 | One function, with its source                                                                                                                                                       |
| `PUT /admin/v1/functions/{name}`                                                                          | service                                 | Deploy `{source, verify_jwt?, timeout_ms?, memory_mb?, allowed_hosts?, service_key?, warm_instances?}`. 422 if the code doesn't build.                                              |
| `DELETE /admin/v1/functions/{name}`                                                                       | service                                 | Delete                                                                                                                                                                              |
| `GET /admin/v1/functions/{name}/logs?limit=`                                                              | service                                 | Invocations with console output and outbound requests                                                                                                                               |
| `GET\|POST /admin/v1/functions/{name}/schedules`                                                          | service                                 | List, or create `{name, cron, method?, body?, enabled?}` (400 for an invalid cron, 409 for a duplicate name)                                                                        |
| `PATCH\|DELETE /admin/v1/function-schedules/{id}`                                                         | service                                 | Update or delete a schedule                                                                                                                                                         |
| `POST /admin/v1/function-schedules/{id}/run`                                                              | service                                 | Run now. Returns `{status, error?}`; the next run is unchanged.                                                                                                                     |
| `GET /admin/v1/function-secrets` · `PUT …/{NAME} {value}` · `DELETE …/{NAME}`                             | service                                 | Manage secrets. Values are write-only.                                                                                                                                              |
| `GET /admin/v1/function-variables` · `PUT …/{NAME} {value, description?, functions?}` · `DELETE …/{NAME}` | service                                 | Plain (non-secret) variables. Values are stored and returned in clear.                                                                                                              |

See [functions.md](functions.md) for the programming model and sandbox.

## Diagnostics

| Method & path                     | Description                                                                                                                                                                                                                                                                            |
| --------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `GET /admin/v1/diagnostics`       | Installation checks (`security:read`): `{version, checked_at, summary: {fail, warn, ok}, checks: [{id, area, status, title, detail?, fix?}]}`                                                                                                                                          |
| `GET /admin/v1/gates?accept=id,…` | Deployment security gates (`security:read`): `{schema_version, kind, bauta_version, checked_at, environment, url, result, summary, gates: [{id, title, status, evidence, fix, accepted?, original_status?}]}`. See [deployment security gates](security.md#deployment-security-gates). |

## Compliance evidence

Owners and admins only (the service key, an owner or admin member, or a token belonging to one; `security:read` to look, `security:write` to generate). Generating and downloading are audited. See [compliance evidence](compliance.md).

| Method & path                                     | Description                                                                                                                                                                                                                          |
| ------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `GET /admin/v1/compliance/evidence?limit=n`       | `{signing_key: {key_id, fingerprint, created_at}, packs: [{id, period_from, period_to, created_at, created_by, key_id, key_fingerprint, manifest_sha256, archive_sha256, size_bytes, files, summary, available}]}`, newest first.    |
| `POST /admin/v1/compliance/evidence`              | `{from?, to?}` (ISO 8601; default the last 90 days, at most 400): collect, scan, sign and store a pack. `201` with its record; `400 invalid_period`; `500 evidence_scan_failed` if a file would have held a secret or personal data. |
| `GET /admin/v1/compliance/evidence/{id}`          | One pack's record.                                                                                                                                                                                                                   |
| `GET /admin/v1/compliance/evidence/{id}/download` | The pack (`application/gzip`); `410` once its archive is no longer kept (the newest 50 are).                                                                                                                                         |
| `POST /admin/v1/compliance/evidence/rotate-key`   | A new signing key for future packs: `{key_id, fingerprint, created_at}`.                                                                                                                                                             |

## OPALAVA connector (`/admin/v1/opalava`)

`opalava:read` to look, `opalava:write` to apply and dismiss; connecting, confirming, disconnecting, rotating the key and choosing automatic classes are for owners. See [OPALAVA connector](security.md#opalava-connector).

| Method & path                                                   | Description                                                                                                                                 |
| --------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------- |
| `GET /admin/v1/opalava`                                         | Status: `{connected, url, installation_id, status, confirmed, bauta_key, opalava_keys, auto_apply, events, decisions, spool, restrictions}` |
| `POST /admin/v1/opalava/connect {url, enrollment_token, name?}` | Enroll with a one-use token from OPALAVA; returns the status with both fingerprints                                                         |
| `POST /admin/v1/opalava/confirm {keys: [{keyId, fingerprint}]}` | Confirm OPALAVA keys; each fingerprint (at least its first 32 hex characters) must match                                                    |
| `PUT /admin/v1/opalava/auto-apply {classes}`                    | The action classes applied without asking (none by default)                                                                                 |
| `POST /admin/v1/opalava/sync`                                   | Send events and fetch decisions now                                                                                                         |
| `GET /admin/v1/opalava/spool`                                   | Events waiting, by type, and how many were dropped                                                                                          |
| `GET /admin/v1/opalava/decisions?status=&limit=`                | Decisions, newest first (`held`, `waiting`, `inbox`, `applied`, `dismissed`, `rejected`, `expired`, `lifted`)                               |
| `GET /admin/v1/opalava/decisions/{id}`                          | A decision with its signed message and restrictions                                                                                         |
| `POST /admin/v1/opalava/decisions/{id}/apply`                   | Apply one waiting in the inbox: checked again, then BautaBase's caps and protections (`rejected` with `local_policy` when they refuse)      |
| `POST /admin/v1/opalava/decisions/{id}/dismiss {note?}`         | Dismiss it                                                                                                                                  |
| `POST /admin/v1/opalava/rotate-key`                             | Replace BautaBase's signing key                                                                                                             |
| `POST /admin/v1/opalava/disconnect`                             | Disconnect and lift every OPALAVA restriction                                                                                               |

## Migrations (`/admin/v1/migrations`)

| Method & path               | Description                                                                                                                                                                                    |
| --------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `GET /admin/v1/migrations`  | Applied migrations (core and app), with checksums (`project:read`)                                                                                                                             |
| `POST /admin/v1/migrations` | `{migrations: [{name, sql}], dry_run?}`: apply pending app migrations, or check them in a rolled-back transaction (`sql:owner`). An edited applied migration gives `409`, a failing one `422`. |

## Access (`/admin/v1/me`, `/admin/v1/tokens`)

Every admin endpoint also accepts an access token (`stp_pat_…`) with the permission the route needs. See [access.md](access.md).

| Method & path                                                                                                | Description                                                                                               |
| ------------------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------- |
| `GET /admin/v1/me`                                                                                           | The acting credential and its permissions                                                                 |
| `GET /admin/v1/tokens`                                                                                       | Tokens, the permission catalog and roles (`access:manage`)                                                |
| `POST /admin/v1/tokens`                                                                                      | Create a token: `{name, scopes \| role, expires_in_days?}`; the token is returned once                    |
| `DELETE /admin/v1/tokens/{id}`                                                                               | Revoke a token                                                                                            |
| `POST /admin/v1/session`                                                                                     | Team member sign-in `{email, password}`; then `POST /admin/v1/session/mfa {code}` when `mfa` is `pending` |
| `DELETE /admin/v1/session`                                                                                   | Sign out                                                                                                  |
| `POST /admin/v1/invites/accept`                                                                              | Accept an invitation `{token, name, password}`                                                            |
| `/admin/v1/me/mfa`, `/admin/v1/me/password`, `/admin/v1/me/sessions`                                         | Your own two-factor setup, password and sessions                                                          |
| `GET/POST /admin/v1/members`, `PATCH/DELETE /admin/v1/members/{id}`, `POST /admin/v1/members/{id}/reset-mfa` | Team members (`access:manage`)                                                                            |

## Backups (`/admin/v1/backups`, service key)

| Method & path                         | Description                                                                                |
| ------------------------------------- | ------------------------------------------------------------------------------------------ |
| `GET /admin/v1/backups`               | Settings, any running operation, and all backups                                           |
| `POST /admin/v1/backups`              | Back up now → `202 {id}`                                                                   |
| `GET /admin/v1/backups/{id}`          | State, manifest, restore-test result and restore history                                   |
| `POST /admin/v1/backups/{id}/verify`  | Run the restore test again                                                                 |
| `POST /admin/v1/backups/{id}/restore` | `{mode: "new_database", database?, storage_dir?}` or `{mode: "in_place", confirm: "<id>"}` |
| `DELETE /admin/v1/backups/{id}`       | Delete a backup                                                                            |

| `GET /admin/v1/backups/pitr` | Point-in-time recovery status: stream, slot, window, base backups, recoveries, restore points |
| `POST /admin/v1/backups/pitr/base` | Take a base backup now |
| `DELETE /admin/v1/backups/pitr/base/{id}` | Delete a base backup |
| `POST /admin/v1/backups/pitr/points` | Create a restore point `{name}` |
| `POST /admin/v1/backups/pitr/recover` | `{target_time}` (ISO 8601 with time zone) or `{point_id}`, optional `directory` |
| `POST /admin/v1/backups/pitr/drill` | Run a recovery drill |
| `GET /admin/v1/backups/pitr/recoveries/{id}` | One recovery or drill |
| `DELETE /admin/v1/backups/pitr/slot` | Drop the replication slot while PITR is off |

See [backups.md](backups.md).

## Sentinel (`/sentinel/v1`, service key)

| Method & path                                                                        | Description                                                                                                                                                |
| ------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `GET /report?hours=24`                                                               | Threat report: totals, new techniques, categories, top attackers and rules, blocks, recommendations, posture                                               |
| `GET /audit`                                                                         | Run the posture audit now                                                                                                                                  |
| `GET /events?ip=&kind=&min_severity=&limit=`                                         | Security event log                                                                                                                                         |
| `GET /audit-log?action=&target=&limit=`                                              | Append-only trail of admin actions: user create, update, ban, unban and delete; bucket create and delete; IP block and unblock; rule changes; feed updates |
| `GET /blocks` · `POST /blocks {ip, seconds?, reason?}` · `DELETE /blocks/{ip}`       | Manage IP blocks                                                                                                                                           |
| `GET /rules` · `POST /rules {rule}` · `DELETE /rules/{id}`                           | List rules; manage custom rules                                                                                                                            |
| `POST /rules/update`                                                                 | Check the signed rule feed now                                                                                                                             |
| `POST /test {path?, query?, body?, headers?, ua?, auth?}`                            | Dry-run the WAF on a sample                                                                                                                                |
| `PUT /rules/{id}/mode {mode}` · `POST /rules/{id}/rollback`                          | Rule stages: `observe` (logged as `waf_observe`, never blocks), `enforce`, `off`; roll back to the previous stage                                          |
| `POST /rules/simulate {rule \| rule_id, hours?}`                                     | Run a proposed or existing rule over recorded requests (path, query and user agent; bodies aren't logged)                                                  |
| `GET /exceptions` · `POST /exceptions` · `DELETE /exceptions/{id}`                   | False-positive exceptions: one rule under a `path_prefix` or for an `ip`, with a `note` and optional expiry                                                |
| `POST /events/{id}/false-positive {note, exception?, unblock?}`                      | Mark an event as a false positive; optionally add an exception (`path` or `ip`) and lift the block                                                         |
| `GET /incidents` · `POST /incidents` · `GET/PATCH /incidents/{id}`                   | Incidents: severity, status (open → investigating → contained → resolved), summary; events are copied in as evidence                                       |
| `POST /incidents/{id}/notes` · `/events` · `/actions` · `GET /incidents/{id}/export` | Notes, more evidence, containment (`block_ip`, recorded in the timeline), JSON export                                                                      |
| `GET /events/export?format=jsonl\|csv&since&until&ip&kind&min_severity`              | Forensic export (up to 100,000 events; audited; CSV cells that look like formulas are neutralised)                                                         |
| `GET /audit/history?days=` · `POST /audit/run`                                       | Posture score over time and what changed since the previous audit; run and record an audit now                                                             |
| `GET /feed` · `GET /coverage`                                                        | Rule-feed health (ok, stale, failing); attack-corpus coverage of the current rules                                                                         |

## Operations

| Path                | Auth    | Description                                                    |
| ------------------- | ------- | -------------------------------------------------------------- |
| `GET /health`       | none    | `{status, version}`                                            |
| `GET /health/live`  | none    | Liveness probe                                                 |
| `GET /health/ready` | none    | Readiness: database and realtime listener. 503 when not ready. |
| `GET /metrics`      | service | Prometheus metrics                                             |
| `GET /openapi.json` | none    | OpenAPI 3.1 description of every endpoint                      |
