# Phone sign-in and passkeys

## Phone (SMS codes)

Users sign in with a 6-digit code texted to their phone, or with a phone number and password.

### Setup

Phone sign-in is off until you choose an SMS provider:

| `SMS_PROVIDER` | Settings                                                                                                       |
| -------------- | -------------------------------------------------------------------------------------------------------------- |
| `twilio`       | `SMS_TWILIO_ACCOUNT_SID`, `SMS_TWILIO_AUTH_TOKEN`, and `SMS_TWILIO_FROM` or `SMS_TWILIO_MESSAGING_SERVICE_SID` |
| `vonage`       | `SMS_VONAGE_API_KEY`, `SMS_VONAGE_API_SECRET`, `SMS_VONAGE_FROM`                                               |
| `webhook`      | `SMS_WEBHOOK_URL` and `SMS_WEBHOOK_SECRET` (32+ characters): BautaBase POSTs each message to your own sender   |
| `log`          | Development only: codes are written to the server log                                                          |

The webhook body is `{"type": "sms", "phone", "message", "otp", "kind"}`, signed like database webhooks: verify `x-bauta-signature: t=<timestamp>,v1=<HMAC-SHA256 of "<timestamp>.<body>">` with your secret.

Change the message with `SMS_TEMPLATE` (default `Your code is {code}`). Codes last `AUTH_SMS_OTP_TTL` seconds (default 5 minutes).

### Using it

```ts
await bauta.auth.signInWithOtp({ phone: '+14155550123' }); // texts a code
await bauta.auth.verifyOtp({ phone: '+14155550123', token: '123456', type: 'sms' });

// Or with a password. The number is confirmed by SMS first (AUTH_PHONE_CONFIRM, on by default).
await bauta.auth.signUp({ phone: '+14155550123', password: '…' });
await bauta.auth.signInWithPassword({ phone: '+14155550123', password: '…' });

// Change the number: a code goes to the new number, and it changes only once confirmed.
await bauta.auth.updateUser({ phone: '+447700900123' });
await bauta.auth.verifyOtp({ phone: '+447700900123', token: '123456', type: 'phone_change' });
```

Numbers must include the country code. Spaces, dashes and brackets are fine (`+1 (415) 555-0123`). Access tokens carry a `phone` claim.

### Test phone numbers

For app store review and automated tests, `AUTH_SMS_TEST_OTP` lists numbers with fixed codes: `+15550001111=123456,+15550002222=654321` (Authentication → Settings → SMS → Test phone numbers). A code requested for one of these numbers is not texted and spends no SMS limit; the fixed code signs in, as often as needed. `AUTH_SMS_TEST_OTP_VALID_UNTIL` (a date and time) ends them: afterwards they are ordinary numbers again. An SMS provider must still be set.

### Protection against SMS pumping

SMS pumping (also called toll fraud) is one of the most common attacks on phone sign-in today. Attackers trigger codes to number ranges they control, often expensive international ones, and take a share of what you pay per message. BautaBase defends against it in layers:

| Defence                  | What it does                                                                                                                                                          |
| ------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Country allow-list       | `AUTH_SMS_ALLOWED_COUNTRIES=1,44,49` refuses every other country. **Recommended**: Sentinel flags it as missing when a real provider is configured.                   |
| Number ranges            | More than 5 numbers from one block of 1,000 consecutive numbers in an hour: further numbers in that block are refused, **even when the requests come from many IPs**. |
| Many numbers from one IP | 5+ different numbers from one IP in an hour raises that IP's Sentinel reputation (not a hard block, because mobile carriers share IPs between many people)            |
| Per-IP cap               | `AUTH_SMS_MAX_PER_IP_HOUR` (default 10)                                                                                                                               |
| Per-number interval      | `AUTH_SMS_RATE_LIMIT` seconds between codes to the same number (default 60)                                                                                           |
| Global ceiling           | `AUTH_SMS_MAX_PER_HOUR` (default 200) stops all SMS for the rest of the hour: a hard cap on your bill during an attack                                                |

Every trigger is a Sentinel event in the `sms_pumping` category, and the threat report recommends what to do. The SMS log keeps only hashed numbers and is deleted after 2 days. Wrong codes count against the code (5 tries) and against the number's sign-in lockout.

## Passkeys

Passkeys let users sign in with Face ID, Touch ID, Windows Hello, their phone or a security key. There's no password to steal, reuse or phish.

### Setup

Passkeys are bound to your app's domain. By default it's taken from `SITE_URL`:

| Setting                | Default                | Meaning                                                                                 |
| ---------------------- | ---------------------- | --------------------------------------------------------------------------------------- |
| `AUTH_PASSKEY_RP_ID`   | `SITE_URL`'s host name | The domain passkeys belong to, e.g. `example.com` (then usable on its subdomains too)   |
| `AUTH_PASSKEY_RP_NAME` | the same               | Name shown in the passkey prompt                                                        |
| `AUTH_PASSKEY_ORIGINS` | `SITE_URL`'s origin    | Comma-separated origins of your app, e.g. `https://example.com,https://app.example.com` |

Browsers allow passkeys only on `https` (or `http://localhost` during development).

### Using it

```ts
// A signed-in user adds a passkey (the browser shows its prompt).
const { data: passkey } = await bauta.auth.passkeys.register({ friendlyName: 'MacBook' });

// Later, sign in with it. No email needed: the passkey identifies the account.
const { data: session } = await bauta.auth.signInWithPasskey();

await bauta.auth.passkeys.list();
await bauta.auth.passkeys.rename(id, 'Work laptop');
await bauta.auth.passkeys.remove(id);
```

**Passwordless sign-up:** call `signInAnonymously()`, then `passkeys.register()`. The account becomes permanent, with a passkey as its only sign-in method.

In React Native or other runtimes without `navigator.credentials`, pass a passkey module as `createClient(url, key, { webauthn: { create, get } })`. Each function takes the server's JSON options and returns the credential as JSON.

### Security

| Property                                    | How                                                                                                                                             |
| ------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------- |
| Phishing-resistant                          | The browser reports the real site; responses from any origin not in `AUTH_PASSKEY_ORIGINS`, or for another domain, are refused                  |
| Two factors in one                          | User verification (biometric or PIN) is required, so a passkey sign-in gives an `aal2` session, like password + MFA                             |
| No replay                                   | Each challenge is random, expires after 5 minutes and verifies one response                                                                     |
| Cloned authenticators detected              | A signature counter that goes backwards is refused and raises a severity-4 `passkey_clone_suspected` Sentinel event                             |
| No secrets on the server                    | Only public keys are stored                                                                                                                     |
| Stolen sessions can't add their own passkey | Once an account has a passkey or MFA, adding or removing passkeys needs an `aal2` session, and the owner is emailed whenever a passkey is added |
| Lost devices                                | Users remove passkeys themselves; admins can remove them in Studio or with `DELETE /auth/v1/admin/users/{id}/passkeys/{passkey_id}` (audited)   |

The passkey verification uses [SimpleWebAuthn](https://simplewebauthn.dev), a widely used and audited WebAuthn library. BautaBase's tests sign real WebAuthn responses with a software authenticator, and a browser test uses Chromium's virtual authenticator.
