# Login providers

![Auth requests pass Sentinel; users, sessions and identities live in the auth schema of PostgreSQL](images/architecture/auth.svg)

Users can sign in with these providers. Each one is turned on by setting its client id and secret.

| Provider                    | API name                        | Settings                                                                                                                                                        |
| --------------------------- | ------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Apple                       | `apple`                         | `AUTH_APPLE_CLIENT_ID` (your Services ID) and either `AUTH_APPLE_TEAM_ID` + `AUTH_APPLE_KEY_ID` + `AUTH_APPLE_PRIVATE_KEY`, or a ready-made `AUTH_APPLE_SECRET` |
| Microsoft                   | `azure` (or `microsoft`)        | `AUTH_AZURE_CLIENT_ID`, `AUTH_AZURE_SECRET`, `AUTH_AZURE_TENANT` (`common` by default; or `organizations`, `consumers`, a tenant id)                            |
| Google                      | `google`                        | `AUTH_GOOGLE_CLIENT_ID`, `AUTH_GOOGLE_SECRET`                                                                                                                   |
| GitHub                      | `github`                        | `AUTH_GITHUB_CLIENT_ID`, `AUTH_GITHUB_SECRET`                                                                                                                   |
| GitLab                      | `gitlab`                        | `AUTH_GITLAB_CLIENT_ID`, `AUTH_GITLAB_SECRET`; for self-hosted GitLab also `AUTH_GITLAB_ISSUER=https://gitlab.example.com`                                      |
| Discord                     | `discord`                       | `AUTH_DISCORD_CLIENT_ID`, `AUTH_DISCORD_SECRET`                                                                                                                 |
| Slack                       | `slack` (or `slack_oidc`)       | `AUTH_SLACK_CLIENT_ID`, `AUTH_SLACK_SECRET`                                                                                                                     |
| LinkedIn                    | `linkedin` (or `linkedin_oidc`) | `AUTH_LINKEDIN_CLIENT_ID`, `AUTH_LINKEDIN_SECRET`                                                                                                               |
| Any OpenID Connect provider | your choice                     | See [Custom providers](#custom-openid-connect-providers)                                                                                                        |

In each provider's console, set the redirect (callback) URL to `<API_EXTERNAL_URL>/auth/v1/callback`.

```ts
await stopalava.auth.signInWithOAuth({ provider: 'apple' });
```

## Sign in with Apple

Create a Services ID (the client id) and a Sign in with Apple key in your Apple developer account. Give Stopalava the key itself: it generates and renews the short-lived client secret Apple requires, so nothing expires on you after six months.

```bash
AUTH_APPLE_CLIENT_ID=com.example.web
AUTH_APPLE_TEAM_ID=ABCDE12345
AUTH_APPLE_KEY_ID=XYZ9876543
AUTH_APPLE_PRIVATE_KEY="-----BEGIN PRIVATE KEY-----\n...\n-----END PRIVATE KEY-----"
```

Apple sends the user's name only on their first sign-in; Stopalava saves it as `full_name`. Users who choose "Hide my email" get a private relay address, which counts as verified.

## Microsoft

Register an app in Microsoft Entra. Add the optional ID-token claims `email` and `xms_edov`.

Stopalava trusts a Microsoft work or school email only when `xms_edov` says the domain owner verified it. Any Entra tenant admin can put any address on accounts in their own tenant, so an unverified email claim could otherwise be used to take over someone else's account (the "nOAuth" attack). Without `xms_edov`, those users still sign in, but they aren't linked to an existing account with the same email. Personal Microsoft accounts are always verified.

With `AUTH_AZURE_TENANT=common` or `organizations`, each token must come from the user's own tenant: the issuer and the `tid` claim have to agree.

## Native sign-in with an ID token

Mobile apps usually sign users in with the provider's own SDK (Sign in with Apple on iOS, Google on Android, Google One Tap on the web) and then hand the resulting ID token to Stopalava:

```ts
await stopalava.auth.signInWithIdToken({ provider: 'apple', token: idToken, nonce: rawNonce });
```

This works for every OpenID Connect provider: Apple, Google, Microsoft, GitLab, Slack, LinkedIn and custom ones. If your app's client id differs from the web one (iOS bundle ids, Android client ids), list them in `AUTH_<PROVIDER>_EXTRA_CLIENT_IDS`.

Stopalava checks the token's signature against the provider's published keys, its issuer, its audience (one of your client ids) and its expiry. If the token contains a nonce, you must send the raw nonce (Stopalava also accepts its SHA-256 hash, as Apple and Google SDKs use). **Each ID token can be used only once**, so a token copied from a log, a proxy or another app can't be replayed.

## Custom OpenID Connect providers

Keycloak, Okta, Auth0, Zitadel, Authentik, Microsoft Entra B2C and any other OpenID Connect provider work through discovery:

```bash
AUTH_OIDC_PROVIDERS=keycloak
AUTH_OIDC_KEYCLOAK_ISSUER=https://sso.example.com/realms/main
AUTH_OIDC_KEYCLOAK_CLIENT_ID=stopalava
AUTH_OIDC_KEYCLOAK_SECRET=...
AUTH_OIDC_KEYCLOAK_NAME=Company SSO          # optional display name
AUTH_OIDC_KEYCLOAK_SCOPES=openid email profile  # optional
```

Then `signInWithOAuth({ provider: 'keycloak' })`. Several providers can be listed, comma-separated.

## Testing a provider

Studio → Authentication → Sign-in security → **Login providers** → **Test**, or `POST /admin/v1/auth/providers/{name}/test`, checks a provider without signing anyone in:

| Check         | What it means                                                                                                                                      |
| ------------- | -------------------------------------------------------------------------------------------------------------------------------------------------- |
| client id     | Set                                                                                                                                                |
| client secret | Set (or, for Apple, the secret can be generated from the signing key)                                                                              |
| callback URL  | `https` in production and not a local address; register exactly this URL at the provider                                                           |
| discovery     | OpenID Connect: the issuer's discovery document loads and names the right issuer                                                                   |
| signing keys  | The provider publishes keys to verify ID tokens                                                                                                    |
| credentials   | A token request with a made-up code: "invalid grant" means the provider accepted the client id and secret; "invalid client" means it rejected them |
| scopes        | The requested scopes are among those the provider advertises                                                                                       |

A failed check names what to fix. "Inconclusive" credentials mean the provider's error didn't say which part was wrong: try a real sign-in.

## How the identity is checked

| Step                         | Protection                                                                                                                                                                                            |
| ---------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Starting the sign-in         | A single-use `state` (10 minutes); PKCE between Stopalava and providers that support it, and between your app and Stopalava                                                                           |
| OpenID Connect providers     | The identity comes from the **signed ID token**, never from an unsigned profile. The token must carry the random nonce of this very sign-in, which stops a token from another sign-in being injected. |
| ID token checks              | Signature by a key the provider publishes (asymmetric algorithms only: no `none`, no HMAC confusion), issuer, audience, `azp` when there are several audiences, expiry                                |
| Linking to existing accounts | Only when the provider verified the email **and** the existing account confirmed it (otherwise someone could pre-register a victim's email, or claim one they don't own)                              |
| Monitoring                   | Rejected or replayed ID tokens are Sentinel events (category `oidc`), with advice in the threat report                                                                                                |
