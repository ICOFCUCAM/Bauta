# API keys, event webhooks and team access

This page covers how apps and people reach a BautaBase project:

- publishable and secret API keys;
- generated API docs and the GraphQL explorer;
- searching and exporting the audit log;
- webhooks for project events;
- password reset, recovery codes and single sign-on for team members;
- sign-in for AI apps that use the MCP server.

## API keys

BautaBase has two kinds of opaque API key. You manage them in **Studio → API → API keys** or at `/admin/v1/api-keys`.

| Kind        | Looks like                 | Acts as        | Where it belongs                                     |
| ----------- | -------------------------- | -------------- | ---------------------------------------------------- |
| Publishable | `bauta_publishable_…` (61) | `anon`         | Browsers and apps: row level security decides access |
| Secret      | `bauta_secret_…` (56)      | `service_role` | Servers only: it bypasses row level security         |

- **A key works anywhere the anon or service_role JWT works.** That includes REST, Storage, GraphQL, Realtime, Edge Functions and the admin API. Send it as the `apikey` header or as a Bearer token.
- **Each key has a name and can be revoked on its own.** A revoked key stops working at once on every server. Replacing a leaked secret key doesn't sign anyone out, which changing the JWT secret would.
- **A secret key's value is shown once, when you create it.** Only its hash is stored. Publishable keys can be shown again.
- **BautaBase refuses a secret key from a browser page on another site.** The request is refused with `401 secret_key_in_browser` when its `Origin` header isn't the server's own.
- **A secret key that has leaked is marked, raised and rotated.** See [Leaked secret keys](#leaked-secret-keys).
- **BautaBase records when each key was last used.** It updates this at most once a minute per key.
- **A new project gets a publishable key named `default`.**

### Leaked secret keys

BautaBase marks a secret key **leaked** when either of these happens:

- a browser page on another site sends it (the request is refused, as above);
- a secret scanner reports finding it, in a repository, a paste or a log.

A key is raised the first time it's marked, however often it's seen afterwards:

- the log gets an error entry, `security.secret_key_leaked`, which drains can ship;
- the audit log records `api_key.leaked`;
- the advisors show it as an error, `secret_key_exposed`;
- Studio → API → API keys shows a **Leaked** badge, with where it was seen.

To be told at once, add an alert rule of kind `leaked_secret_keys` with a threshold of 0. It opens an incident on your alert channels and resolves when the key is revoked.

**Rotate** makes a new secret key with the same name. You can revoke the old key in the same step, or keep it working until your servers use the new one and then revoke it (`POST /admin/v1/api-keys/:id/rotate` with `{"revoke_old": true}`). **Not a leak** clears the mark when the sighting was yours (`POST /admin/v1/api-keys/:id/clear-leak`).

#### Secret scanner reports

Set **Secret scanner signing secret** (`SECRET_SCANNING_SECRET`, at least 32 characters) to turn on `POST /secret-scanning/v1/report`. A scanner — gitleaks or trufflehog in CI, or a job that forwards GitHub secret scanning alerts — posts what it found, in GitHub's shape, signed with that secret:

```bash
body='[{"token":"bauta_secret_…","type":"bauta_secret_key","url":"https://github.com/acme/app/blob/main/.env","source":"github"}]'
sig="sha256=$(printf %s "$body" | openssl dgst -sha256 -hmac "$SECRET_SCANNING_SECRET" -hex | sed 's/.* //')"
curl -X POST https://your-project.example.com/secret-scanning/v1/report \
  -H 'content-type: application/json' -H "x-bauta-signature: $sig" -d "$body"
```

The answer labels each token that belongs to this project:

- a secret key is `true_positive` and is marked leaked;
- a publishable key is `false_positive`, because publishable keys are public anyway.

Tokens it doesn't know are left out of the answer.

With **Revoke secret keys a scanner reports** (`API_KEYS_REVOKE_LEAKED=true`), a reported secret key also stops working at once. An admin credential can send the same report to `POST /admin/v1/api-keys/report-leaks`.

### Legacy JWT keys

The anon and service_role JWTs keep working until you turn them off. Use the **Legacy JWT API keys** switch in Studio → Settings → API, or set `API_LEGACY_KEYS_ENABLED=false`.

Once they're off, requests that use them are refused with `401 legacy_api_keys_disabled`. Tokens of signed-in users are not affected. Deployments made with `bauta deploy init` or `bauta deploy add-project` start with them off: create a secret key on the API page for your servers. Existing deployments keep theirs until you turn them off. BautaBase's own callers (Edge Functions, workflow steps, Studio's channel inspector, `bauta upgrade`) use the server's own keys, so they keep working either way.

While they're on, an owner who signed in with two-factor authentication can reveal the service_role JWT on the API page (`POST /admin/v1/api-keys/legacy/service-role` with `{"confirm": "reveal"}`). Admins, members without a second factor and access tokens can't, and every reveal is in the audit log (`api_key.reveal_service_role`).

Connect hands out a publishable key once one exists, and the legacy anon key only until then.

Edge Functions always receive `BAUTA_PUBLISHABLE_KEY`, and they receive `BAUTA_SECRET_KEY` when they are allowed the service key. While legacy keys are off, `BAUTA_ANON_KEY` and `BAUTA_SERVICE_ROLE_KEY` carry these new keys instead, so existing functions keep working.

## API docs and GraphQL

**Studio → API → API docs** documents every table, view and function in the public schema, generated from the database:

- each table's columns, types, which are required, defaults and comments;
- examples for reading, filtering, inserting, updating, deleting and listening to changes, in JavaScript or curl;
- a warning on tables without row level security;
- **Authentication**: sign up, sign in with a password, a one-time code or magic link, a phone code, OAuth (with the providers turned on), anonymously or with a passkey; sessions and sign-out; the signed-in user and password reset; two-factor authentication;
- **User management**: listing, creating, inviting, generating sign-in links, updating, banning and deleting users with a secret key, on a server.

The full machine-readable reference is at `/openapi.json`.

**Studio → API → GraphQL** runs queries against `/graphql/v1` with your Studio credential, or as the user you are acting as. It has variables and a schema explorer built from introspection. The explorer needs `GRAPHQL_INTROSPECTION` to be on.

## Audit log search and export

`GET /sentinel/v1/audit-log` accepts these filters:

| Filter        | Matches                                                                 |
| ------------- | ----------------------------------------------------------------------- |
| `action`      | An exact action, or a group with a trailing `*` (`member.*`)            |
| `actor`       | An exact actor                                                          |
| `target`      | An exact target                                                         |
| `q`           | Text anywhere, including the detail (`%` and `_` are matched literally) |
| `from` / `to` | A time window; `from` is inclusive, `to` is exclusive                   |
| `before`      | Entries older than this entry id, for paging back through the log       |

Other endpoints:

- `GET /sentinel/v1/audit-log/facets` lists the actions and actors seen in the log.
- `GET /sentinel/v1/audit-log/export?format=csv|json` downloads up to 50,000 matching entries.
  - In CSV, a cell that starts with `= + - @` is prefixed with `'`, so spreadsheets don't run it as a formula.
  - Every export is itself recorded as `audit_log.export`.
  - Entries, in lists and exports, include `prev_hash` and `hash`, their place in the audit log's [hash chain](security.md#tamper-evident-audit-log).
- `GET /sentinel/v1/audit-log/chain` returns the chain's newest entry (`last_id`, `hash`, `entries`): an anchor to keep elsewhere.
- `GET /sentinel/v1/audit-log/verify` recomputes the chain and reports the first entry that doesn't fit (`ok`, `checked`, `last`, `head`, `broken`). With `anchor_id` and `anchor_hash`, it also checks that entry still has that hash (`anchor`).

Studio's **Audit log** page has the same filters, keeps them in the URL, pages back through older entries and exports CSV or JSON. It also shows the chain's newest hash and verifies the chain. All of these need the `audit:read` permission.

## Event webhooks

Every audited action is also a project event: a member invited, an API key revoked, a backup restored, a setting changed and so on. Event webhooks subscribe to these events.

- **Choosing events.** A webhook subscribes by exact name (`api_key.revoke`), by group (`member.*`) or to everything (`*`).
- **Where to manage them.** In Studio → API → Event webhooks, or at `/admin/v1/project-webhooks`. This needs the `webhooks:read` and `webhooks:write` permissions.
- **What a delivery looks like.** Each one is a `POST` with this JSON body:

  ```json
  {
    "type": "api_key.create",
    "timestamp": "2026-12-17T10:00:00.000Z",
    "data": { "actor": "…", "target": "…", "detail": {}, "request_id": "…" }
  }
  ```

- **How deliveries are signed.** Signatures follow [Standard Webhooks](https://www.standardwebhooks.com/). Each delivery carries `webhook-id`, `webhook-timestamp` and `webhook-signature: v1,<base64>`. The signature is an HMAC-SHA256 of `<id>.<timestamp>.<body>`, keyed with the base64 part of the `whsec_…` secret. Standard Webhooks libraries verify it unchanged.
- **The signing secret.** It is shown once, when you create the webhook. `POST /admin/v1/project-webhooks/:id/rotate-secret` replaces it.
- **Retries.** A failed delivery is retried 8 times. The wait starts at 30 seconds and doubles each time, up to 6 hours.
- **One endpoint's page.** Studio → API → Event webhooks → an endpoint's name (or **Deliveries**) opens `#/api/~webhooks/<id>`: its settings, the last 7 days, and its deliveries with each payload, filtered by status (`?status=failed`, `pending`, `delivered`), with test, edit, new secret, redeliver and delete. The address can be shared. `GET /admin/v1/project-webhooks/:id` returns the endpoint.
- **Delivery log and testing.**
  - `GET …/deliveries` shows recent deliveries.
  - `POST …/deliveries/:id/redeliver` sends one again.
  - `POST …/test` sends a `ping` event at once.
- **Private networks.** Deliveries use the same private-network guard as database webhooks. Private and internal addresses are refused unless `WEBHOOK_ALLOW_PRIVATE_NETWORKS=true`.

For changes to the rows in your tables, use database webhooks.

## Team members

### Password reset

**Forgot your password?** on the Studio sign-in screen emails a link that works once, for an hour.

- **The reply doesn't reveal membership.** The answer is the same whether or not the email belongs to a member.
- **At most one email every two minutes per member.**
- **Choosing a new password ends every session the member has.**
- **Two-factor authentication still applies** at the next sign-in.

Endpoints: `POST /admin/v1/session/reset` and `POST /admin/v1/session/reset/complete`.

### Recovery codes

A member with an authenticator app can make 10 recovery codes on their account page (`POST /admin/v1/me/recovery-codes`).

- Each code can be typed in place of a 6-digit code, and works once.
- Only the codes' hashes are stored.
- Making a new set replaces the old one.
- An owner resetting a member's two-factor authentication also removes their codes.
- A sign-in with a recovery code is recorded in the audit log.

### Single sign-on (OpenID Connect or SAML)

Members can sign in to Studio through your company's identity provider, such as Okta, Entra ID, Google Workspace or Keycloak, with OpenID Connect or [SAML 2.0](#saml).

| Variable                 | Meaning                                                                           |
| ------------------------ | --------------------------------------------------------------------------------- |
| `ADMIN_SSO_ISSUER`       | The provider's issuer URL (https; http only for localhost outside production)     |
| `ADMIN_SSO_CLIENT_ID`    | Client id registered at the provider                                              |
| `ADMIN_SSO_SECRET`       | Its client secret                                                                 |
| `ADMIN_SSO_DOMAINS`      | Email domains allowed to sign in, comma-separated                                 |
| `ADMIN_SSO_DEFAULT_ROLE` | Role for people from those domains who aren't members yet; unset: invitation only |
| `ADMIN_SSO_LABEL`        | The sign-in button's text (default `Single sign-on`)                              |

Register the callback URL `<AUTH_EXTERNAL_URL>/admin/v1/session/sso/callback` at the provider.

Owners can also set these under **Project settings → Team access**, without a restart. An incomplete set (an issuer without a client id, secret or domains) is refused. **Test identity provider…** fetches the provider's discovery document (`POST /admin/v1/settings/test-sso {issuer?}`) and shows its endpoints and the callback URL to register, before anyone depends on it.

**What BautaBase checks.** The flow uses PKCE, state and a nonce. The ID token's signature, issuer, audience and expiry are checked, and its email must be verified and belong to an allowed domain.

**How people are matched to members.**

- **Existing members** are matched by the provider's subject, or else by email. A pending invitation is accepted at the first sign-in.
- **People who aren't members yet** join with the default role, if one is set. Otherwise they are refused.
- **The role is never `owner` this way.**

#### SAML

For an identity provider that speaks SAML 2.0 (Okta, Entra ID, OneLogin, JumpCloud, ADFS, Google Workspace...), set `ADMIN_SSO_SAML_METADATA` to its metadata XML instead of `ADMIN_SSO_ISSUER` (one or the other, not both), and `ADMIN_SSO_DOMAINS` to your email domains: SAML has no "email verified" claim, so an address is trusted only within the domains listed, and `*` is refused. No client id or secret is needed.

Give the identity provider BautaBase's metadata, `<AUTH_EXTERNAL_URL>/admin/v1/session/saml/metadata`, or these two values:

| At the identity provider          | Value                                                |
| --------------------------------- | ---------------------------------------------------- |
| Entity id (audience)              | `<AUTH_EXTERNAL_URL>/admin/v1/session/saml/metadata` |
| Assertion consumer (ACS) URL      | `<AUTH_EXTERNAL_URL>/admin/v1/session/saml/acs`      |
| Name id format                    | Email address                                        |
| Attributes (if the name id isn't) | `email` (or `mail`), and `displayName`               |

In Studio, paste the metadata under **Project settings → Team access**. Broken metadata is refused when it is saved. **Test identity provider…** reads the saved metadata and shows the provider's sign-in page, its number of signing certificates and the two values above to copy.

What BautaBase checks: the sign-in starts from Studio only (a response must answer a request BautaBase made in the last 10 minutes, and each request is answered once); the assertion must be signed by a certificate in the metadata, for BautaBase's entity id, within its validity window; an assertion is never accepted twice. A refused response sends the browser back to the sign-in page with a general message; the reason is recorded in Sentinel. Members are matched as above, by the provider's name id or else by email.

**Passwords and two-factor authentication.** Members who sign in this way have no BautaBase password. Members with an authenticator app still enter its code.

**How the session reaches Studio.** The browser comes back to Studio with a one-time code that is valid for 60 seconds, and Studio exchanges it for the session. The session token never appears in a URL.

## Sign-in for AI apps (MCP)

Claude.ai, ChatGPT and other apps that follow the [MCP authorization specification](https://modelcontextprotocol.io/specification/draft/basic/authorization) can connect to `/mcp`. They don't need a pasted access token.

1. **The app is told where to sign in.** A request to `/mcp` without a token is answered with `401`. The answer carries `WWW-Authenticate: Bearer resource_metadata="…/.well-known/oauth-protected-resource/mcp"`.
2. **The app reads the metadata and registers itself.** The protected resource metadata (RFC 9728) names this server as the authorization server, described at `/.well-known/oauth-authorization-server` (RFC 8414). The app then registers at `/admin/v1/oauth/register`.
   - Registration follows RFC 7591, for public clients only.
   - Redirect URIs must use https, except http to localhost.
   - Unused registrations are removed after a day.
3. **A member approves the app in Studio.** The app sends the member to `/admin/v1/oauth/authorize`, which opens Studio's consent screen. The member signs in (with two-factor authentication) and sees the app's name and where it returns. They choose full or read-only access, or deny it.
   - The connection never gets more than the member's role allows, now or after a role change.
   - Only team members can approve: the service key and access tokens cannot.
4. **The app gets tokens.** It exchanges the code, with PKCE S256, at `/admin/v1/oauth/token`.
   - It receives a one-hour access token and a 30-day refresh token.
   - The refresh token is replaced on every use.

**Seeing and ending connections.** Members see and disconnect their apps on their account page. Owners and admins with `access:manage` see every connection at `/admin/v1/mcp-connections`. Disconnecting stops the refresh token and every access token the connection issued. Connections and disconnections are recorded in the audit log, and `/admin/v1/oauth/revoke` (RFC 7009) also works.

Whether tools that change data are offered still depends on `MCP_ALLOW_WRITES`.

## OAuth apps

Besides AI apps that register themselves, owners and admins can register your own applications under **Access → OAuth apps** (`access:manage`). Such an app signs a team member in to BautaBase and acts with the permissions they approve: a status board, an internal tool, a deployment bot.

- **Registration:** name, description, website, redirect URIs (https; http only for localhost) and the **permissions it may ask for**. Confidential apps get a client secret (`stp_cs_…`), shown once; public apps (single-page or mobile) use PKCE alone.
- **Sign-in:** the standard authorization code flow with PKCE S256 at `/admin/v1/oauth/authorize` and `/admin/v1/oauth/token`. The app asks for permission names in `scope` (for example `project:read logs:read`). Asking for anything outside its list is refused with `invalid_scope`. Confidential apps send their secret with HTTP Basic or `client_secret`.
- **Consent:** the member sees the app and what it asks for, and grants full or read-only access. The app never gets more than both the member's role and its own list allow.
- **Changes apply at once:** narrowing an app's permissions narrows its live tokens; **New secret** replaces the secret; deleting an app ends every connection. Members see their connected apps on the Account page and can disconnect them.

| Method & path                           | Description                                                                 |
| --------------------------------------- | --------------------------------------------------------------------------- |
| `GET /admin/v1/oauth-apps`              | Registered apps, the endpoints and the permissions they can ask for         |
| `POST /admin/v1/oauth-apps`             | Register → 201 with `client_id` and, for confidential apps, `client_secret` |
| `PATCH /admin/v1/oauth-apps/{id}`       | Change the name, description, website, redirect URIs or permissions         |
| `POST /admin/v1/oauth-apps/{id}/secret` | A new client secret; the old one stops working                              |
| `DELETE /admin/v1/oauth-apps/{id}`      | Delete the app and end its connections                                      |
