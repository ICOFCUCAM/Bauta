# OAuth server, SSO, Web3 and account security

This page covers the sign-in features beyond passwords, codes and social login:

- BautaBase as an OAuth provider for other apps.
- SAML single sign-on for companies.
- Wallet sign-in.
- SMS as a second factor.
- Reauthentication before a password change.
- Security emails to users.
- The verification hooks.

All of them are off until you turn them on, in Studio (Authentication → Settings) or with the settings in [configuration.md](configuration.md#auth).

## BautaBase as an OAuth 2.1 / OpenID Connect provider

Other apps can sign their users in with your project's accounts: partner integrations, your own second product, command-line tools and MCP clients for AI agents. Turn it on with `AUTH_OAUTH_SERVER_ENABLED=true`. Apps are listed under Authentication → OAuth apps.

### The flow

Apps use the authorization code flow with PKCE (`S256`), as OAuth 2.1 requires. There is no implicit flow, and apps can't use the password grant.

1. The app sends the browser to `GET /auth/v1/oauth/authorize` with:
   - `response_type=code`
   - `client_id`
   - `redirect_uri`
   - `scope`
   - `state`
   - `code_challenge`
   - optionally `nonce`

   Redirect URIs must match a registered one exactly. Errors found before the redirect URI is checked are shown as JSON and never redirected.

2. BautaBase redirects to your site's consent page: `SITE_URL` + `AUTH_OAUTH_SERVER_AUTHORIZATION_PATH` (default `/oauth/consent`), with `?authorization_id=…`.
3. The consent page signs the user in if needed and calls `GET /auth/v1/oauth/authorizations/{id}` with the user's access token.
   - The response shows the app's name, logo and the requested scopes.
   - If the user already granted these scopes to the app, it returns `{redirect_url}` straight away.
4. The user approves or denies. The page calls `POST /auth/v1/oauth/authorizations/{id}/consent` with `{"action": "approve" | "deny"}` and sends the browser to the `redirect_url` it returns.
5. The app exchanges the code at `POST /auth/v1/oauth/token`:
   - `grant_type=authorization_code`, `code`, `code_verifier`.
   - It authenticates with HTTP Basic or `client_secret` (confidential apps), or with `client_id` alone (public apps).
   - Codes are single-use and live 5 minutes.
6. `grant_type=refresh_token` refreshes. An app's refresh tokens work only at this endpoint and only for that app.

```html
<!-- /oauth/consent on your site, after signing the user in -->
<script type="module">
  const id = new URLSearchParams(location.search).get('authorization_id');
  const headers = { apikey: ANON_KEY, authorization: `Bearer ${session.access_token}` };
  const req = await fetch(`${API}/auth/v1/oauth/authorizations/${id}`, { headers }).then((r) => r.json());
  if (req.redirect_url) location.href = req.redirect_url; // granted before
  // ...show req.client.client_name and req.scope, then on Allow:
  const res = await fetch(`${API}/auth/v1/oauth/authorizations/${id}/consent`, {
    method: 'POST',
    headers: { ...headers, 'content-type': 'application/json' },
    body: JSON.stringify({ action: 'approve' }),
  }).then((r) => r.json());
  location.href = res.redirect_url;
</script>
```

### What the app receives

Access tokens are ordinary BautaBase user tokens, so row level security applies to apps as it does to the user. They also carry:

- `client_id`, which policies can check, e.g. `auth.jwt() ->> 'client_id'`;
- `scope`.

They can't manage the account: changing the password, email or factors, linking identities or approving other apps returns `403 oauth_app_token_not_allowed`. An app may only sign out of its own session (`POST /auth/v1/logout`).

| Scope     | Gives                                                 |
| --------- | ----------------------------------------------------- |
| `openid`  | An ID token, signed with the project's asymmetric key |
| `email`   | `email`, `email_verified`                             |
| `profile` | `name`, `picture` (from the user's metadata)          |
| `phone`   | `phone_number`, `phone_number_verified`               |

`openid` is offered only once an asymmetric signing key is active (Authentication → Sign-in security), because apps verify ID tokens with the public keys at `/auth/v1/.well-known/jwks.json`. `GET /auth/v1/oauth/userinfo` returns the claims the token's scopes allow.

Discovery is at `/auth/v1/.well-known/openid-configuration` (and `/auth/v1/.well-known/oauth-authorization-server`). The issuer is `API_EXTERNAL_URL/auth/v1`.

### Registering apps

- **Studio**, Authentication → OAuth apps, or `POST /auth/v1/admin/oauth/clients` with the service key.
  - Confidential apps (servers) get a secret. It is shown once, stored as a hash, and can be replaced.
  - Public apps (browser, mobile, CLI) have no secret and rely on PKCE.
- **Dynamic registration** (RFC 7591), with `AUTH_OAUTH_SERVER_DYNAMIC_REGISTRATION=true`: apps register themselves at `POST /auth/v1/oauth/clients/register`. MCP clients expect this.

Redirect URIs may be:

- `https`;
- `http` on `localhost`, `127.0.0.1` or `[::1]`;
- a reverse-domain app scheme such as `com.example.app:/callback`.

Deleting an app ends every session it holds.

Users see and revoke their grants with `GET` and `DELETE /auth/v1/user/oauth/grants?client_id=…`. Revoking ends that app's sessions for the user, and the app must ask again.

## SAML single sign-on

Company users sign in through their identity provider (Okta, Microsoft Entra ID, Google Workspace, OneLogin, JumpCloud…), chosen by their email domain. Turn it on with `AUTH_SAML_ENABLED=true`.

1. Give the identity provider BautaBase's details (also shown in Authentication → SSO):
   - **Entity ID and metadata**: `API_EXTERNAL_URL/auth/v1/sso/saml/metadata`
   - **ACS (reply) URL**: `API_EXTERNAL_URL/auth/v1/sso/saml/acs`
   - **NameID**: email address
   - **Assertions**: must be signed; they may be encrypted (below)
   - **Single Logout URL** (HTTP-Redirect binding): `API_EXTERNAL_URL/auth/v1/sso/saml/slo`
2. Add the identity provider in Studio, or with `POST /auth/v1/admin/sso/providers`:
   - Its metadata URL (fetched through the outbound guard) or the pasted metadata XML.
   - The email domains it answers for. Each domain belongs to one provider.
   - Optionally an attribute mapping, e.g. `{"keys": {"name": {"name": "displayName"}}}`.
3. Your app starts the sign-in with `POST /auth/v1/sso`:
   - `{"domain": "acme.com"}` (or the user's email) or `{"provider_id": "…"}`;
   - plus `redirect_to` and, recommended, `code_challenge`.

   Send the browser to the returned `url`. After the identity provider posts back, the user lands on `redirect_to`:
   - with `?code=…` to exchange at `/auth/v1/token?grant_type=pkce`;
   - or with tokens in the fragment.

```ts
const { url } = await fetch(`${API}/auth/v1/sso`, {
  method: 'POST',
  headers: { apikey: ANON_KEY, 'content-type': 'application/json' },
  body: JSON.stringify({ domain: email, redirect_to: `${location.origin}/after-sso`, code_challenge }),
}).then((r) => r.json());
location.href = url;
```

What is checked:

- **Signatures**: assertions must be signed by one of the provider's certificates.
- **Issuer, audience and time window**: all checked.
- **No unsolicited responses**: every response must answer a sign-in BautaBase started. IdP-initiated sign-in is not accepted.
- **Single use**: each request and each assertion is accepted once, across all servers.
- **Email domains**: an email address is trusted only if it is in the provider's domains. Otherwise the identity is kept but the account gets no email, and it never links to an existing account.
- **Firewall**: Sentinel records rejected responses.

Identities are named `sso:<provider id>`, with the NameID as their id.

### Encrypted assertions

Give BautaBase its own key pair and identity providers can encrypt assertions to it:

```bash
openssl req -x509 -newkey rsa:3072 -nodes -days 1095 -subj "/CN=bauta-saml" -keyout saml.key -out saml.crt
```

Set `AUTH_SAML_SP_PRIVATE_KEY` (or `AUTH_SAML_SP_PRIVATE_KEY_FILE`) and `AUTH_SAML_SP_CERTIFICATE`. BautaBase's metadata then carries the certificate for encryption, and BautaBase signs its logout messages with the key. An encrypted assertion is decrypted first, then its signature is checked as usual. To refuse readable assertions from a provider, tick **Require encrypted assertions** (`want_encrypted_assertions: true`).

### Single Logout

- **The user signs out in your app**: call `POST /auth/v1/sso/saml/logout` with their access token (and `redirect_to`). Their BautaBase sessions end at once. Send the browser to the returned `url` so they sign out of the identity provider too; it comes back to `redirect_to`. `url` is null when the provider has no Single Logout endpoint in its metadata.
- **The user signs out elsewhere**: the identity provider sends a LogoutRequest to `/auth/v1/sso/saml/slo`. Every BautaBase session of that user ends, and BautaBase answers with a LogoutResponse.
- Only signed messages are accepted, in the HTTP-Redirect binding. A LogoutResponse must answer a logout BautaBase started, once. A pending logout can't be used as a pending sign-in.
- Each logout from the identity provider is in the audit log (`auth.sso.logout`).

Managing providers:

- Studio needs the `security:write` permission, because an identity provider vouches for every account in its domains.
- A provider can be disabled without being deleted.
- Changing its metadata to a different entity ID is refused; add a new provider instead.

## Web3 wallets

Users sign in by signing a message with their wallet. There's no email or password. Turn it on with `AUTH_WEB3_ETHEREUM_ENABLED` and/or `AUTH_WEB3_SOLANA_ENABLED`.

The app builds a [Sign-In with Ethereum](https://eips.ethereum.org/EIPS/eip-4361) message, or its Solana equivalent, has the wallet sign it, and sends both:

```http
POST /auth/v1/token?grant_type=web3
{"chain": "ethereum", "message": "app.example.com wants you to sign in with your Ethereum account:\n0x…", "signature": "0x…"}
```

The message must:

- name your site: `URI` must be `SITE_URL` or an allowed redirect URL, and the domain must match it;
- have `Version: 1` and a nonce of 8+ letters and digits;
- have an `Issued At` within the last 10 minutes;
- have a `Chain ID`, for Ethereum.

Each signed message signs in once.

Signatures:

- **Ethereum**: `personal_sign` (EIP-191), 65 bytes as hex.
- **Solana**: ed25519 over the message bytes, as base58, base64 or hex.

The identity is `web3` with id `ethereum:0x…` (lowercase) or `solana:<base58 address>`.

## SMS as a second factor

With `AUTH_MFA_PHONE_ENABLED=true` and SMS set up (a provider or the send-SMS hook), users can enrol a phone factor:

1. `POST /auth/v1/factors` with `{"factor_type": "phone", "phone": "+…"}`.
2. Challenge it, which sends a code. Codes are spaced by `AUTH_SMS_RATE_LIMIT` and count against the SMS-pumping limits.
3. Verify it, like an authenticator app.

Verifying raises the session to `aal2`, with amr method `mfa/phone`.

## Reauthentication and secure password change

`POST /auth/v1/reauthenticate` sends the signed-in user a code by email, or by SMS for phone-only users. Pass it as `nonce` in `PUT /auth/v1/user`.

With `AUTH_SECURE_PASSWORD_CHANGE=true`, a password change needs that code when the session's last sign-in is more than 24 hours old (error `reauthentication_needed`). A wrong or used code is `reauthentication_not_valid`.

## Security emails

`AUTH_SECURITY_NOTIFICATIONS` lists the account changes users are told about by email:

| Event                    | Sent when                                                 |
| ------------------------ | --------------------------------------------------------- |
| `password_changed`       | The password changes                                      |
| `email_changed`          | The address changes. The email goes to the old address.   |
| `phone_changed`          | The phone number changes                                  |
| `identity_linked`        | A social or SSO identity is linked to an existing account |
| `identity_unlinked`      | An identity is removed                                    |
| `mfa_factor_enrolled`    | A second factor is added                                  |
| `mfa_factor_unenrolled`  | A second factor is removed                                |
| `mfa_recovery_code_used` | A recovery code was used instead of the second factor     |

Each has an editable template in Authentication → Email templates (`<event>_notification`). The templates can use:

- `{{ .Email }}`, `{{ .OldEmail }}`, `{{ .Phone }}` (masked), `{{ .Provider }}` and `{{ .FactorType }}`.

The send-email hook receives them too. Sending never delays or fails the change itself.

The new sign-in email (`new_sign_in_notification`, with `{{ .IP }}`, `{{ .Device }}` and `{{ .Reasons }}`) is sent by `AUTH_SIGNIN_RISK_ACTION`, not by this list. See [devices and sign-in risk](security.md#devices-and-sign-in-risk).

## Verification hooks

| Setting                                   | Called                      | Can                                                        |
| ----------------------------------------- | --------------------------- | ---------------------------------------------------------- |
| `AUTH_HOOK_SEND_SMS`                      | Instead of the SMS provider | Deliver codes through your own service                     |
| `AUTH_HOOK_PASSWORD_VERIFICATION_ATTEMPT` | On every password sign-in   | Refuse (`hook_rejected`), and sign the user out everywhere |
| `AUTH_HOOK_MFA_VERIFICATION_ATTEMPT`      | On every MFA code           | Refuse (`hook_rejected`)                                   |

Each hook is either a `schema.function` taking and returning `jsonb`, or an `https://` URL signed with `AUTH_HOOK_SECRET`, like the other hooks.

### Setting up hooks in Studio

Authentication → Hooks (`#/auth/~hooks`) lists every hook (before user created, before user login, custom access token, password and MFA verification attempts, send email, send SMS) with what it runs now. **Add hook** picks one; **Set up** or **Change** (or a link to `#/auth/~hooks?hook=send_sms`, `?hook=send_email` and so on) asks whether it runs a Postgres function (`schema.name`, with this database's `jsonb` functions suggested) or an HTTPS endpoint, with the shared signing secret (left empty, Studio makes one and shows it once). It is saved as the `AUTH_HOOK_*` runtime setting, so it applies at once on every server and is in the audit log as `settings.update`; **Turn off** stores an empty value. With `SETTINGS_EDITABLE=false` the page is read-only.

**SQL template** opens the hook's template in the SQL editor (`#/sql?template=<id>`). The send-email (`hook-send-email`) and send-SMS (`hook-send-sms`) templates write each message into an outbox table (`public.auth_email_outbox`, `public.auth_sms_outbox`) instead of SMTP or the SMS provider, and call `pg_notify` so your own worker can send and delete it. The tables hold one-time codes: row level security is on and `anon` and `authenticated` have no rights on them.

The verification hooks receive:

- `user_id`;
- `valid`;
- for MFA, `factor_id` and `factor_type`.

They answer `{"decision": "continue"}`, or `{"decision": "reject", "message": "…"}`. A password hook can add `"should_logout_user": true`.

For example, to lock an account after three wrong passwords:

```sql
CREATE TABLE public.password_failures (user_id uuid, at timestamptz DEFAULT now());

CREATE FUNCTION public.password_attempt(event jsonb) RETURNS jsonb LANGUAGE plpgsql AS $$
BEGIN
  IF (event->>'valid')::boolean THEN
    DELETE FROM public.password_failures WHERE user_id = (event->>'user_id')::uuid;
    RETURN '{"decision": "continue"}';
  END IF;
  IF (SELECT count(*) FROM public.password_failures
       WHERE user_id = (event->>'user_id')::uuid AND at > now() - interval '15 minutes') >= 2 THEN
    RETURN '{"decision": "reject", "message": "Too many attempts. Reset your password.", "should_logout_user": true}';
  END IF;
  INSERT INTO public.password_failures (user_id) VALUES ((event->>'user_id')::uuid);
  RETURN '{"decision": "continue"}';
END $$;
```

Then set `AUTH_HOOK_PASSWORD_VERIFICATION_ATTEMPT=public.password_attempt`.
