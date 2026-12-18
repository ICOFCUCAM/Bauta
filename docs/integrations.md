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
