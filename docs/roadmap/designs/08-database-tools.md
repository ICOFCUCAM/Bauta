# Design 08: Database tools

Register items: DB-07 (partly), ST-DB-01, ST-DB-03, ST-DB-15, DB-52, DB-53, ST-DB-14, DB-19, DB-20, DB-21, X-15, RISK-14, DB-22, ST-DB-12, DB-17, DB-18, ST-DB-09, DB-26, ST-DB-10, DB-27, ST-DB-05, DB-28, ST-DB-04, DB-29, ST-DB-08, DB-30, ST-DB-06, ST-DB-07, DB-31, ST-DB-11, DB-34, DB-36, DB-08, DB-09, DB-10, DB-40, ST-SQL-07, DB-42, ST-SQL-09, ST-SQL-14 (build orders #9 and #10). The user guide is [docs/database.md](../../database.md).

## Goal

> See the schema, change it without surprises, and keep migrations as the source of truth: every change is shown as SQL, rated, and previewed before it runs, and every change made by hand can become a migration.

## 1. One model of the schema

`src/schema/catalog.ts` reads the whole user schema in **one query** that returns `jsonb`.

- **Platform schemas and extension members are excluded.** Otherwise a diff would try to recreate `auth.users`, or `pgcrypto`'s functions.
- **The query runs `READ ONLY` with `search_path` set to `''`.** As a result, `pg_get_*def`, `format_type` and `pg_get_expr` print schema-qualified names, and two databases compare reliably no matter how each one's `search_path` is set.

The snapshot is versioned (`version: 1`). It is the single input for:

- the diff and the migration generator
- the diagram and the exports
- previews, which take a snapshot before and after
- the CLI's drift check

## 2. Diff: ordered, rated, reversible

`diff(from, to)` returns `Change`s. Each one has:

- `sql`
- a `risk` (`safe`, `caution` or `danger`) and its `reasons`
- a `down` statement when the change can be undone
- `nonTransactional` when the statement can't run in a transaction

Changes are produced in phases, so the output runs as-is:

1. extensions and schemas
2. types
3. `pre`: drops of the views, policies, triggers, foreign keys and indexes that depend on columns that change
4. `mid`: tables, columns, constraints, indexes
5. `fns`: functions, which policies, triggers and views may call
6. `post`: foreign keys, RLS, policies, triggers and views, then drops
7. comments

Objects are matched by name. Renames show up as a drop and a create, and the drop is rated `danger`. That's intentional: guessing renames would risk a silent data loss.

`toMigration` writes the up script with the risk of each change as a comment. It writes the down script (the `down`s in reverse) only when every change has one. A dropped column can't be restored by SQL, so no down script is offered for it.

**Verification.** An integration test applies `toMigration(diff(empty, live)).up` to a fresh database, snapshots the result and requires `diff(live, copy)` to be empty. It then runs the down script and requires an empty schema.

## 3. The change risk engine

There are three levels, from cheapest to most certain:

1. **Static checks** (`checkStatements`) run on every statement. Statements are split with a lexer that understands quotes, dollar quotes and nested comments, and comments are stripped before matching, so `-- drop table` matches nothing. These checks catch what an operator must know before running a statement:
   - **destruction:** `DELETE` or `UPDATE` without `WHERE`, `TRUNCATE`, `DROP`, `CASCADE`
   - **exposure:** `DISABLE ROW LEVEL SECURITY`, grants to API roles, `SECURITY DEFINER` without `search_path`
   - **long locks:** type changes, `SET NOT NULL`, non-concurrent indexes, validated foreign keys

2. **Scratch preview.**
   1. `CREATE DATABASE stopalava_preview_<random>`.
   2. `pg_dump --schema-only | psql` copies the schema into it.
   3. The SQL runs there, one statement at a time with savepoints, so the first error is attributed to its statement.
   4. Snapshots before and after are diffed.
   5. The database is dropped.

   Production takes no locks and no rows are copied, so this costs the same whatever the data size. It needs `CREATEDB`, `pg_dump` and `psql`. When those are missing, Studio falls back to the static checks and says why.

3. **Live preview.** The same steps run in a transaction on the real database, which is then rolled back. `lock_timeout` makes the preview give up instead of queueing behind traffic and blocking everyone queued after it. Before the rollback, it reads `pg_locks` to report the strong locks it took (for example, `AccessExclusiveLock` on the table). This is the only mode that shows real row counts. Statements that can't run in a transaction are refused here and sent to the scratch preview.

The migration endpoint uses the static level as a **gate**: a `danger` migration is refused without `allow_danger`. This keeps a `DROP COLUMN` from reaching production by accident through a CI pipeline.

## 4. Migrations: recovery

Before this design, checksums detected an edited migration (RISK-14), but nothing helped you recover. Now:

- **Down migrations.** `NNNN_x.down.sql` is stored with the migration (`schema_migrations.down_sql`), so the server can roll back without the project's files. Rollback is **last-only**, confirmed by name, and runs the down SQL in the same transaction as deleting the migration's record, so a failed rollback changes nothing.
- **Statements that can't run in a transaction.** These migrations are marked `-- stopalava:no-transaction`. They run one statement at a time and are recorded only after every statement succeeds. A failed statement is named, along with the recovery: make the statements idempotent and drop the `INVALID` index.
- **Who and how long.** Each migration also records `applied_by` and `duration_ms`. The columns are added by migration 0017; the recording code checks that the columns exist, so it still runs on the very first boot, before 0017 has been applied.

## 5. From hand-made changes back to migrations

The CLI builds a scratch database on the local server and applies the project's migrations to it, which gives the migrations' schema.

- `migration drift` and `schema diff` diff that schema with the target's snapshot.
- `migration pull` writes the result as `NNNN_<description>.sql`, plus a `.down.sql` file when the changes can be undone.
- `migration generate` does the same against `stopalava/schema/*.sql`, the declarative desired state, applied to a second scratch database.

The generated files are ordinary migrations: reviewed, committed, and applied with `migration up`.

## 6. Studio

**Database** has a tab for each kind of object, all built on read endpoints that query the catalogs directly.

Every write goes through one dialog (`reviewChange`):

1. It shows the generated SQL, which you can edit.
2. It runs the static check automatically.
3. _Preview on a copy_ and _Preview live_ are offered.
4. _Run_ sends the SQL through `/admin/v1/sql`, so the change is audited like any other SQL.

Studio never builds SQL from user input without quoting identifiers (`qi`) and literals (`lit`).

**The diagram** is laid out with no library:

- Each table's column is its depth in the foreign-key graph: referenced tables to the left, cycles cut.
- Tables are stacked within a column.
- Each foreign key is drawn as a cubic curve from the column to the column it references.
- It is rendered as SVG with DOM APIs, so names are text nodes and can't be injected.

**Explain** draws the JSON plan as a tree. Each node carries a bar showing its own share of the time: its total minus its children's, multiplied by its loops. The insights computed by the server sit above the tree.

## 7. Safety

- **Rollback is guarded:**
  - a comment's target must exist (functions are matched by the exact argument list PostgreSQL prints, so that text can safely be reused in the statement)
  - platform schemas can't be commented
  - rollback requires `confirm` equal to the migration's name
- **Connections:**
  - cancel and terminate act only on client connections in this database
  - the request's own connection is marked, and Studio offers no button for it
  - each action is audited, with the user and query of the connection it acted on
- **Explain analyze:**
  - accepts one statement, which must not be DDL or transaction control
  - runs in a transaction that is always rolled back
  - has a 30-second statement timeout
  - needs `sql:write`, because the query really runs
- **Previews:**
  - are audited
  - the scratch database's name is random, and it is dropped `WITH (FORCE)` even when the SQL fails
- **CSV export:** cells that would be formulas are neutralised with a leading `'`.

## 8. Not in this design

- **Drag-and-drop schema design (ST-DB-02).** The diagram is for reading. You change the schema with the table editor and the object managers.
- **Function test runner, and trigger testing against sample rows.** For now, use the SQL editor and live previews.
