# Issuing licences (internal)

How Wankong LLC, the licensor, issues BautaBase licences. Internal: not published. The customer side
is in `docs/licence.md` (published at `/docs/licence`).

## Format

A licence is a JSON payload signed with Ed25519 and wrapped in a text block
(`src/licensing/format.ts`). It names:

- the licensee, plan and edition;
- the installation ids it may be activated on (no more than its production installations);
- the entitlements (production installations, projects, Studio members, features);
- the issue, start and expiry dates, the grace period (0–90 days, normally 30) and, optionally,
  until when updates are covered.

Installations verify it themselves against the public keys in `src/licensing/keys.ts`. Nothing is
sent to Wankong LLC, and nothing on the customer's side ever stops because a licence lapses.

## One-time setup: the signing key

```bash
npx tsx scripts/licence-issuer.ts keygen --out ~/secure/wankong-licensing.pem --kid wankong-2026-11
```

- The private key is written outside the repository (the tool refuses a path inside it), mode 600.
  Keep it offline or in a key-management service, with a backup. Never commit it.
- Add the printed public key to `LICENSOR_KEYS` in `src/licensing/keys.ts` and release. Until a key
  is listed there, no licence verifies.
- To rotate: generate a key with a new `--kid`, add it beside the old one, issue new licences with
  it, and remove the old key only once no active licence uses it (removing a key makes those
  licences report "unlicensed").

## Issue a licence

The customer sends the installation id (Studio → Settings → Licence, or
`node dist/index.js licence installation-id`).

```bash
npx tsx scripts/licence-issuer.ts issue --key ~/secure/wankong-licensing.pem --kid wankong-2026-11 \
  --licensee "Acme Ltd" --plan professional --installation <installation id> --months 12 --out acme.txt
```

Plan defaults follow the published catalogue:

| Plan         | Production installations | Projects  | Studio members | Features                                                                        |
| ------------ | ------------------------ | --------- | -------------- | ------------------------------------------------------------------------------- |
| developer    | 1                        | 1         | 3              | —                                                                               |
| professional | 1                        | 5         | unlimited      | advanced_sentinel                                                               |
| business     | 3                        | 20        | unlimited      | advanced_sentinel, team_rbac, advanced_audit                                    |
| enterprise   | 10                       | unlimited | unlimited      | advanced_sentinel, team_rbac, advanced_audit, enterprise_sso, high_availability |

Every plan turns Sentinel on while the licence is active (and in its grace period);
`advanced_sentinel` adds the rule feed and custom rules. For the Bautabase cloud's own
installations, issue with `--edition cloud`: full Sentinel whatever features are listed.

Override any of them: `--production-installations`, `--projects N|unlimited`, `--members N|unlimited`,
`--feature name` (repeat), `--starts`, `--expires` or `--months`, `--grace-days`, `--updates-until`,
`--edition`. List each production installation with its own `--installation`.

Check a file before sending it:

```bash
npx tsx scripts/licence-issuer.ts inspect acme.txt
```

## Renewals, upgrades and transfers

- **Renewal or upgrade:** issue a new licence for the same installation ids; activating it replaces
  the old one.
- **Transfer:** the customer removes the licence from the old installation (`licence deactivate`);
  issue a new licence for the new installation id.

## Still to build

Tracked in `docs/roadmap/BEFORE-STRIPE.md`: issuing from Stripe subscriptions through a customer
portal (L4) and enforcing entitlements in the server (L3). `bauta upgrade` checks that the licence
authorises updates before installing a release on a production deployment (L10): `--updates-until`
sets how long a licence covers new releases.
