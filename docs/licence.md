# Licence and activation

Self-hosted Stopalava is licensed per production installation. Development and evaluation need no
licence: install it, build and test as long as you like. When you go live, activate a licence on
the production installation.

Licensing is designed so it can never get in your way:

- **Checked on your server.** A licence is a signed file. Your installation verifies the signature
  itself, so activation works offline, behind firewalls and on air-gapped networks.
- **Nothing is sent anywhere.** Checking a licence sends no data about your installation, your
  users or your application, and gives no one access to your servers.
- **Your backend never stops.** An expired, missing or removed licence never stops Stopalava from
  serving requests. When a licence expires you have a grace period (normally 30 days). After it,
  updates, security patches and support need a renewed licence; your backend keeps running and
  your data stays where it is.

## Your installation id

Each installation has a random id, created once and stored in its database. It survives restores,
upgrades and moving the database to new hardware. A licence is issued for the installation ids you
give us.

Find it in Studio under **Settings → Licence**, or on the server:

```bash
docker compose exec stopalava node dist/index.js licence installation-id
```

Send the id with your order. You receive a licence file in return.

## Activate a licence

In Studio, open **Settings → Licence**, choose **Activate licence** and paste the whole licence
block, including the `-----BEGIN STOPALAVA LICENCE-----` and `-----END STOPALAVA LICENCE-----` lines.
Activating needs the `licence:manage` permission, which owners and admins have.

On the server, from the licence file:

```bash
docker compose exec -T stopalava node dist/index.js licence activate - < licence.txt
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
docker compose exec stopalava node dist/index.js licence status
```

`GET /admin/v1/licence` returns the same, with the licence's entitlements (production
installations, projects, Studio members and features) and whether updates are authorised. Anyone
with `project:read` can see it. Studio and the server log note when a licence starts expiring,
enters its grace period and expires.

## Move to new infrastructure

Moving the database (a restore, an upgrade, new hardware) keeps the installation id, so the licence
moves with it. To move a licence to a different installation, remove it from the old one and ask
for a licence for the new installation id:

```bash
docker compose exec stopalava node dist/index.js licence deactivate
```

A copy of the database running under a different installation id reports itself unlicensed.

## History

Studio's **Licence** page and `GET /admin/v1/licence/events` list every activation, renewal and
removal, and when the licence started expiring, entered its grace period and expired. Activations
and removals are also in the audit log.
