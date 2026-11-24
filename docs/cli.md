# The `stopalava` CLI

Develop a Stopalava project on your machine, keep its schema in migrations, and deploy to a server, from one command.

```bash
npx stopalava init        # or, in this repository: npm run cli -- init
npx stopalava start
```

## A project

`stopalava init` creates a `stopalava/` folder in your repository:

| Path                          | What                                                                 | Committed |
| ----------------------------- | -------------------------------------------------------------------- | --------- |
| `stopalava/config.json`       | Project name and local ports (API `54321`, database `54322`)         | yes       |
| `stopalava/migrations/`       | `NNNN_description.sql`, applied in order, once each                  | yes       |
| `stopalava/functions/<name>/` | `index.ts` (a Deno function) and `function.json` (its settings)      | yes       |
| `stopalava/seed.sql`          | Development data                                                     | yes       |
| `stopalava/.env`              | Local secrets (JWT secret, database password) and any server setting | **no**    |
| `stopalava/.data/`            | Local stored files and backups                                       | no        |
| `stopalava/.link.json`        | The linked remote project's URL                                      | no        |

`stopalava/.gitignore` keeps the private files out of git.

## Local development

```bash
stopalava start
```

1. **Starts PostgreSQL** (`postgres:17-alpine`) in Docker, with its data in a Docker volume. To use your own PostgreSQL instead, put `DATABASE_URL=…` in `stopalava/.env`; no Docker is needed then.
2. **Starts Stopalava** on `http://localhost:54321` with Studio at `/studio`, and applies your migrations. Any setting in `stopalava/.env` (`SMTP_URL`, `AUTH_GITHUB_CLIENT_ID`…) is passed on.
3. **Loads `seed.sql`** the first time the database starts.
4. **Deploys every function**, then **redeploys a function whenever you save it**.
5. **Prints the URLs, the anon key and the service key.** `stopalava keys` prints them again.

`Ctrl-C` stops the server; the database keeps running for a fast restart. `stopalava stop` stops it, and `stopalava stop --delete-data` deletes it. `stopalava status` shows what's running.

| Command    | Does                                                                                                                                                 |
| ---------- | ---------------------------------------------------------------------------------------------------------------------------------------------------- |
| `db reset` | Recreates the local database, applies every migration, and loads `seed.sql`. Stop the stack first. Refuses on a non-local database unless `--force`. |
| `db seed`  | Runs `seed.sql` again                                                                                                                                |
| `db url`   | Prints the local database URL                                                                                                                        |

## Migrations

```bash
stopalava migration new add_profiles     # creates stopalava/migrations/0002_add_profiles.sql
stopalava migration list                 # applied / pending / changed
stopalava migration up --dry-run         # prove they apply, then roll back
stopalava migration up                   # apply
stopalava migration diff                 # drift: what the database has that the migrations don't
stopalava migration drift                # the same drift, as changes with their risk
stopalava migration pull add_status      # write changes made in Studio/SQL as a migration (+ .down.sql)
stopalava migration generate add_status  # write a migration from stopalava/schema/*.sql (declarative)
stopalava migration down --yes           # roll back the last migration with its .down.sql
stopalava schema diff [--declared]       # changes from your migrations to the database (or stopalava/schema)
stopalava schema export --format mermaid --out schema.mmd   # markdown, mermaid, dbml or json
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
  - `generate <description>` does the same from `stopalava/schema/*.sql`: you describe the schema you want, and the command writes the migration that gets there.

  Review generated migrations before applying them. The CLI prints the risky changes.

- **Down migrations:** `NNNN_name.down.sql` undoes `NNNN_name.sql`. It is sent and stored when the migration is applied. `migration down --yes` rolls back the last applied migration with it, in one transaction.
- **Dangerous migrations:** `migration up` refuses a pending migration that drops data, disables row level security or adds an unsafe `SECURITY DEFINER` function, and tells you why. Use `--allow-danger` once you have reviewed it.
- **`-- stopalava:no-transaction`** as the first line runs a migration statement by statement, outside a transaction. Use it for `CREATE INDEX CONCURRENTLY`. See [database.md](database.md#statements-that-cant-run-in-a-transaction).

## Branches

```bash
stopalava branch create feature-x [--with-data] [--hours 72]   # a copy of the database (schema; data optional)
stopalava branch list
stopalava branch diff feature-x            # changes on the branch, on main meanwhile, conflicts
stopalava branch merge feature-x add_tags  # apply to main as a migration; writes stopalava/migrations/NNNN_add_tags.sql
stopalava branch delete feature-x --yes
```

See [database.md](database.md#branches).

## Templates, CI and moving from Supabase

```bash
stopalava templates                                   # project templates and framework starters
stopalava init my-app --template team --framework nextjs
stopalava ci github --preview-branches               # .github/workflows/stopalava.yml
stopalava ci gitlab                                   # .gitlab-ci.yml
stopalava compat ../my-supabase-app                   # which Supabase features it uses, and how each works here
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

  They read `STOPALAVA_URL` and `STOPALAVA_TOKEN` from CI secrets.

- **`compat`** exits with 1 when the project uses something Stopalava doesn't support, so it can gate a migration plan.

## Users and auth

```bash
stopalava users list                     # users, status, last sign-in (search: users list ada)
stopalava users create ada@example.com --password '…' --confirm
stopalava users invite ada@example.com   # an invitation e-mail
stopalava users link ada@example.com --type recovery   # a one-time link (treat it like a password)
stopalava users ban ada@example.com --hours 24
stopalava users unban ada@example.com
stopalava users delete ada@example.com --yes
stopalava auth status                    # how sign-in is configured
```

A user is named by e-mail or id. With `--remote`, these need a token with `users:read` / `users:write` (`auth status`: `project:read`). Auth itself is configured with environment variables ([configuration.md](configuration.md#auth)).

## Edge Functions

```bash
stopalava functions new send-email
stopalava functions deploy               # all, or: deploy send-email
stopalava functions invoke send-email --data '{"to":"ada@example.com"}'
stopalava functions logs send-email
stopalava functions list
```

- **`function.json`** holds the function's settings: `verify_jwt`, `timeout_ms`, `memory_mb`, `allowed_hosts`, `service_key`, `warm_instances` (see [functions.md](functions.md)).
- **`invoke`** calls the function the way an app would: with the anon key, or a user's JWT via `--jwt`. Admin credentials are never sent to function code.
- **One file per function:** a function is `index.ts`. It may import from URLs (`npm:`, `jsr:`, `https://`), but not from other local files.
- **`deno.lock`** next to `index.ts` pins its dependencies: the deploy fails if a registry serves different code. Without one, the server records a lockfile at deploy.
- **`tests.json`** holds request-level tests (`[{name, method, path, headers, body, expect: {status, body_includes, json}}]`). `deploy` saves them; they run in the real sandbox.

```bash
stopalava functions test send-email                   # tests.json, or the saved tests, against production
stopalava functions deploy send-email --as-preview    # new code beside production; prints the preview id
stopalava functions test send-email --preview <id>
stopalava functions promote send-email <id>           # runs the tests first; refuses if any fail
```

Secrets for functions:

```bash
stopalava secrets set STRIPE_KEY=sk_live_… RESEND_KEY=re_…
stopalava secrets set --env-file .env.production
stopalava secrets list                   # names only; values are never shown
stopalava secrets unset RESEND_KEY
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

Create an access token in **Studio → Access** with the permissions the job needs, then link:

```bash
stopalava link --url https://api.example.com --token stp_pat_…
stopalava whoami --remote
stopalava migration up --dry-run --remote
stopalava migration up --remote
stopalava functions deploy --remote
```

- **Where the token lives:** in your user config folder (`~/.config/stopalava/credentials.json`, readable only by you), never in the repository. `.link.json` holds only the URL. `stopalava unlink` removes both.
- **Permissions:** commands need the permission of the endpoints they use. For example, `migration up` needs `sql:write`, `migration diff` needs `sql:read`, and `functions deploy` needs `functions:write`. A missing permission is named in the error.
- **In CI**, skip `link` and set `STOPALAVA_URL` and `STOPALAVA_TOKEN`:

```yaml
- run: npx stopalava migration up --dry-run --remote
- run: npx stopalava migration up --remote
- run: npx stopalava functions deploy --remote
  env:
    STOPALAVA_URL: https://api.example.com
    STOPALAVA_TOKEN: ${{ secrets.STOPALAVA_TOKEN }}
```

## Operations

| Command                                                                            | Does                                                                                                                          |
| ---------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------- |
| `deploy init --domain d [--email e] [--site-url u] [--pitr] [--version v] [--yes]` | A secure single-server deployment (PostgreSQL, Stopalava, Caddy with HTTPS) in `deploy/`. See [deployment.md](deployment.md). |
| `doctor [--remote]` / `doctor --env-file f`                                        | Diagnose an installation, or check settings offline                                                                           |
| `upgrade --to X.Y.Z [--dir deploy] [--force]`                                      | Backup, rehearsal on a copy, switch, automatic rollback                                                                       |
| `upgrade --rollback [--restore-data]`                                              | Undo the last upgrade                                                                                                         |

## Other commands

| Command                               | Does                                                      |
| ------------------------------------- | --------------------------------------------------------- |
| `types [--out src/database.types.ts]` | TypeScript types for your tables and functions            |
| `keys`                                | The local anon and service keys, as environment variables |
| `version`, `help`                     |                                                           |

Exit codes: `0` success, `1` failure (or drift, or problems in `migration list`), `2` usage error.
