# Database tools

![Every API reaches PostgreSQL as the caller, inside a transaction with the caller’s role](images/architecture/database.svg)

BautaBase's database tools let you see your schema, change it safely and keep migrations honest. You can use them in Studio (**Database** and the **SQL editor**), from the CLI (`bauta schema` and `bauta migration`) or over the admin API (`/admin/v1/database/*`). The design is in [design 08](roadmap/designs/08-database-tools.md); the source is in `src/schema/`.

## The schema as data

`GET /admin/v1/database/snapshot` describes your schema as JSON. Platform schemas (`auth`, `storage`, `realtime`, `bauta`, `sentinel`) and objects that belong to extensions are left out.

The snapshot covers:

- schemas and extensions
- enums and sequences
- tables, with their columns, constraints (including what each foreign key references), indexes, policies, triggers, row level security, comments and estimated row counts
- views and functions

Definitions in the snapshot are fully schema-qualified, so two snapshots from different databases compare reliably. The schema diff, the diagram, the exports and the migration generator are all built on it.

### Diagram, explorer and relationships

Studio → **Database → Schema** shows:

- **An entity-relationship diagram.** Referenced tables are on the left. Each foreign key is a line, and you can hover over it to see its columns. A ⚠ marks a table without row level security.
- **A table list.** Click a table to see its columns, its relationships both ways (what it references, and what references it), its indexes, policies and triggers. From there you can open it in the table editor, edit descriptions, or vacuum it.

### Descriptions

Use `PUT /admin/v1/database/comment` (or the edit buttons in Studio) to describe a schema, table, view, column, function or type:

```json
{ "kind": "column", "schema": "public", "name": "posts", "column": "title", "comment": "Shown in lists" }
```

Descriptions are stored as PostgreSQL comments (`COMMENT ON`), so they also show up in `psql \d+`, in the exports and in the generated API documentation. A `null` comment removes the description. Platform schemas are refused.

### Export

`GET /admin/v1/database/export?format=...` (Studio: the export buttons; CLI: `bauta schema export`):

| Format     | What you get                                                                                    |
| ---------- | ----------------------------------------------------------------------------------------------- |
| `markdown` | Documentation for every table: columns, keys, references, indexes, policies, RLS, and a diagram |
| `mermaid`  | An `erDiagram` that GitHub, GitLab and most Markdown viewers render                             |
| `dbml`     | For dbdiagram.io and dbdocs                                                                     |
| `json`     | The snapshot                                                                                    |

## The change risk engine

Studio runs every change through the same review: it shows the SQL, checks it, previews it, and runs it only when you say so. You can edit the SQL before running it.

**Static checks.** Use `POST /admin/v1/database/check {sql}`. Each statement gets a kind, a risk (`safe`, `caution` or `danger`) and the reasons.

Danger:

- `DELETE` or `UPDATE` without `WHERE`
- `TRUNCATE`
- dropping tables or columns
- `CASCADE`
- disabling RLS
- `SECURITY DEFINER` without a fixed `search_path`

Caution:

- type changes and `SET NOT NULL` (both rewrite the table or scan it under lock)
- `CREATE INDEX` without `CONCURRENTLY`
- foreign keys added without `NOT VALID`
- grants to API roles
- dropped policies

The checks also note statements that can't run inside a transaction.

**Typed changes.** `POST /admin/v1/database/ddl {operations, apply, lock_timeout_ms}` takes schema changes as operations instead of SQL text, for the CLI, MCP clients and platforms: `create_table`, `drop_table`, `rename_table`, `add_column`, `drop_column`, `rename_column`, `alter_column` (type with `using`, `nullable`, `default`), `create_index`, `drop_index`, `enable_rls` and `disable_rls`. For example:

```json
{
  "apply": true,
  "operations": [
    {
      "op": "create_table",
      "table": "books",
      "columns": [
        { "name": "id", "type": "int8", "primary_key": true },
        { "name": "author_id", "type": "int8", "references": { "table": "authors", "on_delete": "cascade" } },
        { "name": "title", "type": "text", "nullable": false, "default": "'untitled'" }
      ]
    },
    { "op": "create_index", "table": "books", "columns": ["author_id"] }
  ]
}
```

Every name is quoted, types must look like a type name (`numeric(10, 2)`, `text[]`), and a default or `using` must be one expression without comments. A new table gets row level security unless `rls: false`. Indexes are built and dropped `CONCURRENTLY` unless `concurrently: false`. Without `apply`, the answer is the SQL with the checks above and its risk. With `apply`, the operations run in order: consecutive statements share one transaction with a lock timeout (default 5 seconds, so a held lock fails the change with `409 lock_timeout` instead of queueing writes behind it), and each concurrent index statement runs on its own between them. If a statement fails, the answer says how many were applied (none, unless a concurrent index statement came before it), and the API's schema cache reloads with whatever was applied. Needs `sql:owner`; audited as `database.ddl`.

**Previews.** `POST /admin/v1/database/preview {sql, mode}` runs the SQL and reports what it _would_ do:

- **the schema changes**, with their risk
- **the rows each statement touched**
- **the locks it took**
- **the first error**, if any

Nothing is kept:

- `mode: "scratch"` (the default) copies your schema into a throwaway database (`pg_dump --schema-only | psql`) and runs the SQL there. Your database takes no locks at all. This needs `pg_dump` and `psql` (`PG_BIN_DIR`) and a role with `CREATEDB`. If those are missing, Studio falls back to the static check.
- `mode: "live"` runs the SQL on your database inside a transaction that is rolled back. It uses `lock_timeout` (2s by default, so it gives up rather than queue behind traffic) and `statement_timeout` (10s). This mode shows real row counts.

**The SQL editor** checks a query before it runs (unless _Read-only_ is on). If a statement is destructive or table-wide, you must confirm it first. Its **Templates & quickstarts** gallery marks a template this database server can't run (an extension it doesn't have, such as `http` and `pg_tle` for dbdev, `pg_stat_statements` missing from `shared_preload_libraries`, or a newer PostgreSQL, such as 15 for a `security_invoker` view) and won't open it; `GET /admin/v1/database/extensions` lists `shared_preload_libraries` for this.

## Migrations

Migrations live in `bauta/migrations/NNNN_description.sql`. Each one is applied once, in its own transaction, and recorded with a checksum. Editing a migration that has already been applied is refused. See [cli.md](cli.md).

### Down migrations and rollback

A down migration is a file next to its migration, named `NNNN_description.down.sql`. It is stored when the migration is applied.

- **CLI:** `bauta migration down --yes`
- **Studio:** Database → Migrations → _Roll back_
- **API:** `POST /admin/v1/migrations/rollback {name, confirm}`

Each of these rolls back **the last applied** migration. The down SQL runs in one transaction together with removing the migration's record, so if it fails, nothing changes. Only the newest migration can be rolled back, so roll back newer ones first.

### Dangerous migrations

Before applying, every pending migration is checked. If one is `danger` (it drops data, disables RLS, or adds an unsafe `SECURITY DEFINER`), the request is refused with `409 migration_dangerous` unless you pass `allow_danger: true` (CLI: `migration up --allow-danger`). The response's `pending` field lists each pending migration with its risk and warnings.

### Statements that can't run in a transaction

`CREATE INDEX CONCURRENTLY`, for example, can't run inside a transaction. Start such a migration with:

```sql
-- bauta:no-transaction
CREATE INDEX CONCURRENTLY IF NOT EXISTS orders_customer_idx ON public.orders (customer_id);
```

Its statements run one by one, and the migration is recorded once all of them succeed. Write them so they can run twice (`IF NOT EXISTS`). If a statement fails, the error names it, and the statements before it stay applied. A failed `CREATE INDEX CONCURRENTLY` leaves an `INVALID` index behind; drop it before running the migration again. A dry run (`migration up --dry-run`) lists such migrations as not tried.

### History

Studio → Database → Migrations and `GET /admin/v1/migrations` show, for each applied migration:

- its source and checksum
- when it was applied, by whom, and how long it took
- whether it has a down migration

### Drift, pull and declarative schemas

- **`bauta migration diff`** compares the database with what your migrations produce, line by line.
- **`bauta migration drift`** (or `schema diff`) does the same as structured changes, each with its risk. It applies your migrations to a scratch database on the local server, takes snapshots of both, and diffs them.
- **`bauta migration pull <description>`** writes the drift as a new migration, together with its down migration when every change can be undone. Use it after changing the schema in Studio or the SQL editor. The pulled migration is recorded as applied on the database it came from, without running there, since its changes are already in place (the API's `record_only`). Apply pending migrations before pulling; otherwise `pull` refuses, because the pulled migration would undo them.
- **`bauta migration generate <description>`** works declaratively:
  1. Describe the schema you want in `bauta/schema/*.sql` (plain `CREATE TABLE ...`, run in name order on an empty database).
  2. The command writes the migration from your current migrations to that schema.

  `schema diff --declared` shows the changes without writing anything.

Generated migrations come in dependency order:

1. extensions and schemas
2. types
3. drops of the things that depend on changing columns
4. tables and columns
5. functions
6. foreign keys, RLS, policies, triggers and views
7. drops
8. comments

Dropped data can't be restored, so a migration that drops a column or table has no down migration. The CLI prints the risky changes so you can review them.

## Object managers

Studio → Database has a tab for each kind of object. Every change goes through the review described above.

| Tab          | Shows                                                                                                                             | Changes                                                                                                                     |
| ------------ | --------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------- |
| Functions    | Arguments, return type, language, volatility, definition; `SECURITY DEFINER` without a `search_path`; whether `anon` can run it   | Create (definer functions get `SET search_path = ''` and are revoked from `anon`), edit, drop                               |
| Triggers     | Table, timing, events, level, function, enabled                                                                                   | Create (from a `returns trigger` function; `UPDATE OF` columns and a `WHEN` condition), enable/disable, drop                |
| Indexes      | Definition, size, scans (unused indexes flagged), invalid indexes                                                                 | Create (concurrently by default; unique, partial, method), drop concurrently                                                |
| Views        | Definition, materialized, whether it respects the caller's RLS (`security_invoker`)                                               | Create, edit, refresh (materialized), drop                                                                                  |
| Types        | Enums with their values, domains, composite and range types, how many columns use each                                            | Create enums, add, rename and remove values (the type is rebuilt), drop                                                     |
| Extensions   | Installed and available, version, update available, schema, whether you can install it (trusted or superuser)                     | Enable (relocatable ones into `extensions`), update, disable                                                                |
| Roles        | Login, superuser, bypasses RLS, memberships; per role: schema, table and function privileges, with RLS-off warnings for API roles | New role, edit attributes, rename, new password, drop (what it owns goes to another role), grant, revoke, column privileges |
| Publications | Tables and operations                                                                                                             | Create, add or remove tables, change which operations are sent, drop                                                        |

A new publication's SQL comes from `POST /admin/v1/database/publications/sql {name, tables, publish, all_tables}`, which Studio shows for review before it runs: a table name without a schema is in `public`, a name that matches no table (or an unknown operation in `publish`) is refused rather than dropped, and every table needs `all_tables: true`.

## Policies, settings, cron and replication

- **Policies** (`GET /admin/v1/database/policies?schema=&q=`; Database → Policies): every row level security policy in every schema, grouped by table with the table's RLS state; tables readable through the API without RLS are listed at the top. Search covers table and policy names and the expressions.
  - _New policy_ starts from a template: anyone can read, signed-in users can read, users read, insert, update or delete their own rows, team members (a `team_id` claim), require MFA (restrictive) or not anonymous (restrictive).
  - _Edit_ uses `ALTER POLICY`; changing the command or permissive/restrictive replaces the policy in one go.
  - _Test as a role_ runs a statement as `anon`, `authenticated` (optionally as a user id) or `service_role` in a rolled-back transaction (`POST /admin/v1/database/policies/test`).
- **Event triggers** (`GET /admin/v1/database/event-triggers`): list, create (`ddl_command_start`, `ddl_command_end`, `sql_drop`, `table_rewrite`, optionally for some commands only), enable, disable, drop, and a template for the trigger function. Creating one needs a superuser.
- **Column privileges** (`GET /admin/v1/database/column-privileges?schema=&table=`; Roles → Column privileges): what `anon`, `authenticated` and `service_role` may read, insert and update per column, with grant and revoke by column.
- **Settings** (`GET`/`PUT /admin/v1/database/settings`; Database → Settings): `statement_timeout`, `lock_timeout`, `idle_in_transaction_session_timeout`, `idle_session_timeout`, `work_mem`, `maintenance_work_mem`, `temp_file_limit`, `effective_cache_size`, `random_page_cost`, `default_statistics_target`, `jit`, `TimeZone`, `DateStyle`, `default_transaction_isolation`, `search_path` and statement logging, for the whole database or for one role (for example a shorter timeout for `anon`). Values are checked by PostgreSQL first and apply to new connections. The page also shows the server (version, connections, shared buffers), BautaBase's connection pool, connection encryption and network restrictions.
- **Role passwords** (`POST /admin/v1/database/roles/{name}/password`): a new password for a login role, generated unless one is given and shown once. It is sent to PostgreSQL as a SCRAM-SHA-256 verifier, so it never appears in clear text in statements or logs. The role BautaBase connects as is refused: its password is in `DATABASE_URL`, which must change with it.
- **Query performance** (`GET /admin/v1/database/query-performance?sort=total|mean|max|calls|rows`): statements from `pg_stat_statements` with calls, total, mean and max time, rows, share of all time and cache hits, linking to Explain; the index and table cache hit rates; indexes by how little they are used. _Reset statistics_ calls `pg_stat_statements_reset()`. Without the extension the page says what is missing (it must be in `shared_preload_libraries`).
- **Cron** (`/admin/v1/database/cron`; Database → Cron): SQL run on a schedule (five-field cron in UTC, or `@hourly`, `@daily`...). Each run is one transaction with the job's timeout (1–3600 s, default 60). Any number of servers can run jobs; each occurrence is claimed by one (`FOR UPDATE SKIP LOCKED`). _Run now_, enable or disable, edit, delete; the newest 200 runs of each job are kept with their status, duration and result or error (`GET .../cron/{id}/runs`). `SQL_CRON_ENABLED=false` stops a server from running them. A failed run is tried again with `max_retries` (0–10, default 0) and `retry_backoff_sec` (default 30, doubling, at most a day); the next occurrence replaces a retry still waiting. In the job's SQL, `current_setting('bauta.cron_attempt')` is the attempt and `current_setting('bauta.cron_idempotency_key')` is `<job id>:<scheduled time>`, the same for every attempt of one occurrence. A failed attempt's transaction is rolled back, so only side effects outside the database (such as `dblink` or `pg_net`) need the key.
- **Replication** (`GET /admin/v1/database/replication`): the WAL level, replication slots (inactive ones keep WAL; drop them), streaming replicas and subscribers with their lag, subscriptions, and **large objects** (`GET /admin/v1/database/large-objects`) with their count, size and owners.

## Read replicas

A read replica is a PostgreSQL standby of this database, kept up to date by streaming replication. Register one under **Database → Read replicas** (or `POST /admin/v1/replicas`) and BautaBase sends REST reads (`GET` and `HEAD` on tables and views) to it while it keeps up, taking that load off the primary. BautaBase doesn't create the standby: make one with `pg_basebackup -R` (or your provider's replica feature), start it, then add it here.

Before saving, BautaBase connects and checks that it really is a standby of this database: a database that accepts writes, or a standby of a different cluster, is refused. Its password is sealed with the server's key and never shown again.

**Health.** Every server checks every replica every 5 seconds. A replica that has replayed everything the primary has written is 0 seconds behind; otherwise it is as far behind as its last replayed commit. It serves reads while it is a standby of this database and no further behind than its limit (10 seconds by default, `max_lag_seconds`). When it lags, can't be reached, or was promoted, reads go back to the primary on their own, and return once it recovers.

**Routing.** When replicas are registered, REST reads (table and view `GET`s, and function calls with `GET`, which are read only) and GraphQL queries go to the replicas; writes, function calls with `POST` and GraphQL mutations stay on the primary. Every answer that could have come from a replica says where it came from in `x-bauta-served-by` (`replica:<name>` or `primary`). Reads are spread at random over the healthy replicas.

- Writes, RPC calls, GraphQL, Realtime and Studio always use the primary.
- A client that must see what it just wrote sends `x-bauta-read-from: primary`.
- A read that fails on a replica for a reason the primary wouldn't have is run again on the primary: a lost connection, a query cancelled by a conflict with recovery, or a view that writes (which a standby refuses). Other errors, such as a bad filter, are returned as they are.
- A replica can be kept registered but out of rotation (`serve_reads: false`), for maintenance.

Row level security, `auth.uid()` and the API roles work the same on a replica: it holds the same schema, roles and policies, because it is a copy of the whole cluster.

| Endpoint                              | Does                                                                                                                       |
| ------------------------------------- | -------------------------------------------------------------------------------------------------------------------------- |
| `GET /admin/v1/replicas`              | Each replica: status, lag in seconds and WAL bytes, reads served, limit.                                                   |
| `POST /admin/v1/replicas`             | Register one: `name`, `host`, `port`, `dbname`, `user`, `password`, `sslmode`, `region`, `max_lag_seconds`, `serve_reads`. |
| `PATCH /admin/v1/replicas/:name`      | Change any of those; a new address or password is checked first.                                                           |
| `POST /admin/v1/replicas/:name/check` | Check it now.                                                                                                              |
| `DELETE /admin/v1/replicas/:name`     | Stop using it. The standby keeps running.                                                                                  |

Reading needs `project:read`; changes need `sql:owner` and are recorded in the audit log. `READ_REPLICAS_ENABLED=false` turns checks and routing off on a server.

## Failover

A standby is a streaming copy of the database. With one, losing the primary database server doesn't lose the project: a standby takes over and BautaBase moves to it.

**Set it up.** On a server made with `bauta deploy init` (or a project folder from `add-project`):

```bash
npx bauta deploy add-standby                                            # on the same server
npx bauta deploy add-standby --primary-ip 10.0.0.2 --standby-ip 10.0.0.3  # on a second server
```

It adds `db-standby` (the same `postgres:17-alpine` image as the database), the scripts in `standby/`, a replication password in `.env`, and `DATABASE_FAILOVER_HOSTS` in `bauta.env`; the command prints the steps to run. A standby on the same server covers the database container or its volume failing; one on a second server, over a private network, also covers losing the whole first server. The database is then published only on the private address, never on a public one. Elsewhere, set `DATABASE_FAILOVER_HOSTS` to your standbys yourself: `host:port`, the same user, password and database as `DATABASE_URL`. BautaBase's role needs `pg_read_all_stats` and `EXECUTE` on `pg_promote(boolean, integer)`; `deploy init` grants both on new deployments, and `standby/prepare-primary.sh` grants them on older ones.

**Which server is the primary** is decided by PostgreSQL, not by a setting: a promoted standby starts a new _timeline_, so the primary is the read-write server on the newest timeline. Every BautaBase server applies this rule at start-up and every few seconds (`DATABASE_FAILOVER_INTERVAL`). So all of them follow a failover made by any one of them, a restart with the old `DATABASE_URL` still finds the new primary, and an old primary that comes back is never used again. BautaBase refuses to start:

- when two servers are primaries on the same timeline (two standbys promoted separately, so their data has diverged);
- when the servers are copies of different databases;
- when the only primary it can reach is older than one it has already used, which would lose the writes made since. It keeps the newest primary it used in `DATABASE_FAILOVER_STATE_FILE`.

**Under Database → Failover** (or `GET /admin/v1/database/failover`) you see each server's state, timeline and how far behind the primary it is, the history of failovers, and, with automatic failover on, whether each standby could be promoted on its own and why not. The health score fails when no standby is following the primary.

| Action                                        | When                                                                        | What happens                                                                                                                                                                                                                                                                                                          |
| --------------------------------------------- | --------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Switch over**                               | The primary is up: maintenance, moving servers                              | The databases BautaBase owns become read-only and their sessions end. Once the standby has replayed the primary's last write, it is promoted. **Nothing committed is lost**; requests in flight during those seconds may fail. If the standby doesn't catch up within 30 seconds, the primary is made writable again. |
| **Promote**                                   | The primary is down                                                         | The standby takes over as it is. Writes it hadn't received are lost: at most how far behind it was, which the page shows.                                                                                                                                                                                             |
| **Automatic** (`DATABASE_FAILOVER_AUTO=true`) | The primary has been unreachable for `DATABASE_FAILOVER_AFTER` seconds (30) | The first standby in `DATABASE_FAILOVER_HOSTS` that has **also lost the primary** is promoted, provided it was at most `DATABASE_FAILOVER_MAX_LAG` bytes behind (16 MB).                                                                                                                                              |

Both actions are `POST /admin/v1/database/failover` with `{ "target": "host:port", "mode": "switchover" or "promote", "confirm": "host:port" }`. They need the `backups:restore` permission and are written to the audit log.

**Why automatic failover waits for the standby.** A BautaBase server that only lost its own network path to the primary must not promote a standby while the primary is still taking writes: that would give two primaries. So the standby is the witness: while it still receives from the primary, the primary is up, and nothing is promoted. It is off by default; turn it on when a short outage is worse for you than the small risk of losing the last few writes.

**After a failover:**

- BautaBase, its connection pooler and Realtime use the new primary at once.
- Rebuild the old primary as a standby of the new one. It is rewound with `pg_rewind`, and its writes the new primary never received are discarded:
  ```bash
  docker compose stop db
  docker compose run --rm --no-deps -e PRIMARY_HOST=db-standby --entrypoint sh db /standby/rejoin.sh
  docker compose up -d db
  ```
  Add `-e FORCE_COPY=1` to copy the new primary from scratch instead. The scripts in `standby/` are written once, when the standby is added; after upgrading BautaBase, `npx bauta deploy add-standby --refresh-scripts` rewrites them (and those in `standby-server/standby/`, which you copy to the second server again) with the new version's, changing nothing else. Standbys added before 2026-12-25 need it on PostgreSQL images based on Debian, which have `gosu` rather than `su-exec`. Then list the old primary in `DATABASE_FAILOVER_HOSTS`, so it can take over again in turn.
- Point-in-time recovery continues from the new primary; take a backup to start a fresh recovery window. Pipelines that read changes with logical replication need to be started again, because their replication slots were on the old primary.
- BautaBase itself still runs on one server. To keep the API up when a whole server is lost, also run BautaBase on the second server, with the same `bauta.env`, behind a load balancer.

## Performance and operations

- **Size** (`GET /admin/v1/database/storage`): the database's total size, split into table data, indexes and TOAST, with the largest tables first.
- **Statistics** (`GET /admin/v1/database/statistics`): for each table, live and dead rows, the share of scans that used an index, the cache hit rate, and the last vacuum and analyze. Each table has Vacuum and Analyze buttons (`POST /admin/v1/database/maintenance {action, schema, table}`).
- **Connections** (`GET /admin/v1/database/connections`): each connection's state, wait event, which connections block it, and its current query and how long it has been running.
  - _Cancel query_ (`POST .../connections/{pid}/cancel`) stops a connection's current query.
  - _Terminate_ (`.../terminate`) closes the connection.
  - Both work on client connections only, and both are audited.
- **Explain** (`POST /admin/v1/database/explain {query, analyze, role, claims}`; Studio: Database → Explain, or _Explain_ in the SQL editor): shows the plan as a tree, with each node's share of the time (or of the cost), plus insights:
  - where most of the time goes
  - full scans of big tables, and the index that would avoid them
  - row estimates that are off by 10× or more (stale statistics)
  - sorts and hashes that spilled to disk
  - nested loops that repeat many times

  With `analyze`, the query really runs, inside a transaction that is rolled back, so writes are undone. It has a 30-second timeout.

  With `role: "anon"` or `role: "authenticated"` (and optional `claims`, such as `{"sub": "<user id>"}`), the query is planned as that API role, with its grants and row level security policies, as the API would run it; in Studio, choose _As anon_ or _As authenticated_ next to _Explain_. A table the role may not read is refused with the same permission error.

- **SQL editor results** download as CSV or JSON. In CSV files, cells that start like a formula (`=`, `+`, `-`, `@`) are prefixed with `'` so spreadsheets don't run them.

## The database advisor

Studio → **Advisors** (`GET /admin/v1/advisors?type=security|performance|health&level=error|warn|info`) lists what to improve, split into Security, Performance and Health, with error, warning and info counts. Each finding comes with the reason, why the rule matters and, where there is one, the SQL that fixes it. _Fix…_ opens that SQL in the change review. (Database → Advisor shows the same findings in one list.)

| Advisor     | Checks                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| ----------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Security    | Row level security off on tables the API roles can read; policies on a table whose RLS is off; RLS on with no policies; policies that trust `user_metadata`; write policies whose condition is always true; policies for `authenticated` that also let anonymous users through (when anonymous sign-ins are on); views over `auth.users`; views without `security_invoker`; materialized views and foreign tables in the API; `SECURITY DEFINER` functions without a fixed `search_path` or callable by `anon`/`authenticated`; functions with a mutable `search_path`; extensions in `public`; sensitive-looking columns readable with the public key; tables listed to anonymous users in GraphQL; public buckets whose files anyone can list; `reg*` column types; only one owner or admin; unencrypted database connections; leaked-password protection off; email links valid for over an hour; no MFA option; passwords shorter than 8 characters or with no required characters; tables listed in GraphQL to signed-in users; a secret API key sent from a browser in the last week (until the key is revoked); a PostgreSQL patch release behind the newest one this release of BautaBase knows, or a major version past end of life |
| Performance | `auth.uid()`/`auth.jwt()`/`current_setting()` evaluated per row in policies; several permissive policies for one role and action; slow queries (`pg_stat_statements`); unindexed foreign keys; tables read mostly by full scans; unused, duplicate and invalid indexes; dead rows; tables never analyzed; slow API routes; tables without a primary key; `json` and `timestamp` columns; sequences close to running out                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| Health      | Service health checks (alerts firing, backups, error rates); long-open transactions; autovacuum off; no `idle_in_transaction_session_timeout`; API roles without a `statement_timeout`; small `shared_buffers`; connections near `max_connections`; I/O timing off; built in, with no alert to set up: the database process down (checked every minute; Issues shows it while it lasts, from the advisor's memory since nothing can be stored, and it is kept as a resolved finding once the database answers), the database not usable (a read-only standby, `default_transaction_read_only` on, or transaction IDs near wraparound), infrastructure alerts firing (turning that rule off also keeps firing alerts out of Issues), Data API, Auth, Storage and Edge Functions failing at least 5% of requests in each of the last three 5-minute windows (the finding links to the service's error logs), slow private-channel authorization, a sharp rise in Realtime Postgres Changes, and realtime connections at 80% of the limit                                                                                                                                                                                                       |

**Rules.** Advisors → **Rules** (`GET /admin/v1/advisors/rules`, `PUT /admin/v1/advisors/rules/{kind} {enabled, level}`) lists every check. Turn off one that doesn't apply to your project, or change its level; its open findings leave the list at once. Some rules give each finding its own level from what was found (a table's size, how far over a budget, production or not): unindexed foreign keys, sequential scans, dead rows, slow routes, the connection budget and SSL not enforced. Their default is **By finding**, and choosing a fixed level, even the usual one, applies it to every finding. Changing rules needs `security:write`.

**Issues.** Operate → **Issues** (`GET /admin/v1/issues`, `security:read`) brings together everything that needs attention: advisor errors and warnings, firing alerts, Sentinel audit findings (critical to medium) and open security incidents (these two only for people with `sentinel:read`), each linking to where it is handled, plus what was resolved in the last week. Every issue has a category, filtered with `?category=security|performance|health`, and a page of its own (`GET /admin/v1/issues/{id}`, also after it was resolved) with its history: when it was first and last seen and how many times, every time an alert's rule fired, the security audits that reported a finding, and an incident's timeline.

**The autopilot** runs the advisor every `ADVISOR_INTERVAL_MINUTES` (60 by default) on one server, and remembers what it found:

- **Findings are tracked:** new ones are marked, fixed ones move to _Resolved_ at the next run, and dismissed ones stay dismissed. Use `POST /admin/v1/database/advisor/dismiss {key}` (or `/restore`) to dismiss or bring one back.
- **New warnings are logged** as `advisor.finding` events, so alert rules and log drains can pick them up.
- **Missing statistics** can be collected automatically with `ADVISOR_AUTO_ANALYZE=true`.

`POST /admin/v1/database/advisor/run` runs it now. Reading findings needs `metrics:read` (they can contain query text); running, dismissing and fixing need `sql:write`.

## The SQL editor

- **Tabs.** Each tab keeps its query in this browser, until you sign out.
- **Saved queries.** Press Ctrl/⌘ + S to save the tab's query. Saved queries live on the server (`/admin/v1/sql/snippets`):
  - **Private or shared:** a query is private, or shared with the team.
  - **Organised:** each query can have a folder, tags and a description, and the list can be searched.
  - **Favorites:** each person has their own.
  - **Editing:** anyone who can see a shared query can edit its SQL; only its owner can unshare or delete it.
  - **Links:** _Copy link_ gives `#/sql?snippet=<id>`, which opens the query for teammates.

  Saving runs nothing; running a saved query still needs the SQL permissions.

- **Schema sidebar and autocomplete.** Click a table or column to insert its name. Suggestions appear as you type, or with Ctrl + Space:
  - table names, columns and keywords;
  - after `table.` or `alias.`, the columns of that table.
- **History.** The last 100 queries run in this browser, searchable, erased at sign-out.
- **Results.** Download them as CSV or JSON, or _Chart_ a numeric column against a label column.
- **Safety.** Destructive statements need a confirmation. _Explain_ opens the query in the plan viewer.

## Notebooks

A notebook (Studio → **Notebooks**) keeps notes and SQL in one document, with each query's answer saved beside it, so an investigation, a report or a runbook reads top to bottom with its results.

- **Cells.** Text cells are Markdown; SQL cells run with **Run** (or Ctrl/⌘ + Enter), or all at once with **Run all**, which stops at the first error. Cells can be added anywhere, moved and deleted.
- **Results are kept.** Each SQL cell stores its last result (up to 500 rows per statement) or its error, and when it ran. The notebook saves itself a moment after every change.
- **Safe by default.** A SQL cell runs in a read-only transaction unless you tick _Allow writes_, which needs `sql:write` and asks for confirmation before destructive statements, like the SQL editor.
- **Private or shared.** A notebook is its owner's until shared with the team. Anyone who can see a shared notebook can edit it; only its owner can unshare or delete it. Saving refuses to overwrite a newer save made by someone else meanwhile.
- **Export.** _Markdown_ downloads the notebook with SQL in code blocks and results as tables. _Duplicate_ makes a private copy.

The API is `/admin/v1/notebooks` (list and search, create, read, save, duplicate, `…/markdown`, delete). Keeping notebooks needs `sql:read`; running a cell goes through `/admin/v1/sql` and its permissions.

## Branches

A branch is a separate database on the same server, holding a copy of the schema. You use it for feature work, previews, tests and AI agents, so experiments never touch the main database.

**Create one:**

- **Where:** `bauta branch create feature-x` (or Studio → Branches, or `POST /admin/v1/branches {name, with_data, hours}`).
- **What's copied:**
  - grants, policies and the migration history are copied with the schema;
  - with `with_data`, the app's data is copied too, but never the platform's: users, keys, sessions, audit and storage records.
  - **data masking:** columns with a masking rule are replaced in the copy before the branch can be used, so personal data stays on main. Set rules in Studio → Branches → Data masking (it suggests columns whose names look personal or secret) or with `PUT /admin/v1/branches/masking {rules: [{schema, table, column, strategy}]}`. Strategies: `null`, `redact` (`'[redacted]'`, or `{}` for JSON), `email` (`user_<hash>@example.invalid`), `phone` (`+1555` and seven digits), `hash` (MD5; short or guessable values can be found by hashing candidates, so use `null` or `redact` for those) and `zero` (numbers). `email`, `phone` and `hash` keep distinct values distinct, so unique constraints still hold. Masking runs with the tables' own triggers off, and the branch list shows what was masked. Rules are checked against main's columns when saved. If a rule can no longer be applied (for example, the column now refuses null), the branch is not created and the copy is dropped (`409 masking_failed`). Reset applies the rules again.
- **Connecting:** each branch's page shows its connection URI, a `psql` command and `.env` lines (without the password), for an ORM, psql or a second BautaBase server; `GET /admin/v1/branches/:name/connect` returns the same.
- **Requirements:** `pg_dump` and `psql` (`PG_BIN_DIR`), and a role allowed to create databases.

**Work on a branch in Studio:** pick the branch in the sidebar's branch switcher (or press _Work on this branch_ on its page). A strip above every page names the branch until you go back to main.

- **What follows the switcher:** the SQL editor, the Table editor (rows, structure and policies), the Database pages (schema, functions, triggers, indexes, views, types, policies, extensions, comments, query performance, maintenance) and migrations.
- **What stays on main:** Auth, Storage, Edge Functions, Realtime, logs, settings, SQL snippets and the audit log. Work done on a branch is audited on main, with the branch's name in the entry. A branch's own functions, secrets and settings are changed on its page.
- **Over the API:** administrators send `x-bauta-branch: <name>` with those requests (`/admin/v1/sql`, `/admin/v1/schema`, `/admin/v1/database/*`, `/admin/v1/migrations`, `/rest/v1/*`); the answer carries the same header. Anyone else naming a branch gets 403 `branch_not_allowed`, so a branch's data never reaches app users. An unknown or deleted branch gives 404 `branch_not_found`, and Studio goes back to main.
- **Database tabs on a branch:** Schema, Policies, Functions, Triggers, Indexes, Views, Types, Extensions, Roles, Publications, Size, Statistics, Query performance, Explain and Migrations follow the branch. Advisor, Replication, Read replicas, Connections, Vault, Queues, Cron and Settings stay on main, and say so above the tab.
- **Acting as a user** (Authentication → a user → Act as) keeps the branch: the Table and SQL editors run as that user on the branch's database.
- Each branch gets a small pool of its own (4 connections), opened on first use and closed when the branch is reset, synced or deleted.

**Compare and merge:**

- `bauta branch diff feature-x` lists what changed on the branch since it was created, what changed on main meanwhile, and the **conflicts**: objects changed on both sides. Identical changes on both sides are not conflicts.
- `bauta branch merge feature-x add_tags` applies the branch's changes to main as an ordinary, recorded migration, refused while there are conflicts. It writes the migration (and its `.down.sql`) into `bauta/migrations`, so the repository stays the source of truth.
- Merges that drop data need `--allow-danger`.
- After a merge, the branch keeps comparing from the merge point.

**Edge Functions, secrets and settings:** a branch carries its own copies of main's Edge Functions, function secrets and stored runtime settings, made when the branch is created or reset. Changing them on the branch never touches main:

- **Change them on the branch:** Studio's branch page has a _Functions, secrets and settings_ card, or use the API: `PUT|DELETE /admin/v1/branches/:name/functions/:fn` (the same body as a deploy to main, with the same checks and dependency lockfile), `PUT|DELETE /admin/v1/branches/:name/secrets/:secret` (`{value, description, functions}`), and `PATCH /admin/v1/branches/:name/settings {values}` (checked together, like a change on main; `null` removes a value from the branch). From the CLI: `bauta branch deploy <branch> <function> <file>` and `bauta branch secret <branch> KEY=value`.
- **Compare:** the diff lists the functions, secrets and settings created, changed or deleted on each side since the branch was made, as for the schema. For a function it says whether the source, the settings or both differ, and `GET …/functions/:fn/diff` returns main's and the branch's versions side by side. Settings that aren't secret show both values. Secret values are never shown: they are compared by fingerprint.
- **Conflicts:** an item changed differently on the branch and on main is a conflict, and blocks sync and merge like a schema conflict.
- **Merge:** after the schema migration (if any), the branch's secrets, functions and settings reach main through main's own admin API, as the person merging. Function deploys keep the branch's dependency lockfile, a new secret value becomes a new version (the old one can be restored), and settings are applied in one checked change. Everything is checked first: settings that wouldn't work on main and functions that fail to build stop the merge before anything is applied. Deleting a function or a secret counts as dangerous and needs `allow_danger`. A branch that changed only functions, secrets or settings merges without a migration name.
- **Sync and reset** bring main's functions, secrets and settings in as well.

**Keep a branch current:**

- **Sync from main** (`POST /admin/v1/branches/:name/sync`) brings what changed on main since the branch was made, or last synced, into the branch, and keeps the branch's own changes: a rebase. Changes the branch already has are skipped. It is refused, changing nothing, while an object was changed differently on both sides; undo that change on the branch (or reset it) first. Main's migration history is copied too.
- **Reset** (`POST /admin/v1/branches/:name/reset`) throws the branch's database away and copies main again, keeping its name, data choice and expiry. Everything changed on the branch is lost.

**Merge requests:** put a branch up for review before merging it (`PUT /admin/v1/branches/:name/review {title, notes}`). Studio's **Branches → Merge requests** lists them, and each branch's page shows its title and Markdown notes beside its changes, conflicts and merge migration. Merging marks the request merged; `DELETE …/review` closes it without merging; a reset closes it too.

**Expiry and limits:**

- Branches expire after `BRANCH_DEFAULT_HOURS` (72) unless created with `--hours 0`.
- Merged branches are removed a day after merging.
- `BRANCH_MAX` (10) limits how many exist at once.
- `bauta ci github --preview-branches` gives every pull request its own branch, deleted when it closes.

**Not included:** a branch is a database, not a separate BautaBase server. To run the API, and the branch's own functions, secrets and settings, against a branch, point a BautaBase instance's `DATABASE_URL` at it: it reads them from the branch's database.

## Vault

Use the vault for secrets that SQL needs, such as API keys used by functions and triggers. They're stored encrypted in `vault.secrets` (pgcrypto).

- **Reading:** `SELECT decrypted_secret FROM vault.decrypted_secrets WHERE name = 'stripe_key'` works only on BautaBase's own connections, which carry the key (`VAULT_KEY`) as a session setting. Backups, replicas and direct connections see ciphertext only.
- **Managing:** use Studio → Database → Vault, or `/admin/v1/vault`. Values are sent as parameters, so they never appear in SQL text, the audit log or query statistics, and they're never shown again. `vault.create_secret(secret, name, description)` and `vault.update_secret(...)` work for the service role in SQL. In the SQL editor, the query text (and so the value) is recorded in the audit log, so prefer Studio's form.
- **Keep the key safe:** set `VAULT_KEY` and back it up. Without it, the vault's key is derived from `BAUTA_JWT_SECRET`, so rotating that secret would make existing secrets unreadable.
- **Requires pgcrypto:** a PostgreSQL contrib extension available nearly everywhere. Without it, the vault isn't created.

## Queues

Durable queues in PostgreSQL with pgmq's SQL API, so code written for Supabase Queues works:

```sql
SELECT pgmq.create('emails');
SELECT * FROM pgmq.send('emails', '{"to": "ada@example.com"}');      -- msg_id
SELECT * FROM pgmq.read('emails', 30, 10);   -- up to 10 messages, hidden from other readers for 30 s
SELECT pgmq.archive('emails', 1);            -- or pgmq.delete('emails', 1) once handled
SELECT * FROM pgmq.pop('emails');            -- read and delete
SELECT * FROM pgmq.metrics('emails');
```

- **Many workers:** concurrent readers never get the same message (`FOR UPDATE SKIP LOCKED`).
- **Delayed messages:** `pgmq.send(queue, msg, delay)`.
- **From clients:** the `pgmq_public` functions (`send`, `read`, `pop`, `archive`, `delete`) are what Supabase's clients call. Add `pgmq_public` to `API_SCHEMAS` and grant EXECUTE to the roles that may use queues; only the service role can by default.
- **In Studio:** Database → Queues shows queue lengths and ages, peeks at messages, and sends, purges and drops.
- **Real pgmq:** if the pgmq extension is installed, BautaBase's queues aren't created and the extension is used.

### Dead-letter queues

A consumer that fails doesn't delete its message, so the message comes back when its visibility timeout runs out, and `read_ct` goes up each time it is read. Give a queue a dead-letter setting and a message read `max_reads` times that is visible again moves to the dead-letter queue: `PUT /admin/v1/queues/<name>/dead-letter` with `{"max_reads": 5}` (the dead-letter queue is `<name>_dlq` unless you set `dead_letter_queue`). `{"dead_letter": null}` removes the setting. Changes are audited (`queue.dead_letter.set`, `queue.dead_letter.remove`) and need `data:write`.

- **Checked every minute,** on one server. A message a reader holds now (its visibility timeout hasn't run out) stays where it is. Each one is moved and deleted from its queue in one transaction.
- **What arrives in the dead-letter queue** is `{"message": …, "queue": …, "msg_id": …, "read_ct": …, "enqueued_at": …, "error": …, "failed_at": …}`: the same shape a failed [workflow](functions.md#workflows) run leaves in its trigger's dead-letter queue.
- **Depth and age.** Every minute, each queue's length, its oldest message's age and how many messages moved to dead letters are sampled and kept 14 days: `GET /admin/v1/queues/<name>/samples?hours=24`. `GET /admin/v1/queues` shows each queue's dead-letter setting.

## Semantic search

A **search index** keeps an embedding (a vector of meaning) for every row of one text column, so
you can search by meaning as well as by words. Studio: **Database → Semantic search**; API:
[`/search/v1`](api.md#semantic-search-searchv1).

**The model** runs on your own server: Hugging Face Text Embeddings Inference with
`intfloat/multilingual-e5-small` (384 dimensions, Norwegian, English and about 100 other
languages, about 1 GB of memory, CPU only). `bauta deploy init --embeddings` adds it as the
`embeddings` service and sets `EMBEDDINGS_URL`; it downloads the model (about 470 MB) from
huggingface.co on its first start. Nothing is sent to an outside service.

**How rows are kept up to date.** Creating an index adds a trigger to the table and queues every
row. The trigger queues a row in the same transaction when it is inserted, when its text column
changes, or when its key changes; a delete removes its vector at once. The trigger never calls the
model, so inserts, updates and deletes work the same whether the model is running or not. A worker
takes queued rows in batches under a two-minute lease (a crashed worker's rows are taken again);
when the model fails, each row waits 5 seconds, then 10, 20 … up to 10 minutes, and is never
dropped. A row that changes while it is being embedded is embedded again with its new text. Rows
with no text get no vector. The table itself is never altered: vectors live in `bauta.embeddings`.

**How search ranks.** A search runs two rankings over the rows the caller may read (row level
security applies): vector similarity (cosine) to the query, and PostgreSQL full-text rank with the
index's text search configuration (`simple` by default; `norwegian` or `english` add stemming).
The two are merged with Reciprocal Rank Fusion: each row scores 1 / (60 + rank) in each list it
appears in. e5 models are given `query: ` before the search text and `passage: ` before each row,
as they were trained. When the model cannot be reached, search still answers with full-text
ranking alone and says so (`semantic: false`).

**Only close matches.** A row counts as a match by meaning only when its similarity to the
search (cosine, 0 to 1) is at least the index's close-match threshold; rows that contain the
search words still count by words. Each result shows its `similarity`. A new index starts at
`EMBEDDINGS_MIN_SIMILARITY` (0.8, a starting point for multilingual-e5-small, whose scores sit
high: unrelated texts often score 0.7 to 0.8). Try a few searches in Studio, look at the
similarity of good and poor matches, and set the threshold between them (**Change threshold**,
or `min_similarity` per request).

**Any primary key.** A key of one column is stored as its value; a key of several columns as a
JSON array of the values (for example `["no", 2]`). Rows are always looked up through the primary
key's own index.

**Large tables.** Creating an index also builds, in the background and without blocking writes, a
GIN index on the column's full-text expression (named `bauta_fts_…`, in the table's schema;
deleting the search index drops it), so word matching reads only matching rows. When the pgvector
extension is installed, an HNSW index (`bauta.embeddings_hnsw_…`) makes ranking by meaning an
approximate nearest-neighbour search instead of a comparison with every row; without pgvector it is
exact and reads every vector of the index, which is fine up to a few hundred thousand rows. Studio
shows which one an index uses. Changing the model or its dimensions needs the index to be created
again.

## Connection pooler

BautaBase has its own connection pooler, inside the server process: no PgBouncer or Supavisor container. It speaks PostgreSQL's protocol, so any driver, ORM or `psql` connects to it as to the database, and many clients share a few database connections. Turn it on with ports:

| Mode        | Variable              | Typical port | A client gets a database connection…                                |
| ----------- | --------------------- | ------------ | ------------------------------------------------------------------- |
| Transaction | `POOLER_PORT`         | 6543         | for each transaction (or statement outside one), then gives it back |
| Session     | `POOLER_SESSION_PORT` | 5433         | for as long as it stays connected                                   |

Use transaction mode for serverless functions and apps that open many short connections; session mode for clients that need `LISTEN`, session `SET`s, temporary tables, advisory locks or `WITH HOLD` cursors, and for tools that hold a connection (migrations, `pg_dump`). Connect (Studio's **Connect** button) shows both connection strings next to the direct one. Replication connections are refused: they go to the database directly.

**Logins.** Clients sign in with the role's own password, using SCRAM-SHA-256 (what PostgreSQL uses by default). The pooler checks the proof against the role's stored verifier and never sees the password; the key that proof yields lets it log in to PostgreSQL as that role, so its database connections run with the role's own privileges, row-level security and limits. A wrong password, an unknown role, a role without a SCRAM password (md5) and a `NOLOGIN` or expired role all get the same answer. Twenty failed logins from one address in five minutes block it for fifteen. Network restrictions (`NETWORK_ALLOWLIST`) apply to the pooler as they do to the API.

To read verifiers the pooler uses BautaBase's own connection, which needs to be a superuser to read `pg_authid` (the default in Docker Compose). When BautaBase connects as a less privileged role, a superuser creates this function once and the pooler uses it:

```sql
CREATE FUNCTION bauta.pooler_auth(p_user text)
RETURNS TABLE (secret text, valid_until timestamptz, can_login boolean)
LANGUAGE sql SECURITY DEFINER SET search_path = '' AS $$
  SELECT rolpassword, rolvaliduntil, rolcanlogin FROM pg_catalog.pg_authid
   WHERE rolname = p_user AND NOT rolsuper
$$;
REVOKE ALL ON FUNCTION bauta.pooler_auth(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION bauta.pooler_auth(text) TO bauta_app;  -- the role in DATABASE_URL
```

(That version also keeps superusers out of the pooler.) If the database asks the pooler for an md5 or clear-text password, set `password_encryption = scram-sha-256` and the role's password again.

**What carries over between connections in transaction mode.**

- **Named prepared statements** work: each client's statements are prepared on whichever database connection runs them, and shared between clients that prepare the same query.
- **Settings PostgreSQL reports** (`TimeZone`, `DateStyle`, `IntervalStyle`, `client_encoding`, `application_name`), from the connection string or a `SET`, are applied to each database connection the client uses. Other startup options (`options=-c search_path=…`) give the client its own group of connections that start with them.
- **Other session state does not**: `SET` of other settings, `LISTEN`, temporary tables, advisory locks, SQL `PREPARE` and `WITH HOLD` cursors. Use session mode for those; it runs `DISCARD ALL` when a client leaves, so the next one starts clean.

**Limits.** `POOLER_DEFAULT_POOL_SIZE` (15) is the number of database connections per role and database, on each BautaBase server; keep the total under the database's `max_connections`. Clients beyond it wait up to `POOLER_QUERY_WAIT_TIMEOUT` seconds (120), then get an error (SQLSTATE 53300). `POOLER_MAX_CLIENT_CONN` (200) caps clients per server. Idle database connections close after `POOLER_SERVER_IDLE_TIMEOUT` (600 s) and are replaced after `POOLER_SERVER_LIFETIME` (3600 s). These change from **Project settings → Database → Connection pooling** without a restart; the ports and `POOLER_REQUIRE_TLS` take effect at the next one. Cancel requests (Ctrl-C in `psql`, a driver's cancel) reach the query running for that client.

**TLS.** With `POOLER_TLS_CERT` and `POOLER_TLS_KEY` (PEM files) clients can connect with `sslmode=require` or `verify-full`; `POOLER_REQUIRE_TLS=true` refuses the rest. The pooler's own connections to PostgreSQL follow `sslmode` in `DATABASE_URL`.

**Watching it.** Project settings → Database shows each pool: clients (active and waiting), database connections (busy and idle), transactions, average wait and timeouts, and **Reconnect** closes a pool's idle connections. The same is `GET /admin/v1/database/pooler`; the pooler logs each client connecting and leaving, failed logins, refused connections (banned address, TLS required, network restrictions, too many clients), wait timeouts, database errors and reconnects (service `pooler`, view `pooler_logs` in SQL over logs, and the Pooler events and Pooler clients templates).

**Banned IPs.** The same card lists addresses with recent failed logins and those banned for it, with **Unban** (`GET /admin/v1/database/pooler/bans`, `DELETE /admin/v1/database/pooler/bans/{ip}`; audited). Each server keeps its own list. The advisor warns when the pooler listens on the network without requiring TLS (`ssl_not_enforced`).

Benchmark on one machine: 20 `pgbench -M prepared` clients through 5 database connections ran 1,900 TPC-B transactions per second with no failures, and 50 read-only clients ran 12,900. A pgbench thread that prepares while its other clients hold transactions open can stall when clients outnumber connections; give pgbench one thread per client (`-j` = `-c`).

## Postgres major upgrades

Project settings → Database → **Postgres version** shows the server version, its size, the version of the client tools BautaBase uses (`PG_BIN_DIR`) and every past upgrade with its log. There are two ways to move to a newer major version.

### Copy to a new server (recommended)

Start a new, empty server running the newer version, then choose **Upgrade…**, enter its URL as a superuser and choose **Check**. Nothing is changed by a check. It refuses to go on when:

- the new server can't be reached, is the same server, or is not newer;
- the client tools are older than either server;
- the new server already has tables;
- the URL's role can't create roles and databases;
- an extension in use is not available there;
- the encodings differ.

It warns about:

- a different collation (indexes on text are rebuilt anyway);
- a source role that is not a superuser, so role passwords are not copied;
- replication slots and subscriptions, which are not copied.

**Start upgrade** then:

1. makes this database and every branch database read-only, ending other sessions (recommended; you can turn it off);
2. copies the roles (`pg_dumpall --globals-only`);
3. copies each database with `pg_dump | pg_restore`, creating branch databases first;
4. counts the rows in every table and compares every sequence on both sides;
5. runs `ANALYZE` on the new server.

The log streams into the dialog as it runs, and **Cancel upgrade** stops it. Afterwards the old databases stay read-only, so nothing is written to the wrong server. Point `DATABASE_URL` at the new server and restart. If you stay on the old server instead, **Make writable** (`POST /admin/v1/database/upgrade/{id}/release`) undoes the read-only setting. A failed or cancelled copy makes them writable again by itself, and so does a server restart in the middle of a copy.

The same is available from the command line:

```bash
bauta pg-upgrade --to postgres://postgres:…@db-17:5432/postgres --check
```

```bash
bauta pg-upgrade --to postgres://postgres:…@db-17:5432/postgres
```

Add `--keep-writable` to skip the read-only step. The API is `POST /admin/v1/database/upgrade/check`, `POST /admin/v1/database/upgrade {"target_url", "read_only"}` (202) and `GET /admin/v1/database/upgrade/{id}?from=<offset>` for the job and the next part of its log. Starting, cancelling and releasing are in the audit log. The permission is `backups:restore`, and reading is `backups:read`.

With Docker Compose, add a second service from the newer image next to `db` (for example `postgres:17-alpine` with its own volume and `POSTGRES_PASSWORD`), run `docker compose up -d db-17`, and use `postgres://postgres:<password>@db-17:5432/postgres` as the new server. The BautaBase image ships the PostgreSQL 17 client tools. When the copy has succeeded, change `DATABASE_URL` (or the `db` service's image and volume) and run `docker compose up -d`.

### In place with pg_upgrade

`bauta pg-upgrade --data-dir <old> --new-data-dir <new>` runs `pg_upgrade` on a stopped cluster. Run it as the data directory's owner on the machine with the files. It runs `initdb` for the new directory when it is empty (`--locale`, default `C.UTF-8`), then `pg_upgrade --check`, then the upgrade. `--old-bin` defaults to the server matching the old directory's `PG_VERSION` and `--new-bin` to the newest server under `/usr/lib/postgresql`. `--link` or `--clone` avoid copying the files, and `--check` stops after the check. The BautaBase image includes the PostgreSQL 16 and 17 servers for this.

pg_upgrade keeps the files as they are, so the old and new servers must use the same locale and C library. The `postgres:*-alpine` images use musl and the BautaBase image uses glibc (Debian), which sort text differently. Indexes on text from an alpine volume are wrong under Debian binaries. Use the copy for an alpine volume, or run `REINDEX DATABASE` on every database after an in-place upgrade between them.

## Connection encryption

Database → Connections shows whether BautaBase's own connection is encrypted (protocol and cipher), whether the server has `ssl` on, and how many client connections don't use TLS (`GET /admin/v1/database/tls`). Choose TLS in `DATABASE_URL` with `sslmode=verify-full` and `sslrootcert`, and set `DATABASE_REQUIRE_TLS=true` so the server refuses to start over an unencrypted connection. The posture audit flags an unencrypted connection to a database on another machine (high in production).

**Project settings → Database** brings these together:

- **Require TLS** is `DATABASE_REQUIRE_TLS` as a setting. Turning it on is refused while BautaBase's own connection is unencrypted, so a restart can't fail on it.
- **Download certificate** gets the certificate chain the database server presents (`GET /admin/v1/database/tls/certificate`, `?format=pem` for the file). Use it as `sslrootcert` with `sslmode=verify-full` when the chain ends in its own CA (self-signed); a server that leaves its CA out of the chain needs the CA from whoever issued the certificate.
- **Reset database password** gives the role BautaBase connects as a new password (`POST /admin/v1/database/password {"confirm": "rotate"}`, `sql:owner`, shown once). The password is tested on a new connection before it is kept, and put back if that fails. It is written to `DATABASE_PASSWORD_FILE`, which replaces the password in `DATABASE_URL` at start-up, so set that variable to a file on a persistent volume first (otherwise the reset is refused). This server uses the new password at once; restart the others, and update anything else that connects as this role.

## Permissions

| Action                                                                                  | Permission                 |
| --------------------------------------------------------------------------------------- | -------------------------- |
| Snapshot, export, diff, check, object listings, size, statistics                        | `project:read`             |
| Connections, explain without analyze                                                    | `sql:read`                 |
| Preview, explain analyze, comments, maintenance, cancel/terminate, migrations, rollback | `sql:owner`                |
| Branches: list and diff                                                                 | `project:read`             |
| Branches: create, merge, delete                                                         | `sql:owner`                |
| Vault                                                                                   | `functions:secrets`        |
| Queues: read / change                                                                   | `data:read` / `data:write` |

Previews, explain analyze, maintenance, comments, cancellations and rollbacks are recorded in the audit log.
