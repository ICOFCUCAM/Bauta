# Integrations

Studio's **Integrations** page gathers everything that connects your project to something else. The built-in ones (the Data API, GraphQL, database webhooks, cron, queues, the vault, analytics and vector buckets) link to their own pages. This guide covers the two that live here: **wrappers**, which let you query other databases as if their tables were local, and **pipelines**, which copy changes from your tables to somewhere else.

## Wrappers

A wrapper connects your database to another one, or to a file, using PostgreSQL's foreign data wrappers. Once connected, the remote tables appear as **foreign tables**: you can `SELECT` from them, join them with your own tables, and build views over them. Queries go to the remote side when they run; nothing is copied.

| Connect to                                            | Extension      | Import a whole schema | Browse remote tables in Studio |
| ----------------------------------------------------- | -------------- | --------------------- | ------------------------------ |
| PostgreSQL (Supabase, Neon, RDS, Cloud SQL, your own) | `postgres_fdw` | ✅                    | ✅                             |
| MySQL and MariaDB                                     | `mysql_fdw`    | ✅                    |                                |
| Microsoft SQL Server and Azure SQL                    | `tds_fdw`      | ✅                    |                                |
| Oracle                                                | `oracle_fdw`   | ✅                    |                                |
| SQLite                                                | `sqlite_fdw`   | ✅                    |                                |
| CSV and text files                                    | `file_fdw`     | one table at a time   |                                |
| Any other installed wrapper                           | —              | if it supports it     |                                |

`postgres_fdw` and `file_fdw` come with PostgreSQL. The others are packages you install on the database server (for example `apt-get install postgresql-16-mysql-fdw`); Studio lists the ones that are available. Any other foreign data wrapper installed in the database, such as those from Supabase Wrappers, appears too, with its options entered as `key=value` lines.

### Connecting

1. **Integrations → Wrappers → New connection**, and choose what to connect to.
2. Fill in the host, database and login. The password is stored in the database's user mapping, as PostgreSQL does, and Studio and the API never show it again.
3. **Test connection** reaches the remote side and reports the server version and how long it took. A wrong host, database or password shows the remote server's own error.
4. For PostgreSQL, Studio lists the remote schemas, tables and views: tick the ones you want and **Import selected**. For the others, **Import tables** names a remote schema and, optionally, the tables. Imported tables go in a schema you choose (by default one named after the connection).
5. **Preview** shows the first rows of a foreign table, read through the wrapper.

A CSV file is a table you declare: its path on the database server, its columns and types, and whether the first line is a header.

The same operations are available through the admin API at `/admin/v1/wrappers`, so you can script them:

```bash
curl -X POST https://api.example.com/admin/v1/wrappers \
  -H "apikey: $SECRET_KEY" -H 'content-type: application/json' \
  -d '{"kind":"postgres","name":"shop","server_options":{"host":"db.example.com","dbname":"shop"},
       "user_options":{"user":"reader","password":"..."}}'
curl -X POST https://api.example.com/admin/v1/wrappers/shop/import \
  -H "apikey: $SECRET_KEY" -H 'content-type: application/json' \
  -d '{"remote_schema":"public","tables":["orders"],"into_schema":"shop"}'
```

### Who can read the remote data

Every query through a connection uses its stored login, whoever runs it. So foreign tables start out reachable only from the SQL editor and by the database owner. They are **not** exposed through the REST or GraphQL API until you add their schema to the exposed schemas and grant access, and Studio shows which API roles have been granted each table. When users should see only part of the remote data, grant them a view that filters it rather than the foreign table itself. Use a login on the remote side that can only read what you mean to share.

Creating a connection for a wrapper whose extension isn't installed yet runs `CREATE EXTENSION`, which needs a database superuser; when Bauta connects without one, a database administrator installs the extension first. Connections, imports and removals are recorded in the audit log, and need the `sql:write` permission. Previewing rows needs `data:read`.

## Pipelines

A pipeline keeps a copy of some of your tables somewhere else. It first copies what the tables hold now, then sends every insert, update, delete and truncate as it commits. It reads them from the database's write-ahead log through logical replication, so your application doesn't change and nothing slows its writes down.

Which tables go is set by a **publication** (Database → Publications). Adding a table to the publication later starts copying it on the next pass; removing one stops sending it.

A pipeline sends to one of these:

| Destination         | What arrives                                                                                                                                                                                                                                           |
| ------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| PostgreSQL database | Each table is created on the other side with the same columns and primary key (types that aren't built in arrive as `text`), into the same schema names or one schema you choose. New columns are added as they appear. Each batch is one transaction. |
| HTTP endpoint       | Signed JSON `POST` requests: one per chunk of the first copy, then one per batch of committed transactions.                                                                                                                                            |

### Before you start

Pipelines need, on the database Bauta uses:

- `wal_level = logical` (a restart is needed after changing it). The `docker-compose.yml` here starts PostgreSQL with it.
- A login with the `REPLICATION` attribute, or a superuser.
- A free replication slot (`max_replication_slots`). Each pipeline uses one, named `bauta_pipe_…`.

Studio's Pipelines page checks these and says what is missing. `GET /admin/v1/pipelines/requirements` returns the same checks and the publications you can choose from.

Every table needs a primary key (or a replica identity) so updates and deletes can find their row on the other side. Copying into the very database and schemas the pipeline reads from is refused.

### Delivery

Delivery is **at least once**: changes arrive in commit order, and the slot only moves forward once the destination has accepted a batch. If Bauta stops mid-batch, that batch is sent again. The PostgreSQL destination applies changes as upserts and deletes by key, so a repeat is harmless. HTTP endpoints should use the `x-bauta-idempotency-key` header to recognise a batch they have already handled.

When a destination fails, the pipeline shows **retrying** with the error and tries again, waiting longer each time (up to five minutes). Nothing is lost while it waits.

**Pausing keeps changes waiting.** While a pipeline is paused or failing, the database keeps the write-ahead log its slot still needs, and that log grows with every write. Studio shows how far behind each pipeline is. Resume it, or delete it (which drops its slot), before the disk fills up. PostgreSQL's `max_slot_wal_keep_size` setting puts a hard limit on what a slot may hold back.

**Resync** copies every table again from scratch. With _Empty the destination's copies first_ it truncates them before copying, which also removes rows deleted while the pipeline wasn't running.

### HTTP payloads

Every request carries:

- `x-bauta-signature: t=<unix time>,v1=<hex>`, where the hex is the HMAC-SHA256 of `<unix time>.<body>` keyed with the pipeline's signing secret. The secret is shown once, when the pipeline is created.
- `x-bauta-idempotency-key`, the same on every retry of the same batch.
- `x-bauta-pipeline`, the pipeline's name, and any extra headers you configured.

The first copy sends rows in chunks:

```json
{
  "pipeline": "to-warehouse",
  "snapshot": { "schema": "public", "table": "orders", "rows": [{ "id": "1", "total": "20.00" }] }
}
```

After that, committed transactions:

```json
{
  "pipeline": "to-warehouse",
  "transactions": [
    {
      "xid": 7712,
      "commit_lsn": "0/1A2B3C8",
      "commit_time": "2026-12-18T09:30:00.000Z",
      "changes": [
        { "op": "insert", "schema": "public", "table": "orders", "record": { "id": "3", "total": "9.50" } },
        { "op": "update", "schema": "public", "table": "orders", "record": { "id": "3", "total": "12.00" } },
        { "op": "delete", "schema": "public", "table": "orders", "old_record": { "id": "1" } },
        { "op": "truncate", "tables": ["public.refunds"] }
      ]
    }
  ]
}
```

Values are sent as PostgreSQL's text form (`"20.00"`, `"t"`, `"2026-12-18 09:30:00+00"`) so nothing loses precision; `null` stays `null`. An update lists `unchanged_columns` when a large value was not rewritten and so isn't included. `old_record` holds the primary key, or the whole old row when the table's replica identity is `FULL`.

Answer any 2xx status to accept a batch; anything else, or no answer within 30 seconds, is retried. Endpoints on private addresses are refused unless webhooks may reach them too (`WEBHOOK_ALLOW_PRIVATE_NETWORKS=true`).

### Managing pipelines

Pipelines run inside the Bauta server, one worker per pipeline. With several servers sharing a database, each pipeline still runs on only one at a time (an advisory lock decides which). Set `PIPELINES_ENABLED=false` on servers that should never run them.

| Endpoint                                        | Does                                                                             |
| ----------------------------------------------- | -------------------------------------------------------------------------------- |
| `GET /admin/v1/pipelines`                       | Every pipeline, with its status, how far behind it is, and what it has sent.     |
| `POST /admin/v1/pipelines`                      | Creates one: `name`, `publication`, `destination` (`type` `postgres` or `http`). |
| `GET /admin/v1/pipelines/:id`                   | One pipeline, with its tables and recent log.                                    |
| `POST /admin/v1/pipelines/:id/pause` / `resume` | Stops or restarts sending.                                                       |
| `POST /admin/v1/pipelines/:id/resync`           | Copies everything again; `{ "truncate": true }` empties the copies first.        |
| `DELETE /admin/v1/pipelines/:id`                | Deletes it and drops its replication slot. The destination keeps what it got.    |

Reading needs `project:read`; everything else needs `sql:write` and is recorded in the audit log. Destination passwords are sealed with the server's encryption key and never returned.
