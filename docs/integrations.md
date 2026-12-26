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

`postgres_fdw` and `file_fdw` come with PostgreSQL. The others are packages you install on the database server (for example `apt-get install postgresql-16-mysql-fdw`); Studio lists the ones that are available. Any other foreign data wrapper installed in the database appears too, with its options entered as `key=value` lines.

### Services (Supabase Wrappers)

The **Services** section of the Integrations page connects to SaaS APIs and warehouses through [Supabase Wrappers](https://github.com/supabase/wrappers), the `wrappers` extension:

| Service                                                                                 | Wrapper              | Needs `wrappers` | Tables                                                                          |
| --------------------------------------------------------------------------------------- | -------------------- | ---------------- | ------------------------------------------------------------------------------- |
| Stripe                                                                                  | `stripe_wrapper`     | 0.1.0            | 24 objects (customers, subscriptions, invoices…), or import the `stripe` schema |
| Firebase                                                                                | `firebase_wrapper`   | 0.1.0            | Auth users, Firestore collections                                               |
| AWS S3                                                                                  | `s3_wrapper`         | 0.1.0            | CSV, JSON lines or Parquet files                                                |
| AWS S3 Vectors                                                                          | `s3_vectors_wrapper` | 0.5.6            | Import a vector bucket's indexes                                                |
| ClickHouse                                                                              | `clickhouse_wrapper` | 0.1.0            | Tables or queries, writable with a row id column                                |
| BigQuery                                                                                | `bigquery_wrapper`   | 0.1.0            | Tables or queries in a dataset                                                  |
| Airtable                                                                                | `airtable_wrapper`   | 0.1.0            | Tables and views of a base                                                      |
| Logflare                                                                                | `logflare_wrapper`   | 0.1.0            | Endpoints                                                                       |
| Auth0                                                                                   | `auth0_wrapper`      | 0.3.0            | Users                                                                           |
| AWS Cognito                                                                             | `cognito_wrapper`    | 0.3.0            | Users, or import the `cognito` schema                                           |
| Redis                                                                                   | `redis_wrapper`      | 0.3.0            | Lists, sets, sorted sets, hashes, streams, and several keys at once             |
| Apache Iceberg                                                                          | `iceberg_wrapper`    | 0.5.3            | Import a namespace from AWS S3 Tables or a REST catalog                         |
| Paddle, Snowflake, Cal.com, Calendly, Clerk, Notion, Slack, Cloudflare D1, HubSpot, Orb | Wasm wrappers        | 0.4.0            | Each service's objects                                                          |

Each service has its own form. Keys and tokens you enter are stored in the [vault](database.md#vault), and the wrapper's option holds the secret's id, as Supabase does. Changing a key replaces the vault secret in place. Removing the connection deletes its secrets.

The first connection to a service sets the extension up:

- `CREATE EXTENSION wrappers` runs in the `extensions` schema, when it isn't created yet;
- the service's foreign data wrapper is created from the extension's handler and validator.

Wasm wrappers load their package from the wrappers project's releases. Each package is pinned to a version and its checksum.

**New foreign table** offers the service's objects, such as Customers, Invoices or a Firestore collection. Each one fills in the table options and a set of columns to start from. Most objects read as `id` plus the whole object in `attrs jsonb`; add any other fields you need, as the linked wrapper documentation lists them. **Import tables** imports a service's schema where the wrapper supports it, for example `stripe`, `cognito`, an Iceberg namespace or an S3 vector bucket.

The `wrappers` extension is a package you install on the database server. Until it's there, its services are listed with **Needs extension**. Its secrets are read through the vault, so queries on these tables work on BautaBase's own connections: Studio, the REST and GraphQL APIs, and functions.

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

Creating a connection for a wrapper whose extension isn't installed yet runs `CREATE EXTENSION`, which needs a database superuser; when BautaBase connects without one, a database administrator installs the extension first. Connections, imports and removals are recorded in the audit log, and need the `sql:owner` permission. Previewing rows needs `data:read`.

## GitHub

Connect a GitHub repository and the server does what `bauta ci github --preview-branches` would do in GitHub Actions, driven by GitHub's webhooks: Studio → **Integrations → GitHub**, or `/admin/v1/integrations/github`.

### Connect

- **Repository and token:** `owner/name` and a fine-grained token for that repository with _Contents: read_ and _Commit statuses: read and write_, plus _Webhooks: read and write_ if BautaBase should add the webhook. The token is checked against the repository and kept sealed on the server.
- **Production branch:** the repository's default branch unless you choose another.
- **Migrations folder:** `bauta/migrations` unless you choose another. Files are named `NNNN_description.sql`, with an optional `NNNN_description.down.sql` each, as the CLI writes them.
- **Webhook:** tick _Add the webhook in GitHub for me_, or add it yourself (Settings → Webhooks) with the URL and secret from **Webhook → Show secret**, content type `application/json`, and the _Pull requests_ and _Pushes_ events. **New secret** makes another one and updates the webhook in GitHub when BautaBase added it.

### What runs

- **Preview branches:** a pull request opened from the repository (not from a fork) gets a database branch, `pr-<number>`, with the pull request's migrations applied. Each push to the pull request applies its new migrations. Editing a migration that was already applied fails the check, as on main. Closing the pull request, merged or not, deletes the branch.
- **Deploys:** a push to the production branch applies its new migrations to the database, recorded as applied by `github:<repo>@<commit>`. **Deploy now** applies the production branch's latest commit without waiting for a push.
- **Commit statuses:** each preview and deploy is reported on its commit as `bauta/preview` or `bauta/deploy` (pending, then success or failure, with the reason), linked to Studio.
- Events are answered at once and handled one at a time, in the order they came. A delivery GitHub sends twice is handled once, and deliveries for another repository are ignored. Every signature is checked (`X-Hub-Signature-256`).
- Studio shows the preview branches and the last 30 runs with what each applied or why it failed.

Any of the three can be turned off in **Settings**. **Disconnect** removes the webhook BautaBase added; preview branches stay until they expire or you delete them.

## Stripe Sync Engine

Your Stripe customers, subscriptions, invoices, payments and other objects as tables in this project's database, so you can join them with your own data in SQL, use them in policies and build reports on them. Studio → **Integrations → Stripe Sync Engine**, or `/admin/v1/integrations/stripe-sync`.

### Install

1. **Install** with a Stripe secret key (`sk_…`) or a restricted key (`rk_…`) with read access, and choose a schema (`stripe` unless it is taken, for example by Stripe Wrappers tables). The key is checked with Stripe, then kept sealed on the server; Studio and the API only show its first and last characters.
2. **Backfill** copies what is already in Stripe, 100 objects at a time (`POST …/backfill`; tick _Copy existing Stripe data now_ to start it on install). Subscriptions are copied whatever their status. A failed run stops where it was, and **Resume backfill** (`{"resume": true}`) continues from the last object copied. `{"objects": ["customers", "invoices"]}` limits a run to some tables.
3. **Webhooks** keep the tables current: in Stripe (Developers → Webhooks) add an endpoint with the URL Studio shows, `https://<your server>/stripe/v1/webhook`, choose the events Studio lists (or all events), and save the endpoint's signing secret (`whsec_…`) with **Change keys**.

### Tables

One table per object: `customers`, `products`, `prices`, `plans`, `coupons`, `promotion_codes`, `subscriptions`, `subscription_items`, `invoices`, `charges`, `payment_intents`, `payment_methods`, `setup_intents`, `refunds`, `disputes`, `checkout_sessions`, `credit_notes` and `tax_ids`.

- Every row keeps the whole object as Stripe sent it in `raw` (`jsonb`). The common fields (`email`, `status`, `customer`, `amount`, `current_period_end`, …) are generated columns read from it, so they can never disagree with it. `metadata`, `created` and `livemode` are columns too.
- `deleted` marks an object Stripe deleted; its last full version is kept. `synced_at` is when the row was last written and `last_event_at` when that version was current at Stripe.
- `subscription_items` follow their subscription: an item a subscription no longer has is marked deleted.
- `payment_methods` and `subscription_items` arrive with webhooks and subscriptions only, because Stripe doesn't list them on their own.
- Only the service role can read the schema at first. Grant more, with policies, as for any of your schemas.
- `POST …/refresh {"table": "customers", "id": "cus_…"}` fetches one object again from Stripe.

### Events

- Each event is checked against the signing secret (Stripe's `Stripe-Signature` scheme, at most 5 minutes old) and recorded in `<schema>._events`. An event is applied once: a retry of an event already applied changes nothing.
- An event older than the version already kept is recorded as `stale` and doesn't replace newer data, so out-of-order deliveries are harmless.
- Events about objects the engine doesn't keep are recorded as `ignored`. An event that fails is recorded as `failed` and logged (`stripe_sync.event_failed`); BautaBase answers 500, so Stripe retries it and the retry is applied.
- Studio shows the events received, the failures in the last day and the 25 latest events.

### Uninstall

**Uninstall** removes the keys and stops webhooks. The tables are kept unless you tick _Also drop the schema_ (`DELETE …?drop_schema=true`).

## Pipelines

A pipeline keeps a copy of some of your tables somewhere else. It first copies what the tables hold now, then sends every insert, update, delete and truncate as it commits. It reads them from the database's write-ahead log through logical replication, so your application doesn't change and nothing slows its writes down.

Which tables go is set by a **publication** (Database → Publications). Adding a table to the publication later starts copying it on the next pass; removing one stops sending it.

A pipeline sends to one of these:

| Destination         | What arrives                                                                                                                                                                                                                                           |
| ------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| PostgreSQL database | Each table is created on the other side with the same columns and primary key (types that aren't built in arrive as `text`), into the same schema names or one schema you choose. New columns are added as they appear. Each batch is one transaction. |
| HTTP endpoint       | Signed JSON `POST` requests: one per chunk of the first copy, then one per batch of committed transactions.                                                                                                                                            |
| Analytics bucket    | An Apache Iceberg table per source table, in one of this server's analytics buckets: a changelog of every change, readable by DuckDB, Spark, Trino, PyIceberg and other Iceberg engines. See [Warehouses](#warehouses-analytics-buckets-and-bigquery). |
| BigQuery            | A changelog table per source table in a BigQuery dataset, and a view of each table's current rows. See [Warehouses](#warehouses-analytics-buckets-and-bigquery).                                                                                       |

### Before you start

Pipelines need, on the database BautaBase uses:

- `wal_level = logical` (a restart is needed after changing it). The `docker-compose.yml` here starts PostgreSQL with it.
- A login with the `REPLICATION` attribute, or a superuser.
- A free replication slot (`max_replication_slots`). Each pipeline uses one, named `bauta_pipe_…`.

Studio's Pipelines page checks these and says what is missing. `GET /admin/v1/pipelines/requirements` returns the same checks and the publications you can choose from.

Every table needs a primary key (or a replica identity) so updates and deletes can find their row on the other side. Copying into the very database and schemas the pipeline reads from is refused.

### Delivery

Delivery is **at least once**: changes arrive in commit order, and the slot only moves forward once the destination has accepted a batch. If BautaBase stops mid-batch, that batch is sent again. The PostgreSQL destination applies changes as upserts and deletes by key, so a repeat is harmless. HTTP endpoints should use the `x-bauta-idempotency-key` header to recognise a batch they have already handled.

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

### Warehouses: analytics buckets and BigQuery

A warehouse destination keeps a **changelog**: every copied row, insert, update, delete and truncate becomes a new row, and nothing is updated in place. You get the full history as well as the current state, and a batch delivered twice can't corrupt anything. Each table gets four extra columns:

| Column                | Holds                                                                                                                  |
| --------------------- | ---------------------------------------------------------------------------------------------------------------------- |
| `_bauta_op`           | `copy` (the first copy), `insert`, `update`, `delete` or `truncate`.                                                   |
| `_bauta_lsn`          | The commit's position in the write-ahead log, which orders changes. A copied row has the position read just before it. |
| `_bauta_seq`          | The change's position in its transaction.                                                                              |
| `_bauta_committed_at` | When the source committed it (for a copied row, when it was copied).                                                   |

A delete carries the primary key (or the whole old row with `REPLICA IDENTITY FULL`); a truncate is a single marker row with no values. When an update leaves a large (TOASTed) value unchanged, PostgreSQL doesn't send it: the pipeline reads it from the table. A key change arrives as a `delete` of the old key and an `update` of the new one.

**The current state** of a table is the latest row for each key after the last truncate, leaving out deletes:

```sql
SELECT * FROM (
  SELECT *, row_number() OVER (PARTITION BY id ORDER BY _bauta_lsn DESC, _bauta_seq DESC) AS rn
  FROM changelog
  WHERE _bauta_op <> 'truncate'
    AND _bauta_lsn > coalesce((SELECT max(_bauta_lsn) FROM changelog WHERE _bauta_op = 'truncate'), -1)
) WHERE rn = 1 AND _bauta_op <> 'delete';
```

**Column types.** `boolean`, `smallint`/`integer`, `bigint`, `real`, `double precision`, `numeric(p,s)` (up to 38 digits), `date`, `time`, `timestamp`, `timestamptz`, `uuid` and `bytea` keep their type; JSON becomes a JSON column in BigQuery and a string in Iceberg; everything else (unbounded `numeric`, enums, arrays, intervals...) arrives as text. Values a warehouse can't hold, such as infinity or NaN in an exact number, arrive as null. A new column on the source is added to the warehouse table. Widening a type (`integer` to `bigint`, `real` to `double precision`) widens the column. Any other type change sets the table aside with an error that says so. Studio's **Columns** button on each table of a pipeline shows the mapping.

Tables without a primary key are set aside, since their current state can't be worked out.

**Analytics buckets.** Choose a bucket (Storage → Analytics buckets) and a namespace (by default the pipeline's name). Each table becomes `<namespace>.<schema>_<table>_changelog`, an unpartitioned Iceberg v2 table with Parquet data files. Every delivery is one Iceberg snapshot, and the snapshot records how far the table is delivered (`bauta.lsn` in its summary), so a batch sent again after a restart is skipped: each change arrives once. To keep reads fast:

- `flush_interval_s` (default 10) waits between commits, so files are fewer and larger.
- Once 16 manifests pile up, the pipeline merges them into one.
- Snapshots older than `snapshot_retention_hours` (default 24; the newest 10 are always kept) are expired, and the files only they used are deleted.
- Only the newest 20 metadata versions are kept.

Engines can still compact the data files (`rewrite_data_files`) or change the table, and the pipeline builds on their commits. Connect an engine as the analytics bucket's page in Studio shows: the catalog at `/storage/v1/iceberg` with a secret key, the bucket's name as the warehouse, and an S3 access key for the files. With DuckDB, attach with `ACCESS_DELEGATION_MODE 'none'` and an S3 secret for BautaBase's S3 endpoint.

**BigQuery.** Paste a service account key (JSON) with BigQuery Data Editor on the dataset; to have the dataset created, it also needs BigQuery User. BautaBase checks the key and creates the dataset, in `location` if you give one, before the pipeline is saved. The key is sealed and never shown again. Each table gets:

- `<schema>_<table>_changelog`: partitioned by day on `_bauta_committed_at`, and clustered by the primary key when its types allow.
- A view `<schema>_<table>` that computes the current rows with the query above.

Column names become names BigQuery accepts (letters, digits and `_`; `Coupon Code` becomes `Coupon_Code`). Rows are streamed with an insert id per change, so BigQuery drops most repeats, and the view picks one row per key anyway. `flush_interval_s` (default 5) spaces deliveries out. `BIGQUERY_API_URL` and `GOOGLE_TOKEN_URL` change where BautaBase calls Google, for a proxy or tests.

### Per-table metrics

Each pipeline's page shows, for every table:

- how many rows were copied;
- how many inserts, updates, deletes and truncates were delivered;
- **lag**: the time from the source's commit to delivery, for the newest change delivered;
- when that change was committed.

The pipeline itself shows how far its slot is behind the database, in bytes. `GET /admin/v1/pipelines/:id` returns the same figures. For warehouses it also returns each table's destination and column mapping.

### Managing pipelines

Pipelines run inside the BautaBase server, one worker per pipeline. With several servers sharing a database, each pipeline still runs on only one at a time (an advisory lock decides which). Set `PIPELINES_ENABLED=false` on servers that should never run them.

| Endpoint                                        | Does                                                                                                             |
| ----------------------------------------------- | ---------------------------------------------------------------------------------------------------------------- |
| `GET /admin/v1/pipelines`                       | Every pipeline, with its status, how far behind it is, and what it has sent.                                     |
| `POST /admin/v1/pipelines`                      | Creates one: `name`, `publication`, `destination` (`type` `postgres`, `http`, `analytics_bucket` or `bigquery`). |
| `GET /admin/v1/pipelines/:id`                   | One pipeline, with its tables and recent log.                                                                    |
| `POST /admin/v1/pipelines/:id/pause` / `resume` | Stops or restarts sending.                                                                                       |
| `POST /admin/v1/pipelines/:id/resync`           | Copies everything again; `{ "truncate": true }` empties the copies first.                                        |
| `DELETE /admin/v1/pipelines/:id`                | Deletes it and drops its replication slot. The destination keeps what it got.                                    |

Reading needs `project:read`; everything else needs `sql:owner` and is recorded in the audit log. Destination passwords and service account keys are sealed with the server's encryption key and never returned.
