# Design 04: Production deployment, diagnostics and upgrades

Register items: OPS-08, OPS-09, OPS-22, OPS-23, OPS-26, X-07, X-17 (build order #6).

## Goal

> A team without DevOps staff can put Stopalava on a server securely, know when something is wrong and why, and upgrade without fear: every upgrade is rehearsed on a copy of their data first, and can be undone.

## 1. `stopalava deploy init`: a secure deployment from one command

Writes a `deploy/` folder for a single server with Docker:

| File                     | Contents                                                                                                                                                                                                                                                                |
| ------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `docker-compose.yml`     | PostgreSQL 17 (not published to the internet; health-checked), Stopalava (read-only root filesystem, `no-new-privileges`, health-checked, pinned version), Caddy (the only public service: ports 80/443, automatic HTTPS)                                               |
| `Caddyfile`              | HTTPS for the domain, security headers, `X-Forwarded-For` set by Caddy (so `TRUST_PROXY=true` is safe)                                                                                                                                                                  |
| `.env`                   | Generated secrets: database passwords, a 64-character JWT secret, a backup encryption key. Production settings: `NODE_ENV=production`, HTTPS URLs, daily encrypted backups, required MFA for owners and admins, optional PITR. Mode `0600`, and listed in `.gitignore`. |
| `initdb/01-stopalava.sh` | Runs once when the database is created: a **non-superuser** owner role, the API roles, and (with `--pitr`) `REPLICATION` plus a replication line in `pg_hba.conf`                                                                                                       |
| `README.md`              | The next steps for this deployment                                                                                                                                                                                                                                      |

Options: `--domain` (required), `--email` (Let's Encrypt contact), `--pitr`, `--version`.

- **Interactive:** asks for whatever is missing.
- **Non-interactive** with `--yes`, for automation.
- **Refuses to overwrite** an existing `deploy/` folder, since that would replace its secrets.

**The first owner:** `docker compose exec stopalava node dist/index.js invite-owner you@example.com` prints a one-time invitation link. No service key has to be copied anywhere.

## 2. Diagnostics: `stopalava doctor`

One set of checks (`src/ops/diagnostics.ts`), used in two places:

- **On a running server:** `GET /admin/v1/diagnostics` (needs `project:read`), which `stopalava doctor --remote` calls.
- **Offline, before starting:** `node dist/index.js check` inside the container, or `stopalava doctor --env-file deploy/.env`. This is what you run when the server won't start.

Each check is `ok`, `warn` or `fail`, with what is wrong and the exact fix:

- **Configuration:** every setting is validated, and all problems are reported at once.
- **Database:**
  - reachable; version 14 or newer;
  - connected as a non-superuser in production;
  - the API roles exist and are granted to the owner;
  - `CREATEDB` (for restore tests); `REPLICATION`, `wal_level` and `max_wal_senders` when PITR is on;
  - `max_connections` leaves room for the pool;
  - clock skew between the server and the database.
- **Migrations:** pending core migrations, and edited applied ones.
- **Security:** JWT secret strength; HTTPS for `API_EXTERNAL_URL` and `SITE_URL` in production; `TRUST_PROXY` only behind a proxy.
- **Files:**
  - the storage, backup and functions folders are writable;
  - free disk space;
  - backups are not on the same disk as the storage files.
- **Tools:** `pg_dump` new enough for the server; the Deno runtime for Edge Functions.
- **Services:** SMTP and Redis are reachable when configured.

Exit code 1 if anything fails, so it works in provisioning scripts.

## 3. Upgrades: `stopalava upgrade --to X.Y.Z`

For deployments made by `deploy init`, run in `deploy/`:

1. **Preflight:** the stack is healthy and the diagnostics pass.
2. **Safety backup:** a new backup, which must pass its restore test.
3. **Rehearsal:** the backup is restored into a scratch database, and the **new version's** migrations run against it (`docker run <new image> node dist/index.js migrate`). If they fail, the upgrade stops here: nothing has changed.
4. **Switch:** pull the new image, set `STOPALAVA_VERSION`, recreate the Stopalava container, and wait for `/health/ready` to report the new version.
5. **Rollback, automatically:** if the new version doesn't become ready, the previous version is started again. If the previous version can't start either (the new migrations changed the schema), the safety backup is restored in place.
6. **Record:** every step goes in `deploy/.upgrade.json`, and `stopalava upgrade --rollback` undoes the last upgrade on request.

The orchestration (`src/ops/upgrade.ts`) works against a small `Runtime` interface:

- `docker compose` in production;
- a test runtime backed by an in-process server in the tests. That makes the safety logic (rehearsal failure, health failure, rollback, restore) testable without building release images.

## 4. Server commands

`node dist/index.js` gains subcommands for operators and the upgrade process:

| Command                | Does                                            |
| ---------------------- | ----------------------------------------------- |
| `migrate`              | Apply pending migrations and exit               |
| `check`                | Offline diagnostics; exit code 1 on failures    |
| `invite-owner <email>` | Print a one-time invitation for the first owner |
