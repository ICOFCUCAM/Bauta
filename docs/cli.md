# The `bauta` CLI

Develop a Bauta project on your machine, keep its schema in migrations, and deploy to a server, from one command.

```bash
npx bauta init        # or, in this repository: npm run cli -- init
npx bauta start
```

## A project

`bauta init` creates a `bauta/` folder in your repository:

| Path                      | What                                                                 | Committed |
| ------------------------- | -------------------------------------------------------------------- | --------- |
| `bauta/config.json`       | Project name and local ports (API `54321`, database `54322`)         | yes       |
| `bauta/migrations/`       | `NNNN_description.sql`, applied in order, once each                  | yes       |
| `bauta/functions/<name>/` | `index.ts` (a Deno function) and `function.json` (its settings)      | yes       |
| `bauta/seed.sql`          | Development data                                                     | yes       |
| `bauta/.env`              | Local secrets (JWT secret, database password) and any server setting | **no**    |
| `bauta/.data/`            | Local stored files and backups                                       | no        |
| `bauta/.link.json`        | The linked remote project's URL                                      | no        |

`bauta/.gitignore` keeps the private files out of git.

## Local development

```bash
bauta start
```

1. **Starts PostgreSQL** (`postgres:17-alpine`) in Docker, with its data in a Docker volume. To use your own PostgreSQL instead, put `DATABASE_URL=…` in `bauta/.env`; no Docker is needed then.
2. **Starts Bauta** on `http://localhost:54321` with Studio at `/studio`, and applies your migrations. Any setting in `bauta/.env` (`SMTP_URL`, `AUTH_GITHUB_CLIENT_ID`…) is passed on.
3. **Loads `seed.sql`** the first time the database starts.
4. **Deploys every function**, then **redeploys a function whenever you save it**.
5. **Prints the URLs, the anon key and the service key.** `bauta keys` prints them again.

`Ctrl-C` stops the server; the database keeps running for a fast restart. `bauta stop` stops it, and `bauta stop --delete-data` deletes it. `bauta status` shows what's running.

| Command    | Does                                                                                                                                                 |
| ---------- | ---------------------------------------------------------------------------------------------------------------------------------------------------- |
| `db reset` | Recreates the local database, applies every migration, and loads `seed.sql`. Stop the stack first. Refuses on a non-local database unless `--force`. |
| `db seed`  | Runs `seed.sql` again                                                                                                                                |
| `db url`   | Prints the local database URL                                                                                                                        |

## Migrations

```bash
bauta migration new add_profiles     # creates bauta/migrations/0002_add_profiles.sql
bauta migration list                 # applied / pending / changed
bauta migration up --dry-run         # prove they apply, then roll back
bauta migration up                   # apply
bauta migration diff                 # drift: what the database has that the migrations don't
bauta migration drift                # the same drift, as changes with their risk
bauta migration pull add_status      # write changes made in Studio/SQL as a migration (+ .down.sql)
bauta migration generate add_status  # write a migration from bauta/schema/*.sql (declarative)
bauta migration down --yes           # roll back the last migration with its .down.sql
bauta schema diff [--declared]       # changes from your migrations to the database (or bauta/schema)
bauta schema export --format mermaid --out schema.mmd   # markdown, mermaid, dbml or json
```

- **Order and atomicity:** migrations apply in order, each in its own transaction, under a lock, so two servers never apply the same one twice.
- **`--dry-run`** (also `migration validate`) runs every pending migration in one transaction on the real target database, then rolls it back. It is how you check a migration against production before applying it. Errors name the file and the line.
- **Applied migrations can't change.** Editing an applied migration is refused (`modified after it was applied`), so environments can't silently drift apart. Add a new migration instead.
- **`diff`** builds a scratch database from your migrations on the local PostgreSQL server and compares it with the target. It compares tables, columns, defaults, row level security, policies, indexes, constraints, views, functions, triggers, enums and extensions. It lists:
  - what exists only in the database: changes made in Studio or the SQL editor, which should become a migration;
  - what exists only in your migrations: not applied there yet.

  It exits with code 1 when there is drift, so it can guard a CI job.

- **`drift`, `pull` and `generate`** compare _schemas_ rather than lines:
  - `drift` (or `schema diff`) lists the drift as changes, each rated `safe`, `caution` or `danger`.
  - `pull <description>` writes those changes as the next migration, with a `.down.sql` file when every change can be undone.
  - `generate <description>` does the same from `bauta/schema/*.sql`: you describe the schema you want, and the command writes the migration that gets there.

  Review generated migrations before applying them. The CLI prints the risky changes.

- **Down migrations:** `NNNN_name.down.sql` undoes `NNNN_name.sql`. It is sent and stored when the migration is applied. `migration down --yes` rolls back the last applied migration with it, in one transaction.
- **Dangerous migrations:** `migration up` refuses a pending migration that drops data, disables row level security or adds an unsafe `SECURITY DEFINER` function, and tells you why. Use `--allow-danger` once you have reviewed it.
- **`-- bauta:no-transaction`** as the first line runs a migration statement by statement, outside a transaction. Use it for `CREATE INDEX CONCURRENTLY`. See [database.md](database.md#statements-that-cant-run-in-a-transaction).

## Branches

```bash
bauta branch create feature-x [--with-data] [--hours 72]   # a copy of the database (schema; data optional)
bauta branch list
bauta branch diff feature-x            # changes on the branch, on main meanwhile, conflicts
bauta branch deploy feature-x hello functions/hello/index.ts   # an Edge Function on the branch only
bauta branch secret feature-x STRIPE_KEY=sk_test_…              # a function secret on the branch only
bauta branch merge feature-x add_tags  # apply to main: the schema as a migration (writes bauta/migrations/NNNN_add_tags.sql),
                                       # then the branch's functions, secrets and settings
bauta branch delete feature-x --yes
```

See [database.md](database.md#branches).

## Templates, CI and moving from Supabase

```bash
bauta templates                                   # project templates and framework starters
bauta init my-app --template team --framework nextjs
bauta ci github --preview-branches               # .github/workflows/bauta.yml
bauta ci gitlab                                   # .gitlab-ci.yml
bauta compat ../my-supabase-app                   # which Supabase features it uses, and how each works here
SUPABASE_DB_URL='postgresql://…' bauta auth import-supabase --dry-run   # what moving its users would do
SUPABASE_DB_URL='postgresql://…' bauta auth import-supabase --sessions  # move them, signed-in sessions too
SUPABASE_DB_URL='postgresql://…' bauta migrate inspect       # a whole project: inspect, then plan, auth,
bauta migrate plan                                           # database, storage, validate and cutover
```

- **Project templates** come with row level security, indexed foreign keys and seed data:
  - `todo`: private lists;
  - `blog`: public posts and comments;
  - `team`: multi-tenant teams with roles;
  - `chat`: rooms with live messages.

  The advisor reports no security problem in any of them, which the test suite checks.

- **Framework starters** write the client file and an example environment file, using the framework's public prefix: `nextjs`, `react`, `vue`, `sveltekit`, `node`, `flutter`, `python`.
- **CI pipelines** run on every pull request and on merge to the main branch:
  - **pull requests:** check migrations against the real database (dry run) and for drift;
  - **merges:** apply migrations and deploy Edge Functions;
  - **preview branches** (with `--preview-branches`): each pull request gets a database branch, deleted when it closes.

  They read `BAUTA_URL` and `BAUTA_TOKEN` from CI secrets.

- **`compat`** exits with 1 when the project uses something Bauta doesn't support, so it can gate a migration plan.
- **`migrate`** moves a Supabase project step by step; Supabase is only read. See [a guided migration](supabase-comparison.md#a-guided-migration-bauta-migrate).

  | Command                                                                                                                        | What it does                                                                              |
  | ------------------------------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------- |
  | `migrate inspect [--json]`                                                                                                     | Schemas, tables and rows, RLS policies, functions, triggers, extensions, buckets, users   |
  | `migrate plan [--dir d]`                                                                                                       | The ordered plan and its blockers, in `d/plan.json` and `d/plan.txt`; exits 1 on blockers |
  | `migrate auth [--sessions] [--dry-run]`                                                                                        | The user import (`auth import-supabase`)                                                  |
  | `migrate database [--dry-run] [--allow-gaps]`                                                                                  | App schemas with data, functions, policies and grants, in one transaction                 |
  | `migrate storage [--s3-endpoint u --s3-access-key-id k] [--replace-storage-policies \| --keep-target-policies] [--allow-gaps]` | Buckets, storage policies and files (secret in `SUPABASE_S3_SECRET_ACCESS_KEY`); resumes  |
  | `migrate validate [--json]`                                                                                                    | Compares the two; exits 1 on a difference                                                 |
  | `migrate cutover`                                                                                                              | The final delta and what to switch in the app; changes nothing                            |

  The source is `--source` or `SUPABASE_DB_URL`; the Bauta database is `--target-db`, `BAUTA_DATABASE_URL` or the local stack's.

## Users and auth

```bash
bauta users list                     # users, status, last sign-in (search: users list ada)
bauta users create ada@example.com --password '…' --confirm
bauta users invite ada@example.com   # an invitation e-mail
bauta users link ada@example.com --type recovery   # a one-time link (treat it like a password)
bauta users ban ada@example.com --hours 24
bauta users unban ada@example.com
bauta users delete ada@example.com --yes
bauta auth status                    # how sign-in is configured
```

A user is named by e-mail or id. With `--remote`, these need a token with `users:read` / `users:write` (`auth status`: `project:read`). Auth itself is configured with environment variables ([configuration.md](configuration.md#auth)).

## Edge Functions

```bash
bauta functions new send-email
bauta functions deploy               # all, or: deploy send-email
bauta functions invoke send-email --data '{"to":"ada@example.com"}'
bauta functions logs send-email
bauta functions list
```

- **`function.json`** holds the function's settings: `verify_jwt`, `timeout_ms`, `memory_mb`, `allowed_hosts`, `service_key`, `warm_instances` (see [functions.md](functions.md)).
- **`invoke`** calls the function the way an app would: with the anon key, or a user's JWT via `--jwt`. Admin credentials are never sent to function code.
- **One file per function:** a function is `index.ts`. It may import from URLs (`npm:`, `jsr:`, `https://`), but not from other local files.
- **`deno.lock`** next to `index.ts` pins its dependencies: the deploy fails if a registry serves different code. Without one, the server records a lockfile at deploy.
- **`tests.json`** holds request-level tests (`[{name, method, path, headers, body, expect: {status, body_includes, json}}]`). `deploy` saves them; they run in the real sandbox.

```bash
bauta functions test send-email                   # tests.json, or the saved tests, against production
bauta functions deploy send-email --as-preview    # new code beside production; prints the preview id
bauta functions test send-email --preview <id>
bauta functions promote send-email <id>           # runs the tests first; refuses if any fail
```

Secrets for functions:

```bash
bauta secrets set STRIPE_KEY=sk_live_… RESEND_KEY=re_…
bauta secrets set --env-file .env.production
bauta secrets list                   # names only; values are never shown
bauta secrets unset RESEND_KEY
```

## Storage

Paths in storage are written `ss:///bucket/path` (as in the Supabase CLI). Add `--remote` to act on the linked project.

| Command                                         | What it does                                                                       |
| ----------------------------------------------- | ---------------------------------------------------------------------------------- |
| `storage buckets`                               | List buckets                                                                       |
| `storage bucket create <name> [--public]`       | Create a bucket (other settings: Studio or the API)                                |
| `storage bucket delete <name>`                  | Delete an empty bucket                                                             |
| `storage ls ss:///bucket[/folder] [-r]`         | List a folder (`-r`: everything below it)                                          |
| `storage cp <file> ss:///bucket/folder/`        | Upload; files of 6 MB and more use resumable uploads and retry interrupted chunks  |
| `storage cp -r <folder> ss:///bucket/prefix`    | Upload a folder                                                                    |
| `storage cp ss:///bucket/path <file or folder>` | Download (`-r` for a whole folder)                                                 |
| `storage rm ss:///bucket/path...`               | Delete files (reports those not deleted: missing, not allowed, or under retention) |

An existing file is only replaced with `--upsert`.

## Working with a server

Sign in from the terminal:

```bash
bauta login https://api.example.com
```

It shows a code and a Studio link. Open it, check the code, choose what the CLI may do (never more than your role) and how long the token lasts, and approve. The CLI receives an access token named after your machine, saves it and links the project if you are in one. Codes expire after 10 minutes and each token is handed over once. You can see and revoke the token in **Studio → Access**.

For scripts and CI, create an access token in **Studio → Access** with the permissions the job needs, then link:

```bash
bauta link --url https://api.example.com --token stp_pat_…
bauta whoami --remote
bauta migration up --dry-run --remote
bauta migration up --remote
bauta functions deploy --remote
```

- **Where the token lives:** in your user config folder (`~/.config/bauta/credentials.json`, readable only by you), never in the repository. `.link.json` holds only the URL. `bauta unlink` removes both.
- **Permissions:** commands need the permission of the endpoints they use. For example, `migration up` needs `sql:write`, `migration diff` needs `sql:read`, and `functions deploy` needs `functions:write`. A missing permission is named in the error.
- **In CI**, skip `link` and set `BAUTA_URL` and `BAUTA_TOKEN`:

```yaml
- run: npx bauta migration up --dry-run --remote
- run: npx bauta migration up --remote
- run: npx bauta functions deploy --remote
  env:
    BAUTA_URL: https://api.example.com
    BAUTA_TOKEN: ${{ secrets.BAUTA_TOKEN }}
```

## Operations

| Command                                                                                                                                                                           | Does                                                                                                                                                                                                                                                                                                                                                                                            |
| --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `deploy init --domain d [--email e] [--site-url u] [--pitr] [--version v] [--yes]`                                                                                                | A secure single-server deployment (PostgreSQL, Bauta, Caddy with HTTPS) in `deploy/`. See [deployment.md](deployment.md).                                                                                                                                                                                                                                                                       |
| `deploy add-project <name> --domain d [--site-url u] [--email e] [--memory 1g] [--db-memory 1g] [--pitr] [--dir deploy]`                                                          | Another project on the same server: its own PostgreSQL, Bauta, secrets and backups, behind the shared Caddy. See [several projects on one server](deployment.md#several-projects-on-one-server).                                                                                                                                                                                                |
| `deploy add-standby [--dir deploy] [--primary-ip a --standby-ip b]`                                                                                                               | A standby database Bauta can fail over to, on the same server or a second one. See [failover](database.md#failover).                                                                                                                                                                                                                                                                            |
| `deploy add-app-server --app-ip a [--primary-ip b] [--port 8000] [--dir deploy]`                                                                                                  | Another server running Bauta on the same database, behind this server's Caddy. Needs files in a bucket. See [a second app server](deployment.md#a-second-app-server).                                                                                                                                                                                                                           |
| `deploy projects [--dir deploy]`                                                                                                                                                  | The projects in a deployment, with their domains, versions and memory limits.                                                                                                                                                                                                                                                                                                                   |
| `gates [--remote] [--json] [--accept id,…] [--strict]`                                                                                                                            | Deployment security gates: whether the installation is ready for production, as text or a stable JSON document. Exit code 1 when a gate fails (`--strict`: when any gate is not pass). See [deployment security gates](security.md#deployment-security-gates).                                                                                                                                  |
| `doctor [--remote]` / `doctor --env-file f`                                                                                                                                       | Diagnose an installation, or check settings offline                                                                                                                                                                                                                                                                                                                                             |
| `upgrade --to X.Y.Z [--dir deploy] [--force]`                                                                                                                                     | Backup, rehearsal on a copy, switch, automatic rollback                                                                                                                                                                                                                                                                                                                                         |
| `upgrade --rollback [--restore-data]`                                                                                                                                             | Undo the last upgrade                                                                                                                                                                                                                                                                                                                                                                           |
| `audit verify [--anchor id:hash] [--archives] [--json]`                                                                                                                           | Recompute the audit log's hash chain and name the first entry that was changed or removed; with `--anchor`, also check an id and hash kept elsewhere; with `--archives`, also check each archive file of pruned entries. Prints the newest entry as an anchor. Exits with `1` if the chain is broken. Needs `audit:read`. See [tamper-evident audit log](security.md#tamper-evident-audit-log). |
| `audit verify --export <file> [--public-key key] [--anchor id:hash] [--json]`                                                                                                     | Check an audit log export or archive offline: every entry's hash, the links in a contiguous range, the signed proof. Pin the installation's key from `GET /sentinel/v1/audit-log/signing-key` with `--public-key`. Exits with `1` if anything doesn't fit. See [verifying an export](security.md#verifying-an-export).                                                                          |
| `opalava connect <url> <enrollment-token> [--name n]` · `opalava status [--json]` · `opalava confirm [<keyId> <fingerprint>]` · `opalava rotate-key` · `opalava disconnect --yes` | Connect this project to OPALAVA and show both key fingerprints; confirm each OPALAVA key after comparing its fingerprint with OPALAVA's screen (no decision is applied before); the connection's state; replace Bauta's key; disconnect and lift every restriction OPALAVA caused. Owners (`security:read` for `status`). See [OPALAVA connector](security.md#opalava-connector).               |
| Command                                                                                                                                                                           | Does                                                                                                                                                                                                                                                                                                                                                                                            |
| --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------               |
| `deploy init --domain d [--email e] [--site-url u] [--pitr] [--version v] [--yes]`                                                                                                | A secure single-server deployment (PostgreSQL, Bauta, Caddy with HTTPS) in `deploy/`. See [deployment.md](deployment.md).                                                                                                                                                                                                                                                                       |
| `deploy add-project <name> --domain d [--site-url u] [--email e] [--memory 1g] [--db-memory 1g] [--pitr] [--dir deploy]`                                                          | Another project on the same server: its own PostgreSQL, Bauta, secrets and backups, behind the shared Caddy. See [several projects on one server](deployment.md#several-projects-on-one-server).                                                                                                                                                                                                |
| `deploy add-standby [--dir deploy] [--primary-ip a --standby-ip b]`                                                                                                               | A standby database Bauta can fail over to, on the same server or a second one. See [failover](database.md#failover).                                                                                                                                                                                                                                                                            |
| `deploy add-app-server --app-ip a [--primary-ip b] [--port 8000] [--dir deploy]`                                                                                                  | Another server running Bauta on the same database, behind this server's Caddy. Needs files in a bucket. See [a second app server](deployment.md#a-second-app-server).                                                                                                                                                                                                                           |
| `deploy projects [--dir deploy]`                                                                                                                                                  | The projects in a deployment, with their domains, versions and memory limits.                                                                                                                                                                                                                                                                                                                   |
| `gates [--remote] [--json] [--accept id,…] [--strict]`                                                                                                                            | Deployment security gates: whether the installation is ready for production, as text or a stable JSON document. Exit code 1 when a gate fails (`--strict`: when any gate is not pass). See [deployment security gates](security.md#deployment-security-gates).                                                                                                                                  |
| `doctor [--remote]` / `doctor --env-file f`                                                                                                                                       | Diagnose an installation, or check settings offline                                                                                                                                                                                                                                                                                                                                             |
| `upgrade --to X.Y.Z [--dir deploy] [--force]`                                                                                                                                     | Backup, rehearsal on a copy, switch, automatic rollback                                                                                                                                                                                                                                                                                                                                         |
| `upgrade --rollback [--restore-data]`                                                                                                                                             | Undo the last upgrade                                                                                                                                                                                                                                                                                                                                                                           |
| `evidence export [--remote] [--from d] [--to d] [--out f] [--json]` · `evidence verify <pack> [--fingerprint hex] [--json]`                                                       | Generate a signed compliance evidence pack for a period (default: the last 90 days) and save it, verified; check a pack offline: the signature, the key's fingerprint and every file. `verify` exits with `1` and names each problem. Owners and admins. See [compliance evidence](compliance.md).                                                                                              |
| `opalava connect <url> <enrollment-token> [--name n]` · `opalava status [--json]` · `opalava confirm [<keyId> <fingerprint>]` · `opalava rotate-key` · `opalava disconnect --yes` | Connect this project to OPALAVA and show both key fingerprints; confirm each OPALAVA key after comparing its fingerprint with OPALAVA's screen (no decision is applied before); the connection's state; replace Bauta's key; disconnect and lift every restriction OPALAVA caused. Owners (`security:read` for `status`). See [OPALAVA connector](security.md#opalava-connector).               |

## Other commands

| Command                               | Does                                                      |
| ------------------------------------- | --------------------------------------------------------- |
| `types [--out src/database.types.ts]` | TypeScript types for your tables and functions            |
| `keys`                                | The local anon and service keys, as environment variables |
| `version`, `help`                     |                                                           |

Exit codes: `0` success, `1` failure (or drift, or problems in `migration list`), `2` usage error.
