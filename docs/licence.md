# Licence and activation

Self-hosted BautaBase is licensed per production installation. Development and evaluation need no
licence: install it, build and test as long as you like. When you go live, activate a licence on
the production installation.

Licensing is designed so it can never get in your way:

- **Checked on your server.** A licence is a signed file. Your installation verifies the signature
  itself, so activation works offline, behind firewalls and on air-gapped networks.
- **Nothing is sent anywhere.** Checking a licence sends no data about your installation, your
  users or your application, and gives no one access to your servers.
- **Your backend never stops.** An expired, missing or removed licence never stops BautaBase from
  serving requests. When a licence expires you have a grace period (normally 30 days). After it,
  updates, security patches and support need a renewed licence; your backend keeps running and
  your data stays where it is.
- **Sentinel needs an active licence.** Sentinel, BautaBase's threat detection and response, runs
  on a self-hosted installation only while a licence is active, expiring or in its grace period.
  BautaBase's built-in protections never depend on a licence (see below).

## Sentinel and the licence

| Without an active licence, off                                   | Always on, licence or not                                  |
| ---------------------------------------------------------------- | ---------------------------------------------------------- |
| Signature rules against known attacks (the WAF)                  | Rate limits per address and on sign-in                     |
| Detection of scanning and token guessing                         | Account lockout after repeated failed sign-ins             |
| Automatic and manual IP blocks                                   | Limits per API key, per signed-in user and per route group |
| Upload inspection and virus scanning                             | Row level security and API key checks                      |
| The security posture audit                                       | Upload size and type limits                                |
| The Sentinel workspace and its API (`/sentinel/v1/…`), incidents | The outbound request guard (SSRF)                          |
|                                                                  | The audit log (`/sentinel/v1/audit-log…`)                  |

The check is on the server: without a licence the Sentinel API answers `403 sentinel_unlicensed`
(to administrators only; others get the usual 401 or 403), and Studio shows why in place of the
Sentinel pages. **Advanced Sentinel** (the `advanced_sentinel` feature: Professional plans and
up) adds the signed remote rule feed and custom rules; without it they answer
`403 sentinel_advanced_unlicensed`.

- **Expiry.** Sentinel keeps running through the licence's grace period and stops when it ends.
- **Upgrading from an earlier version.** An installation that ran a version before this rule keeps
  Sentinel for 30 days after the upgrade, so that it is never switched off without warning.
  Activate a licence within that time. A new installation has no such period.
- **Notifications.** While Sentinel is off, or will stop within 30 days, the issues inbox (the
  bell in Studio) says so, as do the release gates (a warning) and the server log. Every change
  is recorded in the licence history (`Sentinel turned on`, `Sentinel turned off`).
- **Several servers** follow a change within a minute; the one that handled the activation at once.
- **The Bautabase cloud** runs on a licence of the cloud edition, issued and signed like any other;
  there is no setting that turns Sentinel on without a licence.

## Your installation id

Each installation has a random id, created once and stored in its database. It survives restores,
upgrades and moving the database to new hardware. A licence is issued for the installation ids you
give us.

Find it in Studio under **Settings → Licence**, or on the server:

```bash
docker compose exec bauta node dist/index.js licence installation-id
```

Send the id with your order. You receive a licence file in return.

## Activate a licence

In Studio, open **Settings → Licence**, choose **Activate licence** and paste the whole licence
block, including the `-----BEGIN BAUTA LICENCE-----` and `-----END BAUTA LICENCE-----` lines.
Activating needs the `licence:manage` permission, which owners and admins have.

On the server, from the licence file:

```bash
docker compose exec -T bauta node dist/index.js licence activate - < licence.txt
```

With the API (service key or an access token with `licence:manage`):

```bash
curl -X PUT $URL/admin/v1/licence -H "apikey: $SERVICE_ROLE_KEY" \
  -H 'content-type: application/json' --data "$(jq -Rs '{licence: .}' licence.txt)"
```

Activating a new licence (a renewal or an upgrade) replaces the current one.

## Status

| Status          | Meaning                                                                                   |
| --------------- | ----------------------------------------------------------------------------------------- |
| No licence      | Nothing is activated. Fine for development and evaluation.                                |
| Not yet valid   | The licence starts on a later date.                                                       |
| Active          | Licensed, with updates and support.                                                       |
| Expiring soon   | Less than 30 days until the licence expires. Renew to keep updates and support.           |
| In grace period | The licence has expired; everything still counts as licensed until the grace period ends. |
| Expired         | The grace period has ended. The backend keeps running; updates and support need renewal.  |

```bash
docker compose exec bauta node dist/index.js licence status
```

`GET /admin/v1/licence` returns the same, with the licence's entitlements (production
installations, projects, Studio members and features) and whether updates are authorised;
`GET /admin/v1/licence/updates` checks the latest signed release. Anyone
with `project:read` can see it. Studio and the server log note when a licence starts expiring,
enters its grace period and expires.

## Updates

`bauta upgrade` installs a new release on a **production** deployment (`NODE_ENV=production` in
`bauta.env`) only when the licence authorises updates: it is active, expiring or in its grace
period, its update entitlement (`updates_until`, normally the expiry date) covers the release, and
it is for this installation. Otherwise the upgrade stops before anything changes and says why, for
example that the licence expired and its grace period ended. Development deployments need no
licence to upgrade.

- **Only the upgrade command checks.** The running backend is never blocked or slowed: serving
  never depends on the licence.
- **Verified locally.** The upgrade reads the active licence from the deployment's database and
  verifies its signature itself. A copy of the signed licence is kept in `.licence-cache.json`
  next to `.upgrade.json`; when the deployment's licence cannot be read, that copy is verified
  instead. With no valid licence, updates are not authorised: the check never falls back to
  "authorised".
- **Nothing is sent.** The licence check makes no network request. Downloading the release
  manifest is a plain request for a public file, with no installation id, licence or data.

Studio's **Settings → Licence → Updates** shows, when you choose **Check for updates**, the latest
signed release, whether it is newer than this server, whether your licence authorises it, and the
release key's fingerprint. BautaBase reads the release only when you ask (`UPDATE_CHECK_URL`, or `off`).

## Documents

**Settings → Licence → Documents and support** opens the repository's own `LICENSE`,
`SECURITY.md`, `CODE_OF_CONDUCT.md`, `CONTRIBUTING.md` and the C#, Dart, Kotlin and Swift client
licences. They ship with every installation (the npm package and the Docker image include them)
and are served by this server, exactly as written, so offline and air-gapped installations can open
them: `GET /admin/v1/documents` lists them and `GET /admin/v1/documents/<id>` returns one as plain
text (`project:read`). A link to `#/licence?doc=licence` (or `security`, `contributing`…) opens
one directly.

## Move to new infrastructure

Moving the database (a restore, an upgrade, new hardware) keeps the installation id, so the licence
moves with it. To move a licence to a different installation, remove it from the old one and ask
for a licence for the new installation id:

```bash
docker compose exec bauta node dist/index.js licence deactivate
```

A copy of the database running under a different installation id reports itself unlicensed.

## History

Studio's **Licence** page and `GET /admin/v1/licence/events` list every activation, renewal and
removal, and when the licence started expiring, entered its grace period and expired. Activations
and removals are also in the audit log.
