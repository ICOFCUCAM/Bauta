# Deploying to production

![Self-hosting: BautaBase, Sentinel, PostgreSQL, storage, backups and Caddy on your own server with Docker](images/architecture/self-hosting.svg)

## The quick way: `bauta deploy init`

For a single server with Docker, one command writes a secure deployment. See [design 04](roadmap/designs/04-deployment-and-upgrades.md) for the reasoning.

```bash
npx bauta deploy init --domain api.example.com --email you@example.com   # add --pitr for point-in-time recovery
scp -r deploy you@server:
ssh you@server 'cd deploy && docker compose up -d'
ssh you@server 'cd deploy && docker compose exec bauta node dist/index.js invite-owner you@example.com'
```

What you get:

- **Network:** PostgreSQL 17 is never exposed to the internet. Caddy is the only public service, with automatic HTTPS (Let's Encrypt) and security headers.
- **BautaBase runs locked down:** pinned version, read-only root filesystem, no Linux capabilities, `no-new-privileges`.
- **Database access:** BautaBase connects as a **non-superuser** owner role created on first start. The app container never sees the superuser password: `.env` is for Compose, `bauta.env` for the app, and both are mode `0600`.
- **Generated secrets:** database passwords, a 64-character JWT secret, and a backup encryption key.
- **Production defaults:** daily encrypted backups with restore tests, MFA required for owners and admins, `NODE_ENV=production`.
- **The first owner** is created with a one-time invitation from `invite-owner`, so no key needs copying.
- **Virus scanning, with `--clamav`:** a ClamAV container beside BautaBase (not published, about 1.5 GB of memory) scans every upload up to 100 MiB. While it can't scan (for a few minutes on the first start, while it loads its signatures), uploads are refused.
- **Only Caddy can name the client's address:** it sends `TRUST_PROXY_SECRET` with each request, so another container can't pretend to be any address and escape Sentinel's limits.
- **Resource limits:** every service has a memory, CPU and process limit, so one runaway service can't starve the others. Change them in `.env` with `<SERVICE>_MEMORY`, `<SERVICE>_CPUS` and `<SERVICE>_PIDS`, where `<SERVICE>` is `DB`, `BAUTA`, `CADDY` or `CLAMAV`. The defaults:

  | Service  | Memory | CPUs | Processes |
  | -------- | ------ | ---- | --------- |
  | `DB`     | 2 GB   | 2    | 1024      |
  | `BAUTA`  | 2 GB   | 2    | 512       |
  | `CADDY`  | 512 MB | 1    | 256       |
  | `CLAMAV` | 2 GB   | 1    | 256       |

  Each project from `add-project` defaults to 1 GB and 1 CPU for its database and for BautaBase. A standby uses `STANDBY_*`.

- **Pinned images:** BautaBase's own image is pinned to the signed release digest by `bauta upgrade`. For PostgreSQL, Caddy and ClamAV, run `bauta deploy pin <dir>` once the images are on the server. It writes the digests the server actually has to `.env` (`POSTGRES_IMAGE_DIGEST`, `CADDY_IMAGE_DIGEST`, `CLAMAV_IMAGE_DIGEST`), and from then on Compose runs exactly those builds, even if the tag moves upstream. To move to a tag's newest build, run `bauta deploy pin <dir> --pull`, then `docker compose up -d`. Compose files generated before this command existed gain the digest variable the first time you pin.

CI deploys exactly this (with `--domain localhost`), checks HTTPS and the diagnostics, and runs an upgrade, on every push.

## Several projects on one server

One BautaBase installation is one project: one database, one set of users, one set of keys. To run several apps on one server, give each its own project with `bauta deploy add-project`. They share only Caddy (ports 80 and 443).

```bash
npx bauta deploy add-project flyttgo --domain api.flyttgo.com --email you@example.com
npx bauta deploy add-project pages --domain api.polishedpages.com --site-url https://polishedpages.com --memory 512m
npx bauta deploy projects                     # name, domain, version, memory limits (and refresh the project list)
scp -r deploy you@server:
ssh you@server 'cd deploy && docker compose up -d'                            # Caddy
ssh you@server 'cd deploy/projects/flyttgo && docker compose up -d'           # each project
ssh you@server 'cd deploy/projects/flyttgo && docker compose exec bauta node dist/index.js invite-owner you@example.com'
```

```text
deploy/
  docker-compose.yml, Caddyfile   Caddy: HTTPS for every domain
  sites/<name>.Caddyfile          one site per project (all Caddy can see)
  projects/<name>/                a complete deployment: PostgreSQL + BautaBase, .env, bauta.env, initdb/, README.md
  registry/projects.json          the project list Studio shows (names, domains, versions: no secrets)
  removed/<name>-<time>/          final backups taken by remove-project (mode 700)
```

**What each project has of its own:** a PostgreSQL container and data volume, its database roles, generated secrets (database passwords, JWT secret, backup encryption key), files, functions, backups (and point-in-time recovery with `--pitr`), its domain and site URL, and memory limits (`BAUTA_MEMORY` and `DB_MEMORY` in its `.env`, 1 GB each by default). A project that runs out of memory is restarted alone; the others keep running.

**What is shared:** Caddy, and the `bauta-edge` network that connects Caddy to each project's BautaBase container (by the name `bauta-<name>`). Databases are never on it: each is on its project's own network. Caddy mounts only `sites/`, so it never sees a project's secrets.

**Day to day,** a project folder works like a `deploy init` folder: `bauta upgrade --to X.Y.Z --dir deploy/projects/<name>` upgrades one project (backup, rehearsal, automatic rollback), `bauta link` and `bauta doctor --remote` work against its domain, and Studio is at `https://<domain>/studio`. After adding a project to a running server, start it, then run `docker compose exec caddy caddy reload --config /etc/caddy/Caddyfile` in `deploy/`.

**Projects in Studio.** `add-project`, `remove-project` and `projects` write `registry/projects.json`: each project's name, domain, Studio address and version, nothing else. Each listed project's BautaBase mounts the `registry/` folder read-only at `/data/deployment` (`BAUTA_PROJECTS_REGISTRY`), and Studio shows the list in a project picker in the sidebar and on the **Projects** page (status and version come from each project's public `/health`). Switching opens the other project's Studio, where you sign in with that project's own account: no session, key or permission carries over, and a project never reads another's secrets. Project folders made before the list existed get the mount on the next `add-project` (run `docker compose up -d` in them). A project for someone else (an agency's client, say) can be added with `--unlisted`: it is left out of the list, and its own Studio gets no list. The Projects page also builds the exact `add-project` command from a form; Studio never runs Docker, so creating a project stays a command on the server.

**Sizing.** Start with the defaults, watch real use with `docker stats` once the apps have traffic, then set each project's limits to what it needs, leaving memory for the system and Caddy. Each database keeps PostgreSQL's default `shared_buffers` (128 MB).

**A server made with `deploy init`** takes more projects too: the first `add-project` points its Caddy at `sites/` and gives its BautaBase the name `bauta-main` (`deploy projects` lists it as `main`). Run `docker compose up -d` in `deploy/` afterwards. If `docker-compose.yml` or `Caddyfile` were edited by hand, `add-project` changes nothing and asks you to make these changes yourself:

1. In `docker-compose.yml`, under the `bauta` service, add `networks: { default: { aliases: [bauta-main] } }`; under `caddy`, add the volume `./sites:/etc/caddy/sites:ro` and `networks: [default, edge]`; at the end, add `networks: { edge: { name: bauta-edge } }`.
2. In `Caddyfile`, proxy to `bauta-main:8000` instead of `bauta:8000`, and add `import /etc/caddy/sites/*.Caddyfile` at the end.

**When to use another server instead:** an app with stricter security or compliance needs (separate machine, separate administrators), one large enough to need the whole machine, or one that must keep running when this server is down. Projects on one server share its disk, CPU, kernel and Docker daemon; a project's BautaBase container can reach the others' over `bauta-edge` (as anyone can through Caddy).

## Custom domain

Settings → General → **Custom domain** walks through it and checks it:

1. Add a DNS record for the domain: an A (and AAAA) record with the server's public address, or a CNAME.
2. Serve it over HTTPS. After `bauta deploy init`, set `BAUTA_DOMAIN` in the deployment's `.env` and run `docker compose up -d caddy`: Caddy gets the certificate by itself. Behind another proxy, add the domain and its certificate there.
3. **Check domain** looks up the DNS records and fetches `https://<domain>/.well-known/bauta-instance`, which answers with a hash only this installation gives. When it matches, **Use https://&lt;domain&gt; for apps** sets `CONNECT_API_URL`, the address Connect and the client snippets give apps (no restart).
4. If users sign in with OAuth, SSO or magic links, update each provider's callback URL and Authentication → Settings → Site URL.

## Diagnostics

| Where                                                 | Command                                                                                                                                                                   |
| ----------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| On the server, even when BautaBase won't start        | `docker compose run --rm bauta node dist/index.js check` (`exec` needs it running)                                                                                        |
| From your machine, against a running server           | `bauta doctor --remote` (after `bauta link`; the token needs `security:read`)                                                                                             |
| A settings file, before the first start               | `bauta doctor --env-file deploy/bauta.env`                                                                                                                                |
| Production readiness, for people and deployment tools | `bauta gates --remote [--json]` (with `BAUTA_URL` and `BAUTA_TOKEN`, no project folder is needed; see [deployment security gates](security.md#deployment-security-gates)) |

Studio shows the same checks, each with its fix, in Observability → **Diagnostics**.

It checks the configuration, the database (reachability, version, superuser, roles, `CREATEDB`, PITR readiness, connections, clock skew), migrations, HTTPS, the JWT secret, writable folders and free disk space, `pg_dump`, the Deno runtime, SMTP and Redis. Every failure comes with the exact fix, and the exit code is 1 if anything fails.

## Upgrades

In the deployment folder:

```bash
bauta upgrade --to 0.18.0
```

1. **Signed release:** the release's `release.json` is checked against the release keys built into `bauta` (see [Signed updates](security.md#signed-updates)). An unsigned or altered release, one signed by another key, and a release older than one this deployment already accepted are refused before anything changes.
2. **Licence:** on a production deployment (`NODE_ENV=production` in `bauta.env`), the deployment's licence must authorise updates (see [licence.md](licence.md#updates)). Only the upgrade command checks; the running backend is never affected.
3. **Preflight:** the server is healthy, and the diagnostics pass (`--force` to ignore failures).
4. **Fetch:** the image is downloaded **by its signed digest** (`ghcr.io/icofcucam/bauta@sha256:…`), never by a tag that can be moved, and the digest of what was downloaded must be the signed one.
5. **Safety backup:** a new backup, which must pass its restore test.
6. **Rehearsal:** the backup is restored into a scratch database, and the new version's migrations run against it. If they fail, the upgrade stops and nothing has changed.
7. **Switch:** the container is recreated with the new version, pinned to its digest (`BAUTA_IMAGE_DIGEST` in `.env`), and the upgrade waits until `/health` reports the new release and `/health/ready` succeeds.
8. **Automatic rollback:** if the new version doesn't become ready, the previous one is started again. If even that can't start (the new migrations changed the schema), the safety backup is restored **exactly**: the database is replaced, and the replaced one is kept under a new name.

Every step is recorded in `.upgrade.json`. To undo the last upgrade later:

```bash
bauta upgrade --rollback                  # start the previous version again
bauta upgrade --rollback --restore-data   # ...and restore its safety backup
```

Options for the release check:

| Option                     | Use                                                                                                                                                                                                                         |
| -------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `--manifest <file or URL>` | Read `release.json` (and `release.json.sig` beside it) from a file or another HTTPS address, e.g. on a server that cannot reach GitHub. Default: `https://github.com/icofcucam/bauta/releases/download/vX.Y.Z/release.json` |
| `--allow-downgrade`        | Install a release older than the highest this deployment accepted (kept in `.release-state.json`). `--rollback` needs no flag                                                                                               |
| `--allow-unsigned`         | Development deployments only: install an unsigned build (one you built yourself). Refused when `bauta.env` has `NODE_ENV=production`                                                                                        |

### Every server at once

With app servers (see [A second app server](#a-second-app-server)), upgrade them all from the first server:

```bash
bauta upgrade --to 0.18.0 --all-servers [--ssh-user deploy]
```

1. **Preflight, before anything changes:** every `app-server-<ip>/` folder is an app server. Each must answer on its private address (`http://<ip>:<port>/health/ready`) and run the version this server runs, and its folder here must say so too (`--force` to go ahead with the ones that answer).
2. **This server first**, the usual way (steps above). Its switch runs the migrations, once.
3. **Then each app server, one at a time:** Docker runs there over SSH (`DOCKER_HOST=ssh://<user>@<ip>`, user `root` unless `--ssh-user`), with the files of its folder here. It fetches the new version by the same signed digest, switches, and must report ready on the new version. The folder's `.env` is updated, so it stays the record of what runs there.
4. **A server that doesn't start the new version goes back** to the version it ran, and the servers after it are left alone. This server stays on the new version. Fix the cause, then run the same command again: servers already on the new version are skipped.

While app servers wait their turn they run the previous version against the migrated database. That's why a release's migrations must keep the previous version working: add, don't rename or drop in the same release. `bauta migration validate` refuses breaking API changes (see [cli.md](cli.md)). The SSH login needs to run `docker` on the app server; nothing else is installed there.

## Deploy contracts

What each command that changes a deployment promises. CI runs each one against a real Docker host (`deployment` and `deployment-projects` jobs).

| Command                        | Changes                                                                                                                                                      | Never                                                                                                                | Run twice                                         | Checked in CI                                                                                                                                                  |
| ------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `deploy init`                  | Writes a new folder (compose, Caddyfile, secrets mode 600)                                                                                                   | Writes into a folder that has a deployment; starts anything                                                          | Refused                                           | Starts healthy, HTTPS, diagnostics, first owner                                                                                                                |
| `deploy add-project <name>`    | Adds `projects/<name>/` (own database, secrets, network) and `sites/<name>.Caddyfile`; converts a `deploy init` folder into a projects server the first time | Touches another project's database, secrets or files; starts anything                                                | Refused for a name that exists                    | Two projects, each served on its own domain; a table in one isn't in the other; neither project's BautaBase can reach the other's database                     |
| `deploy add-standby`           | Adds the standby service (or `standby-server/` for another server), the replication login, `DATABASE_FAILOVER_HOSTS`                                         | Restarts or promotes anything                                                                                        | Refused                                           | The standby is in recovery, follows the primary (a new table appears on it) and the primary reports it in `pg_stat_replication`                                |
| `deploy add-app-server`        | Adds `app-server-<ip>/`, publishes the database on the private IP, lets that IP in, load-balances Caddy                                                      | Publishes the database on a public address; runs with files on this server's disk                                    | Refused for an IP already added                   | Generated files ([tests](../test/integration/deploy-app-server.test.ts)); no second machine in CI                                                              |
| `deploy remove-project <name>` | Final backup to `removed/<name>-<time>/` (refusing to remove without a database dump), then `docker compose down --volumes`, deletes the folder and its site | Runs without `--yes` and the name typed again; removes the last project (without `--last`) or `main`                 | Refused (nothing left to remove)                  | Refused without `--yes` and with the wrong name; the backup holds a dump; no containers or volumes left; the other project still answers; the last one is kept |
| `upgrade --to X`               | Backup, rehearsal, switch, automatic rollback (above)                                                                                                        | Installs an unsigned build on production, or an older release without `--allow-downgrade`                            | Nothing to do                                     | Unsigned build refused on production; a full upgrade completes                                                                                                 |
| `upgrade --to X --all-servers` | This server, then each app server over SSH, one at a time                                                                                                    | Starts with an app server that doesn't answer or runs another version (without `--force`); continues after a failure | Skips servers already upgraded, then continues    | One at a time, a failure going back and stopping the rest, a second run resuming ([tests](../test/unit/fleet.test.ts)); no second machine in CI                |
| `deploy pin`                   | Writes the digests of the third-party images to `.env`                                                                                                       | Pins an image without a registry digest                                                                              | Same digests (`--pull` to fetch newer ones first) | Generated files                                                                                                                                                |

## Deployment history

BautaBase keeps a record of every deployment of the project (`GET /admin/v1/deployments`, Studio →
Infrastructure → Deployments, and the latest five on the Overview):

- **Server start:** the first time a server starts on a version (and release) the project has not run
  before. Several servers starting at once record it once.
- **`bauta upgrade`:** when an upgrade finishes it records the outcome (succeeded, rolled back,
  aborted or failed) and the steps it ran. A server that cannot take the record never changes the
  upgrade's result.
- **A deployer:** a build system (for example DeployPro) reports its own deployments with an access
  token that has the `sql:owner` scope:

  ```bash
  curl -X POST "$BAUTA_URL/admin/v1/deployments" \
    -H "apikey: $BAUTA_DEPLOY_TOKEN" -H "content-type: application/json" \
    -d '{"version":"1.2.3","status":"running","detail":{"build":"https://ci.example.com/123"}}'
  ```

  Send the same request with the returned `id` and the final `status` (`succeeded`, `failed`,
  `rolled_back` or `aborted`) to finish it; `detail` is merged (at most 16 kB).

- **GitHub:** migrations deployed on merge by the [GitHub connection](integrations.md) are listed
  with them.

Each record is in the audit log. A server's own starts cannot be rewritten through the API.

**Environments.** When this project is the organisation for other projects, label each with the
environment it serves (`PATCH /admin/v1/org/projects/{id}` with `{"environment": "staging"}`).
`GET /admin/v1/environments` lists them; Studio's environment chip becomes a selector that opens
that project's Studio. Each project keeps its own data, members and keys: nothing is shared or
promoted between them by this. Branches keep their own switcher.

## Checklist

- [ ] `NODE_ENV=production`. The server refuses to start without a JWT secret, or with Sentinel disabled.
- [ ] `BAUTA_JWT_SECRET` set to at least 48 random bytes (`openssl rand -base64 48`) and stored in a secret manager.
- [ ] BautaBase connects as a **dedicated, non-superuser** database role (see below).
- [ ] PostgreSQL is not reachable from the internet.
- [ ] TLS terminates at a reverse proxy or load balancer. `TRUST_PROXY=true` only if that proxy overwrites `X-Forwarded-For`.
- [ ] A network-level DDoS provider (Cloudflare, AWS Shield with CloudFront, Google Cloud Armor, Fastly, Akamai or your host's filtering) is in front of the server. Sentinel guards the application: it limits and blocks HTTP requests that reach BautaBase, but can't absorb a volumetric flood that fills the link or the server first. Set `TRUST_PROXY` to the provider's address ranges.
- [ ] `CORS_ORIGINS` lists your web app's origins instead of `*`.
- [ ] `/metrics` is scraped with the service key, and `/health/ready` is wired to the orchestrator.
- [ ] `GET /sentinel/v1/audit` reports no critical or high findings.
- [ ] Studio is off (the default in production), or `STUDIO_ENABLED=true` with `/studio` reachable only through a VPN, SSO proxy or IP allow-list.
- [ ] `STORAGE_DIR` is on a persistent volume that is backed up along with the database, or files are kept in an S3-compatible bucket (`STORAGE_BACKEND=s3`; see [configuration.md](configuration.md#files-in-an-s3-compatible-bucket)).
- [ ] Optional: a signed rule feed is configured (`SENTINEL_RULE_FEED_URL`, `SENTINEL_RULE_FEED_PUBLIC_KEY`).

## Database role

Run BautaBase as a dedicated **non-superuser** owner. A superuser connection lets any injection flaw in your own SQL functions read files and run programs on the database host, so the audit reports it as a finding.

Run the bootstrap script once as a superuser. It creates the owner and the `anon`, `authenticated` and `service_role` roles. `service_role` needs `BYPASSRLS`, which only a superuser can grant.

```bash
psql "$SUPERUSER_URL" -v owner=bauta -v password="'<strong password>'" -v db=app \
     -f scripts/bootstrap-roles.sql
```

Then point `DATABASE_URL` at the new role, for example `postgres://bauta:…@db:5432/app?sslmode=require`. If the roles are missing, startup fails with a message pointing back to this step.

### The API login role

Signed-in and anonymous requests should log in as a second role that owns nothing. Then SQL injected into one of your functions can't take a request back to the owner (see [tenant isolation](security.md#tenant-isolation)). `bauta deploy init` and `bauta deploy add-project` create it as `bauta_api` and set `DATABASE_API_URL`. On an existing database, run this once as a superuser:

```sql
CREATE ROLE bauta_api LOGIN NOINHERIT PASSWORD '<strong password>';
GRANT anon, authenticated TO bauta_api;
```

Then set `DATABASE_API_URL=postgres://bauta_api:…@db:5432/app` (same server and database as `DATABASE_URL`) and restart. BautaBase refuses to start if the role can do more than become `anon` or `authenticated`.

### The SQL role for developers

Owners and admins run SQL as the database owner (`sql:owner`). Everyone else who may write SQL (the `developer` role, custom roles, scoped tokens with `sql:write`, MCP agents) runs it as a third role, which has rights on your app schemas only: nothing on BautaBase's own tables (`bauta.*`), auth's internals or Sentinel. That's what stops a developer from making themselves an owner. `bauta deploy init` and `bauta deploy add-project` create it as `bauta_sql`. For a deployment made before, run this once as a superuser:

```sql
CREATE ROLE bauta_sql LOGIN NOINHERIT PASSWORD '<strong password>';
GRANT anon, authenticated TO bauta_sql;
GRANT bauta_sql TO bauta;   -- the role DATABASE_URL logs in as
```

Then set `DATABASE_SQL_URL=postgres://bauta_sql:…@db:5432/app` and restart. At every start BautaBase checks the role (no superuser, owner, `service_role` or row-level-security bypass) and grants it, on `public` and the API's schemas, everything on tables and sequences except `TRIGGER`, `CREATE`, and the default privileges for what comes later. It also gets the non-secret columns of `auth.users` and `REFERENCES` on `auth.users(id)`. Without the role, members without `sql:owner` can still run read-only SQL, but not write with SQL (`403 sql_role_not_configured`), and the posture audit says so.

What developers can't do with it: change tables an owner or a migration created (`ALTER`, triggers; data is fine). To hand a table to developers, an owner runs `ALTER TABLE … OWNER TO bauta_sql`. Owner-level work (migrations, database objects, cron jobs, branches, wrappers, pipelines, replicas) needs `sql:owner`.

## Your own schema

Put your migrations in a directory, named `NNNN_description.sql`, and set `MIGRATIONS_DIR`. They run after BautaBase's core migrations, each in a transaction, and are recorded with a checksum:

```
migrations-app/
  0001_todos.sql
  0002_add_due_date.sql
```

Never edit a migration that has been applied; add a new one. The server refuses to start if an applied migration's checksum changes.

## Docker Compose

```bash
cp .env.example .env     # fill in secrets
docker compose up -d
docker compose exec bauta node -e "fetch('http://127.0.0.1:8000/health/ready').then(async r => console.log(r.status, await r.text()))"
```

The container runs as a non-root user with a read-only root filesystem and `no-new-privileges`.

This compose file runs PostgreSQL 16 unless `.env` sets `POSTGRES_IMAGE` (for example `POSTGRES_IMAGE=postgres:17-alpine` for a new setup). A data volume made by 16 can't start under 17. Move it with `bauta pg-upgrade` ([database](database.md)), then change the image. `bauta deploy init` deployments use PostgreSQL 17.

## Kubernetes probes

```yaml
livenessProbe: { httpGet: { path: /health/live, port: 8000 }, periodSeconds: 10 }
readinessProbe: { httpGet: { path: /health/ready, port: 8000 }, periodSeconds: 5 }
terminationGracePeriodSeconds: 30 # greater than SHUTDOWN_TIMEOUT (default 20)
```

On `SIGTERM`, BautaBase stops background jobs and accepting connections, closes realtime sockets, lets requests in flight finish (including Edge Function invocations), then stops the function and image workers, flushes the security events and exits. If draining takes longer than `SHUTDOWN_TIMEOUT`, it exits anyway.

## Observability

- **Logs**: JSON (pino) on stdout, one line per request, with `reqId`, method, redacted URL, IP, status and latency. Credentials are redacted.
- **Metrics** (`GET /metrics`, service key):

  | Metric                                           | Type      |
  | ------------------------------------------------ | --------- |
  | `bauta_http_requests_total{method,route,status}` | counter   |
  | `bauta_http_request_duration_seconds{route}`     | histogram |
  | `bauta_sentinel_events_total{kind}`              | counter   |
  | `bauta_sentinel_blocked_ips`                     | gauge     |
  | `bauta_sentinel_rules`                           | gauge     |
  | `bauta_realtime_connections`                     | gauge     |
  | `bauta_db_pool_total`, `_idle`, `_waiting`       | gauge     |
  | `bauta_uptime_seconds`                           | gauge     |

  Example alerts: `rate(bauta_sentinel_events_total{kind="ip_blocked"}[5m]) > 0` (active attack) and `bauta_db_pool_waiting > 5` (pool exhausted).

## Scaling out

Several instances can run behind a load balancer. With Docker, `bauta deploy add-app-server` sets one up: see [a second app server](#a-second-app-server).

- **Migrations** are serialized with an advisory lock.
- **Sentinel's limits are shared, and the shared store is required.** Rate limits, auth limits, password-guess lockouts, reputation and scan detection count requests on every server, so they mean the same with one server or twenty. By default the counters are shared through Postgres, with one small query per server per second (`SENTINEL_SYNC_MS`). For large deployments, `SENTINEL_STORE=redis` with `REDIS_URL` moves them to Redis. `SENTINEL_STORE=memory` is for a single server only: with a second server running, the posture audit reports it as critical and the `sentinel` deployment gate fails. Set `SENTINEL_REQUIRE_SHARED_STORE=true` to make a server refuse to start in that state.
- **Changes apply everywhere within a second:** IP blocks and unblocks, custom rules, revoked access tokens and ended sessions. They travel over Postgres `LISTEN`/`NOTIFY`.
- **Connections:** every instance holds two `LISTEN` connections, one for realtime and one for coordination.
- **Monitoring:** Studio's Security page and `/sentinel/v1/report` list the servers seen in the last minute. The posture audit reports counters that aren't shared (critical) and syncing that fails (high). See [design 03](roadmap/designs/03-distributed-coordination.md).

## A second app server

Database failover (`bauta deploy add-standby`) keeps the data safe when the database's server fails; a second app server keeps the API answering when BautaBase's server fails. `bauta deploy add-app-server` prepares a folder for another server that runs BautaBase against the same database, and makes Caddy on the first server balance requests over both:

```bash
npx bauta deploy add-app-server --app-ip 10.0.0.3 --primary-ip 10.0.0.2   # the two servers' private IPs
```

Before it does anything, stored files must be in an S3-compatible bucket (`STORAGE_BACKEND=s3`): files on the first server's disk (`STORAGE_DIR`) can't be read by a second server, so the command refuses and says how to move them (`node dist/index.js copy-storage fs s3`, see [configuration.md](configuration.md#files-in-an-s3-compatible-bucket)). It also refuses a storage replica on the local disk (`STORAGE_REPLICA_BACKEND=fs`) and a standby that only the first server can reach (`db-standby` on the same server); a standby on another server (`add-standby --primary-ip a --standby-ip b`) works, and both app servers fail over to it.

What it changes:

- **The database** is published on the first server's private IP only (`10.0.0.2:5432`; already done if a standby is on another server), and `initdb/02-app-server-<ip>.sh` adds a `pg_hba.conf` rule for BautaBase's two roles from the new server. Run it once on the existing database (the command prints how); a new database volume runs it by itself.
- **Caddy** sends requests to whichever server has the fewest connections (`least_conn`). It checks `/health/live` on each server every 5 seconds, and a request that can't reach a server is retried on another for up to 10 seconds, which then skips that server for 30 seconds. Realtime clients reconnect to the other server if theirs stops. Backup and point-in-time recovery requests (`/admin/v1/backups…`) go to the first server while it is up, where their files are.
- **`app-server-<ip>/`** is the folder to copy to the new server: BautaBase only (the same image, read-only, no capabilities), published on its private IP (`--port`, default 8000), and a copy of `bauta.env` with the same secrets, the database at the first server's private IP, and backups and point-in-time recovery off (`BACKUP_ENABLED=false`, `PITR_ENABLED=false`). They keep running on the first server.
- **Sentinel's limits** are shared: `SENTINEL_STORE=memory` becomes `postgres` on both servers (`redis` is kept).

Then: start the database (`docker compose up -d db`), run the `pg_hba.conf` script, start the new server (`docker compose up -d` in its folder), and reload Caddy (`docker compose exec caddy caddy reload --config /etc/caddy/Caddyfile`). Run the command again with another `--app-ip` for a third server. For a project on a shared server (`--dir deploy/projects/<name>`), its site in `sites/<name>.Caddyfile` is changed; give each project's app server its own `--port`.

Keep port 5432 on the first server and the app port on the second reachable only over the private network: traffic between the servers isn't encrypted, and the second server believes `X-Forwarded-For` only from Caddy, which proves itself with `TRUST_PROXY_SECRET` (both servers' `bauta.env` have the same value, and `add-app-server` copies it into Caddy's blocks).

What already works across servers, with nothing to set:

- **Studio sessions, API sessions and keys** are in the database; revocations reach every server at once over `LISTEN`/`NOTIFY`.
- **Realtime** delivers database changes, broadcasts and presence to clients on every server (`LISTEN`/`NOTIFY`).
- **Edge Functions** are deployed to the database; each server installs them from there.
- **Resumable and multipart uploads** keep their parts in the bucket, so each part may go to a different server.
- **Jobs that must run once** run once. Scheduled backups and restore tests, point-in-time recovery (WAL streaming and base backups), the advisor, alerts, log drains, the PostgreSQL log collector, storage lifecycle rules and data pipelines each take an advisory lock; scheduled functions, SQL cron jobs and webhook deliveries are claimed row by row (`FOR UPDATE SKIP LOCKED`). The rest (the hourly retention and housekeeping deletes, branch expiry and the recorded posture audit) run on a **leader**: the server holding an advisory lock on its own database connection. If it stops or loses the database, the lock is released and another server takes over within 10 seconds.
- **Database failover** runs on every app server: each must follow a new primary on its own connections. Automatic promotion stays safe with two servers, because a standby is only promoted once it has lost the primary too, and a standby already promoted by the other server counts as done.

**Upgrades:** run `bauta upgrade` on the first server (it migrates the database), then set the same `BAUTA_VERSION` in the new server's `.env` and run `docker compose up -d` there. **Settings:** keep `bauta.env` the same on every server; settings saved in Studio are in the database and apply everywhere.

## Pausing and decommissioning

**Pause the project** in Studio → Settings → General (or `MAINTENANCE_MODE=true`): the Data API, Auth, Storage, Realtime, Edge Functions and GraphQL answer `503 project_paused` to apps and signed-in users, while Studio, the service key, secret keys, admin tokens and health checks keep working. Nothing is stopped or deleted, and a strip on every Studio page says the project is paused.

## Removing a project

Settings → General → **Delete project** gives the steps and the exact command for the project you are in. Deleting runs on the server, because Studio cannot remove the server it runs on; no Studio deletes another project either (a web request never runs Docker).

```bash
npx bauta deploy remove-project pages --dir deploy --yes --confirm-name pages
```

It refuses without `--yes` and the project's name (typed when asked on a terminal, or `--confirm-name`), refuses the deployment's last project unless you add `--last`, and never removes `main` (a `deploy init` server's first project shares the root folder with Caddy). Then, in order, stopping at the first failure:

1. **A final backup** to `deploy/removed/<name>-<time>/` (mode 700): the database (`pg_dump -Fc`) and its roles, the stored files, Edge Functions, the project's own encrypted backups, and its `docker-compose.yml`, `.env` and `bauta.env` (the secrets, mode 600; `BACKUP_ENCRYPTION_KEY` decrypts the backups). It needs the project's `db` and `bauta` running; if any step fails, nothing is removed. `--no-backup` skips it.
2. `docker compose down --volumes --remove-orphans` in the project's folder: its containers, network and volumes. The other projects are not touched.
3. `projects/<name>/` and `sites/<name>.Caddyfile` are deleted, the project list is rewritten, and Caddy is reloaded.

Afterwards move the final backup off the server, remove the domain's DNS record, and delete any S3 bucket the project used where it is hosted. For a single `deploy init` server: take a backup and download it (Studio → Backups), then `docker compose down --volumes` in the deployment folder.

**Decommissioning anywhere else** (Kubernetes, a managed database): pause the project, take a backup and download it, export the settings (Settings → General → Settings file), then stop the servers and drop the database and storage bucket where they are hosted.

## Backups

BautaBase backs up the database and storage files together every day, and test-restores each backup. For production, set `BACKUP_DIR` to another disk or a network volume, and set `BACKUP_ENCRYPTION_KEY`. See [backups.md](backups.md), which also covers point-in-time recovery.
