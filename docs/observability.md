# Observability

Everything about how the project is running, in Studio under **Observability**, and in the admin API.

- [Logs](#logs): one log for every service, with search, live tail and export
- [Traces](#traces): where a request's time went
- [Dashboards](#dashboards): requests, errors and latency percentiles per service and route, auth, database, functions, realtime, webhooks, servers
- [Metrics API](#metrics-api)
- [Alerts](#alerts): rules, channels, incidents
- [Log drains](#log-drains): Datadog, Grafana Loki, OpenTelemetry, S3, any HTTP endpoint
- [Health](#health) and the [performance advisor](#performance-advisor)
- [Status page](#status-page)
- [Usage](#usage)
- [Support bundle](#support-bundle)
- [Settings](#settings) and [permissions](#permissions)

## Logs

Every request to every service is logged (`bauta.logs`): time, service, level, event, request id, trace id, method, route, path (with credentials removed), status, duration, bytes in and out, user, role, IP address, user agent. Other events are logged too:

| Service     | Events                                                                                                                                                                                                                                             |
| ----------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `auth`      | `auth.signup`, `auth.login.<method>`, `auth.refresh`, `auth.oauth`, `auth.mfa.verify`, `auth.recover`...                                                                                                                                           |
| `security`  | `security.<kind>`: blocked IPs, attacks, rate limits, rejected tokens (with severity)                                                                                                                                                              |
| `functions` | `function.invoke`: status, duration, cold start, number of console lines and outbound calls                                                                                                                                                        |
| `webhooks`  | `webhook.delivered`, `webhook.failed`, `webhook.dead`, with latency and destination host                                                                                                                                                           |
| `system`    | `system.start`, `alert.firing`, `alert.resolved`                                                                                                                                                                                                   |
| `postgres`  | PostgreSQL's own server log: `postgres.error`, `postgres.slow_query`, `postgres.connection`... (below)                                                                                                                                             |
| `pipelines` | `pipeline.created`, `.started`, `.stopped`, `.status`, `.batch` (changes, transactions, duration), `.copy_started`, `.copy_done`, `.table_error`, `.error` (each retry, with the attempt and wait), `.recovered`, `.paused`, `.resumed`, `.resync` |
| `replicas`  | `replica.status` (healthy, lagging, unreachable, with the lag) and `replica.read_failed`                                                                                                                                                           |

**Country.** Set `LOG_COUNTRY_HEADER` (Settings → Logs) to the header your CDN or proxy sets, such as `cf-ipcountry`, `cloudfront-viewer-country` or `x-vercel-ip-country`, and each logged request records the client's country in `data.country`. Set it only when every request comes through that proxy: anyone can send the header.

**Storage cache.** The storage access log records whether a read came from a cache: `hit` or `miss` for image renders, `revalidated` for a 304, and `miss` for any other download served in full (what a CDN in front of BautaBase passes through).

Levels: `error` (5xx and failures), `warn` (4xx, retries), `info`. Health probes and Studio's static files are not logged unless they fail. Entries are written in batches, so logging adds no database round trip to requests, and kept `LOG_RETENTION_DAYS` (7); use a [log drain](#log-drains) to keep them longer.

**Explorer** (Observability → Logs, or `GET /admin/v1/logs`): filter by time range, service, level (`warn` means warnings and errors), event (`auth.*`), status (`404` or `5xx`), request id, trace id, user id, IP address, and text (path, message, data). Click an entry for all its fields and its trace. **Live** shows new entries as they arrive. **CSV** / **NDJSON** download the filtered log (up to 10,000 entries; `GET /admin/v1/logs/export?format=`). The explorer also shows the volume and errors over the period (`GET /admin/v1/logs/histogram`), can list only entries slower than a number of milliseconds (`min_duration_ms`) and sort them slowest first (`sort=duration`), and shows the **top values** of a field among the filtered entries, with error counts, egress and average duration (`GET /admin/v1/logs/top?by=path|route|ip|user_id|status|event|service|user_agent|role|method`). Time ranges: `10m`, `15m`, `30m`, `1h`, `3h`, `6h`, `24h`, `7d`, `14d`, `28d`, `30d`, or any `from`/`to` up to 400 days.

### PostgreSQL's server log

Errors, slow statements, connections, checkpoints and autovacuum runs from PostgreSQL's own log are read every 10 seconds into the same log (service `postgres`), by one server at a time, continuing where it stopped. `POSTGRES_LOG_SOURCE`:

| Value  | Reads                                                                                                                                   |
| ------ | --------------------------------------------------------------------------------------------------------------------------------------- |
| `auto` | `POSTGRES_LOG_DIR` if set, otherwise through SQL (`pg_ls_logdir`, `pg_read_binary_file`; needs `pg_monitor` and `pg_read_server_files`) |
| `dir`  | Files in `POSTGRES_LOG_DIR` (a volume shared with PostgreSQL)                                                                           |
| `sql`  | Through SQL only                                                                                                                        |
| `off`  | Nothing                                                                                                                                 |

PostgreSQL needs `logging_collector = on`; `stderr`, `csvlog` and `jsonlog` files are understood (with `DETAIL`, `HINT`, `STATEMENT` and `CONTEXT` lines kept with their message). Statements slower than `log_min_duration_statement` become `postgres.slow_query` with their duration. With statement logging (`log_statement = 'all'` or `'mod'`), each statement is `postgres.statement`, and every statement line carries its SQL command in `data.command` (`COMMIT`, `BEGIN`, `INSERT`, `CREATE TABLE`...; `END` counts as `COMMIT`). Replication messages (slots, WAL senders, logical decoding, standbys) are `postgres.replication`. Observability → Log queries shows whether the log is read and why not, and **Read now** reads it at once (`GET /admin/v1/logs/sources`, `POST /admin/v1/logs/sources/postgres/read`).

### SQL over logs

Observability → Log queries (`POST /admin/v1/logs/sql` with `sql` and a time range) runs one read-only `SELECT` over the log views in the `bauta_logs` schema: `logs`, `api_logs`, `auth_logs`, `storage_logs`, `realtime_logs`, `postgres_logs`, `security_logs`, `webhook_logs`, `admin_logs`, `function_logs`, `requests` (per-minute statistics), `metrics`, `spans`, `cron_runs`, `pipeline_logs`, `replica_logs`, `pooler_logs` (the connection pooler), `custom_logs` (your own events, below), `auth_audit` (the auth audit trail) and `storage_access` (the storage access log, with its cache column). `:since` and `:until` stand for the chosen range. Queries run as the `bauta_log_reader` role, which can read those views and nothing else, for 15 seconds at most, and return up to 10,000 rows; an administrator with `sql:read` can also read other tables (for example to join with `auth.users`). A result with a label and a number is also drawn as a chart.

33 **templates** cover common questions (pooler events and clients, your own events, auth audit logs, recent errors, errors by service, 5xx responses only, REST requests (Data API traffic under `/rest/v1`, per table), requests per hour, slowest routes, status codes, top paths and IPs, egress, failed sign-ins, sign-ups per day, downloads, function errors and durations, Postgres errors, slow queries, commits, commits by user, statements by command, error count by user, requests by geography, storage top cache misses, pipeline events and throughput, replication events, security events, realtime errors, failed cron runs; `GET /admin/v1/logs/templates`), and queries can be **saved** under a name (`/admin/v1/logs/queries`).

### Your own events

Apps can send their own events into the logs and query them like the rest (the logs warehouse): `POST /admin/v1/logs/events` with a `collection` (lowercase letters, digits and `_`) and `events`, one or a list of up to 1,000, each with an optional `event` name, `level` (`debug`, `info`, `warn`, `error`), `message`, `data` (an object of up to 32 KiB) and `at` (a time in the last 30 days). They answer 202 and appear in the `custom_logs` view, with a `collection` column, and in the Logs explorer as service `custom`. Sending needs the service key or an admin token with Project write (`alerts:write`).

```bash
curl -X POST "$BAUTA_URL/admin/v1/logs/events" -H "apikey: $SERVICE_KEY" -H 'content-type: application/json' \
  -d '{"collection":"checkout","events":[{"event":"order.paid","data":{"order":1,"amount":25}}]}'
```

## Reports

A report is a page of charts you keep (Observability → Reports, `/admin/v1/reports`). Each chart is one of:

- **Traffic**: requests, server errors, error rate, average response time or egress, for every service or one.
- **A metric**: any [metric](#metrics-api), averaged, maximum or summed per interval.
- **A SQL query over logs**: the first column is the label, the second the value; or shown as a table.

`GET /admin/v1/reports/{id}/data?range=` computes every chart for a period; a chart that fails reports its error without stopping the others. New reports can start from a traffic preset. Reading reports needs `metrics:read` (and `logs:read` for SQL charts); changing them needs `alerts:write`.

## Traces

Each request carries a [W3C trace context](https://www.w3.org/TR/trace-context/): the `traceparent` header is accepted from the caller (so a trace can start in your app) or created, and returned in the response. Database queries add spans (every query slower than 20 ms, and a count and total for the others), and Edge Functions continue the trace: they receive `traceparent`, and their invocation becomes a span with its outbound calls.

Spans are stored for requests that failed (5xx), took `TRACE_SLOW_MS` (1 s) or longer, were sampled (`TRACE_SAMPLE_RATE`, 1%), arrived with the sampled flag set, or were sent with `X-Bauta-Trace: 1` by an administrator. `GET /admin/v1/traces/{trace id or request id}` returns the spans (Studio shows them as a waterfall) and every log entry of the request.

The trace is carried further:

- **Browsers** may send `traceparent` and `tracestate` (allowed by CORS), and can read the `traceparent` answered.
- **Postgres**: a request's transaction has `application_name` set to `bauta 00-<trace>-<span>-<flags>`, so a slow or blocked query in `pg_stat_activity`, Database → Queries, or the Postgres log (`%a` in `log_line_prefix`) can be tied to its request. Your SQL can read it with `current_setting('application_name')`.
- **Database webhooks**: a delivery queued by a request's change records that request's `traceparent`, sends a `traceparent` header continuing the trace, and is a `webhook <name>` span in it (stored when the trace is sampled or the delivery fails). Changes made outside a request (jobs, SQL from psql) start no trace.
- **Realtime**: each channel join is a `realtime join <topic>` span in the trace of the request that opened the connection.

A request span's parent is the caller's span, when the caller sent one.

### OTLP export

Stored spans can also be sent to an OpenTelemetry collector (Jaeger, Tempo, Honeycomb, Datadog, Grafana Cloud…) over OTLP/HTTP JSON, set with the standard variables: `OTEL_EXPORTER_OTLP_TRACES_ENDPOINT` (the full URL), or `OTEL_EXPORTER_OTLP_ENDPOINT` (`/v1/traces` is added); `OTEL_EXPORTER_OTLP_HEADERS` (`key=value,…`, values URL-encoded, e.g. `x-honeycomb-team=…`); `OTEL_SERVICE_NAME` (`bauta`). Each server sends its own spans every 5 seconds in batches; when the collector fails they are kept for the next attempt (up to 10,000; older ones are dropped and counted). The same spans are exported as are stored, so `TRACE_SAMPLE_RATE` and the other rules above decide both. `GET /admin/v1/observability/trace-export` shows whether it is on, what was sent, what is queued or dropped, and the last error (the endpoint without credentials).

## Dashboards

Each has a time range (15 minutes to 90 days, or `from`/`to`) and, for requests, the same figures for the previous period of equal length.

| Dashboard      | API                                       | Shows                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| -------------- | ----------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Overview       | `/admin/v1/observability/overview`        | Requests by status class, server and client error rates, p50/p95/p99 latency over time, the latency histogram (`totals.histogram`: requests per bucket, `le_ms` its upper bound), data out, per service; the health score and firing alerts                                                                                                                                                                                           |
| Service tiles  | `/admin/v1/observability/kpis`            | What Studio's Overview shows per service: function invocations, errors and p95; realtime connections now (null when the newest sample is over five minutes old) and at peak; webhook deliveries, a minute, failed and waiting; workflow runs and failures; sign-ins and failed sign-ins; database cache hit, wraparound and replica lag (null with no replica)                                                                        |
| API & services | `/admin/v1/observability/services/{name}` | Per route: requests, errors, p50/p90/p95/p99, data out; status classes; the [breakdown](#api-breakdown) by table, credential and client                                                                                                                                                                                                                                                                                               |
| Storage        | `/admin/v1/observability/storage`         | Shown on API & services for `storage`: bytes and objects per bucket, bytes uploaded and downloaded per bucket and over time, the storage error rate, operations with p95, image transformation cache hits (from `storage.access_log`)                                                                                                                                                                                                 |
| Auth           | `/admin/v1/observability/auth`            | Sign-ups, sign-ins by method (succeeded and failed), refreshes, OAuth, MFA, recoveries, the new-account funnel, DAU/WAU/MAU, users per provider                                                                                                                                                                                                                                                                                       |
| Database       | `/admin/v1/observability/database`        | Connections (also by role and application), commits, cache hit rate, lock waits, longest query, size; the built-in pooler's clients, server connections, waiting clients and transactions; WAL written, checkpoints forced by WAL volume, disk reads and writes, temporary files, dead rows awaiting vacuum, transaction ID age; queries running now, blocked queries, top statements (`pg_stat_statements`), the performance advisor |
| Functions      | `/admin/v1/observability/functions`       | Invocations, errors, cold starts, p50/p95 and slowest durations per function; running instances                                                                                                                                                                                                                                                                                                                                       |
| Realtime       | `/admin/v1/observability/realtime`        | Connections, subscriptions, messages in and out, joins, errors per minute                                                                                                                                                                                                                                                                                                                                                             |
| Webhooks       | `/admin/v1/observability/webhooks`        | Per destination: success rate, retries, p50/p95 latency, last success and error; error codes; the queue (waiting, retrying, delayed, given up)                                                                                                                                                                                                                                                                                        |
| Servers        | `/admin/v1/observability/infrastructure`  | Every server: up or down, CPU, memory, event loop delay, free disk, connection pool                                                                                                                                                                                                                                                                                                                                                   |

Request figures come from per-minute statistics (`bauta.request_stats`) with a latency histogram, so dashboards stay fast over months (`METRICS_RETENTION_DAYS`, 90). Percentiles are estimated from the histogram's buckets (1, 2, 5, 10, 25, 50, 100, 250, 500 ms, 1, 2.5, 5, 10, 30 s). Storage also has its own dashboards under Storage → Usage. Each dashboard has a **Go to logs** button: the Logs tab filtered to that service, with the same time range. The range picker offers 10 minutes to 30 days, including 28 days, and a custom range.

## Metrics API

Each server samples every minute (`bauta.metric_points`): `process_cpu_percent`, `process_memory_rss_bytes`, `process_heap_used_bytes`, `event_loop_delay_p99_ms`, `db_pool_total|idle|waiting`, `disk_free_bytes` and `disk_free_percent` (labels `dir`: `storage`, `backups`), `realtime_connections`, `realtime_connections_percent` (of `REALTIME_MAX_CONNECTIONS`), `realtime_subscriptions`, `realtime_*_per_min`, `realtime_authz_per_min`, `realtime_authz_denied_per_min`, `realtime_authz_p95_ms` and `realtime_authz_avg_ms` (channel authorization checks), `function_instances`. One server also records `db_connections` (by `state`), `db_connections_total|max|percent`, `db_lock_waits`, `db_longest_query_seconds`, `db_size_bytes`, `db_cache_hit_percent`, `db_commits|rollbacks|deadlocks_per_min`, `storage_bytes`, `storage_objects` and `auth_users` (node `project`).

The database server's own work comes from Postgres's statistics views, as rates per minute between samples: `db_wal_bytes_per_min`, `db_wal_records_per_min`, `db_wal_buffers_full_per_min` (`pg_stat_wal`); `db_checkpoints_timed_per_min`, `db_checkpoints_requested_per_min` (checkpoints forced by WAL volume, a sign that `max_wal_size` is small for the write load) and `db_checkpoint_buffers_per_min` (`pg_stat_checkpointer` on Postgres 17, `pg_stat_bgwriter` before); `db_io_read_bytes_per_min`, `db_io_write_bytes_per_min`, `db_io_fsyncs_per_min` (`pg_stat_io`, Postgres 16+); `db_temp_bytes_per_min` and `db_temp_files_per_min` (queries that spilled to disk: raise `work_mem` or fix the query). And levels: `db_xid_age` and `db_xid_wraparound_percent` (the age of the database's oldest unfrozen transaction ID, against the limit of about 2.1 billion at which Postgres stops accepting writes), and `db_dead_rows_percent` (dead rows as a share of all rows in the project's tables: Postgres's estimate of what vacuum has yet to reclaim). A counter reset (`pg_stat_reset`, a restart) skips one sample; a view the server doesn't have is left out. The host's CPU, memory and disk are on the Servers dashboard when BautaBase runs on the database host; for a separate database host, use that host's own monitoring (for example `node_exporter`).

## API breakdown

Every request is also counted by what it was for, per minute (`bauta.api_breakdown`, kept for `METRICS_RETENTION_DAYS` and split by day):

- **table**: the REST table, the RPC function (`rpc:<name>`) or the storage bucket (`bucket:<name>`). A request for a table that does not exist (404) is not counted.
- **key**: the credential, as in [behavioural baselines](#behavioural-baselines): `api_key:<id>` (shown with its name), `token:<id>`, `member:<id>`, `service_role`, `role:anon`, `role:authenticated`.
- **client**: the user agent's product and major version: `supabase-js/2`, `Chrome/131`, `Safari/18`, `curl/8`, `python-httpx/0`, or else the first product it names.

Each server keeps at most 300 values of each a minute; the rest are counted as `(other)`. `GET /admin/v1/observability/breakdown?by=table|key|client&hours=24&limit=50` returns the top values with requests, server errors, the average duration and bytes out; Studio shows it under Observability → API & services.

- `GET /admin/v1/observability/metrics` lists the metrics.
- `GET /admin/v1/observability/metrics?name=disk_free_percent&labels={"dir":"storage"}&range=7d&agg=min&by_node=true` returns a series.
- Prometheus: `GET /metrics` (counters and histograms of this server).

## Alerts

A rule measures something over a window and fires when it crosses its threshold (above, or below for free disk space). Rules are checked every minute by one server.

| Kind                                                                           | Measures                                                                                                                |
| ------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------- |
| `error_rate` (`service`, `min_requests`)                                       | % of requests answered 5xx                                                                                              |
| `latency_p95` (`service`)                                                      | p95 latency in ms                                                                                                       |
| `failed_logins`                                                                | Failed sign-ins                                                                                                         |
| `security_events` (`min_severity`, 4 by default)                               | Sentinel events at or above a severity                                                                                  |
| `function_errors` (`function`)                                                 | Failed invocations                                                                                                      |
| `webhook_dead`, `webhook_backlog`                                              | Deliveries given up / waiting                                                                                           |
| `disk_free_percent`                                                            | Lowest free disk space (below the threshold fires)                                                                      |
| `db_connections_percent`, `db_lock_waits`, `db_longest_query_seconds`          | Database saturation                                                                                                     |
| `db_xid_wraparound_percent`                                                    | Transaction ID age, % of the wraparound limit (vacuum is not freezing; alert at, say, 50)                               |
| `db_dead_rows_percent`                                                         | Dead rows awaiting vacuum, % of all rows                                                                                |
| `db_temp_bytes_per_min`                                                        | Bytes of temporary files written per minute (queries spilling to disk)                                                  |
| `event_loop_delay`                                                             | A server's event loop delay (p99, ms)                                                                                   |
| `backup_age_hours`                                                             | Hours since the last successful backup                                                                                  |
| `pitr_streaming`                                                               | 1 while point-in-time recovery is on and its WAL stream is not running (threshold 0)                                    |
| `wal_slot_retained_bytes`                                                      | Bytes of WAL the database server keeps for the PITR replication slot (it grows while the stream is down)                |
| `replica_lag_bytes`                                                            | Bytes the furthest streaming replica is behind in replay (0 without replicas)                                           |
| `drill_age_days`                                                               | Days since a recovery drill last proved recovery exact (1000000 when none has)                                          |
| `servers_down`                                                                 | Servers that stopped reporting                                                                                          |
| `db_size_bytes`, `storage_bytes`, `monthly_active_users`, `egress_bytes_month` | Usage limits                                                                                                            |
| `log_count` (`service`, `level`, `event`)                                      | Log entries matching a filter, e.g. `event: "security.blocked"`                                                         |
| `audit_actions` (`action`, `actor`, `target`)                                  | Audit log entries matching, e.g. `action: "member.role.*"` with threshold 0 (any); needs `audit:read`                   |
| `realtime_connections_percent`                                                 | Realtime connections as a % of the limit                                                                                |
| `realtime_authz_p95`, `realtime_authz_denied`                                  | Channel authorization time (p95, ms) / refused joins                                                                    |
| `database_unavailable`                                                         | 1 when the database is unreachable, in recovery, read-only, or near transaction ID wraparound                           |
| `cron_failures`                                                                | Failed SQL cron runs and scheduled function runs                                                                        |
| `leaked_secret_keys`                                                           | Secret API keys marked leaked and not yet revoked ([api-access.md](api-access.md#leaked-secret-keys))                   |
| `slo_burn_rate` (`slo`)                                                        | An SLO's error budget burn rate ([SLOs](#slos))                                                                         |
| `error_groups_new` (`source`)                                                  | Error groups new or regressed in the window ([Errors](#errors))                                                         |
| `queue_backlog`, `queue_oldest_age_seconds` (`queue`)                          | Messages waiting in the deepest queue (or the one named) / age of its oldest message, from the per-minute queue samples |
| `workflow_failure_rate` (`workflow`, `min_runs`)                               | % of finished workflow runs that failed (not judged until `min_runs`, 5 by default, have finished)                      |
| `cdn_purges_failing`                                                           | CDN purges that failed and are waiting to be retried                                                                    |

When a rule fires, an **incident** opens and its **channels** are told; while it keeps firing nothing more is sent; when it comes back, the incident resolves and the channels are told again. Channels:

| Kind        | Target                    | Sends                                                                                                              |
| ----------- | ------------------------- | ------------------------------------------------------------------------------------------------------------------ |
| `email`     | Up to 20 addresses        | Through the project's mail settings                                                                                |
| `webhook`   | URL                       | JSON, signed with the channel's own secret (shown once): `X-Bauta-Signature: t=…,v1=HMAC-SHA256(secret, "t.body")` |
| `slack`     | Incoming webhook URL      | A message                                                                                                          |
| `discord`   | Webhook URL               | A message                                                                                                          |
| `teams`     | Incoming webhook URL      | A message                                                                                                          |
| `pagerduty` | Integration (routing) key | Events API v2: trigger, then resolve (same dedup key)                                                              |

Targets are stored encrypted and never returned; URLs on private networks are refused (as for webhooks). **Send a test** checks a channel. Firing and resolution are also in the log (`alert.firing`, `alert.resolved`).

### Silences

A **silence** keeps the channels quiet for one rule, every rule of a severity, or every rule, for up to 30 days (planned maintenance, a known outage at a provider). While it lasts, incidents still open and are recorded (marked silenced, logged as `alert.silenced`), but nobody is told. If a rule still fires when its silence ends, its channels are told then; an incident that opens and resolves inside a silence sends nothing. A silence needs a reason, can start later, and can be ended early; both are in the audit log (`alert.silence`, `alert.unsilence`). Studio: Observability → Alerts → New silence. API: `GET /admin/v1/alerts/silences` (`all=true` for past ones), `POST` (`rule_id` or `severity` or neither, `duration_minutes` or `ends_at`, `starts_at`, `reason`), `DELETE /admin/v1/alerts/silences/{id}`.

### Incidents

An incident can be **acknowledged** (it records who and when, and assigns the incident to them if nobody is), **assigned** to someone else, given **notes** (a timeline of what was tried), and **resolved** by hand (if its rule still fires at the next check, a new incident opens). A rule's **runbook link** is copied onto each incident it opens and can be changed on the incident. Every change is in the audit log (`incident.acknowledge`, `incident.update`, `incident.note`, `incident.resolve`). Studio: Observability → Alerts, click an incident. API: `GET /admin/v1/alerts/incidents/{id}`, `POST …/acknowledge`, `PATCH` (`assignee`, `runbook_url`), `POST …/notes` (`text`), `POST …/resolve`.

## SLOs

A service level objective says what share of requests must be good over a rolling window (1 to 90 days, at most `METRICS_RETENTION_DAYS`):

- **availability**: not answered with a server error (5xx);
- **latency**: answered within `latency_ms`, one of the bounds the request histogram counts in (25, 50, 100, 250, 500, 1000, 2500, 5000 ms…).

An SLO can cover all requests, one `service` (`rest`, `auth`, `storage`, `functions`…), or routes starting with a `route_prefix`. It is measured from the per-minute request counts every server records, so it covers every server.

| Figure                 | Meaning                                                                                                                                         |
| ---------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------- |
| SLI                    | % good over the window                                                                                                                          |
| Error budget           | The share allowed to be bad (100% − objective). **Left**: 1 − bad share ÷ budget (100% untouched, 0 spent, below 0 overspent)                   |
| Requests left          | Bad requests the budget still allows at the window's volume                                                                                     |
| Burn rate (1h, 6h, 3d) | Bad share over that period ÷ budget. 1× spends the budget exactly over the window; 14.4× over an hour spends 2% of a 30-day budget in that hour |

**Burn alerts** adds the two rules the Google SRE workbook recommends: **fast burn**, 14.4× over 1 hour (critical), and **slow burn**, 6× over 6 hours (warning). An `slo_burn_rate` rule takes the lower of the burn over its window and over a twelfth of it, so a spike that has stopped does not keep paging, and a short blip does not page at all. Pick the rules' channels on the Alerts tab.

One sample per SLO per hour is kept, for the budget history, in a table split by day (dropped whole when older than `METRICS_RETENTION_DAYS`). Studio: Observability → SLOs. API: `GET/POST /admin/v1/slos`, `GET/PATCH/DELETE /admin/v1/slos/{id}` (id or name; `GET` returns the hourly samples, `?hours=`), `POST /admin/v1/slos/{id}/burn-alerts`. Reading needs `metrics:read`, changing `alerts:write`.

## Errors

Unhandled server errors (the ones behind a `500 internal_error`) and functions that throw, fail to load or run out of time are captured with their stack and grouped by **cause**: the error's type and the top stack frames in your code, with line and column numbers, query strings and install paths taken out, so a redeploy keeps the group and two errors thrown at the same place with different ids are one group. Without a stack, the message is used with numbers, ids, quoted values and hex taken out. A function's errors are grouped per function; one that answers 500 by itself is not an error here.

Each group shows its first and last seen, count, the releases it happened in (the server version, or the function version), and its latest occurrences, each linked to its request's trace. **Resolve** a group when it is fixed: if it happens again it reopens as a **regression** (logged as `error.regressed`). **Ignore** a group to keep it out of the open list (it is still counted). The `error_groups_new` alert rule (`source`: `server` or `function`) counts groups that are new or regressed in its window; threshold 0 alerts on any.

Messages and stacks are scrubbed of credentials (bearer tokens, JWTs, keys, passwords in URLs and JSON) before they are stored. At most 20 occurrences a minute are stored per group; every one is counted. Occurrences are kept in a table split by day and dropped whole after `LOG_RETENTION_DAYS`; groups not seen in that time are deleted.

Studio: Observability → Errors. API: `GET /admin/v1/errors` (`status`, `source`, `q`), `GET /admin/v1/errors/{fingerprint}`, `PATCH /admin/v1/errors/{fingerprint}` (`status`: `open`, `resolved` or `ignored`). Reading needs `logs:read`, changing `alerts:write`.

## Log drains

| Kind      | Settings                                                                       | Format                                                               |
| --------- | ------------------------------------------------------------------------------ | -------------------------------------------------------------------- |
| `http`    | `url`; optional secret                                                         | NDJSON; with a secret, `Authorization: Bearer` and an HMAC signature |
| `datadog` | `site` (`datadoghq.com`, `datadoghq.eu`…); secret = API key                    | Datadog Logs intake                                                  |
| `loki`    | `url`; secret = token (or password, with `username`)                           | Loki push API, one stream per service and level                      |
| `otlp`    | `url` of an OpenTelemetry collector; optional secret and `header`              | OTLP/HTTP JSON logs (`/v1/logs`), with trace ids                     |
| `s3`      | `endpoint`, `bucket`, `access_key_id`, `region`, `prefix`; secret = secret key | gzipped NDJSON files by date                                         |

**The audit log as a source.** A drain ships either logs or the audit log (`source: "audit"`), for a SIEM or an archive. An audit drain can be limited to action prefixes (`member.`, `token.`, `settings.`), sends each entry as `service: "audit"` with its actor, target, detail, IP and its `prev_hash` and `hash` in the audit log's [hash chain](security.md#tamper-evident-audit-log) (so the destination keeps anchors that prove the history), and needs `audit:read` to set up.

A drain can be limited to some services and a minimum level. It starts from the moment it is created, ships up to 10,000 entries every 5 seconds in batches of 1,000, and remembers how far it got: a destination that is down is caught up when it comes back, without gaps or duplicates (entries are sent once they are 5 seconds old, so ones still being written are not skipped). Studio shows how far behind each drain is.

## Health

`GET /admin/v1/health` (and the Overview page): a score from 0 to 100, from checks that each say what is wrong and link to where to look: firing alerts, server error rate and p95 latency (15 minutes), backups and their restore tests, security findings, diagnostics, free disk space, database connections, servers that stopped reporting, failed webhook deliveries. A failing check costs 25 points, a warning 8. The database checks (down, not usable) and firing alerts are also advisor rules (Advisors → Health and Rules), so they raise issues and can be turned off or given another level; see [the database advisor](database.md#the-database-advisor).

The **advisor** compares each service's error rate in the last hour with its previous 24 hours and reports those failing much more than usual, with the failing routes and example requests.

## Topology

`GET /admin/v1/topology` (Studio → Topology, and the parts strip on the Overview): every part of this installation with a status, a sentence saying why, and its numbers.

- **Entry and services**: the API gateway and each service (REST, Auth, Storage, Realtime, Edge Functions, Webhooks, Studio and the admin API, GraphQL and other routes), from the request statistics of the last 15 minutes: requests per minute, the share of 5xx responses (over 1% needs attention, over 5% is failing) and p95 latency. A service with no requests is **Idle**, not healthy. Realtime fails when its server is not listening.
- **Data**: the connection pooler (clients, transactions, wait timeouts), the primary database (writable or not, connections against `max_connections`, size), each read replica (its last health check and lag), Redis when Sentinel shares counters through it, and the object store (free disk for local storage).
- **Recovery**: backups (age of the last one and its restore test), point-in-time recovery (WAL streaming and the age of the last WAL) and the off-site copy.
- **Security and servers**: Sentinel (findings, blocked IPs), OPALAVA (connected or not) and every server that reported in the last hour, with BautaBase's CPU and memory on it.

A part BautaBase cannot measure says **Not measured** (for example the free space of an S3 bucket); nothing is shown as healthy without a measurement. The links between parts come with the response (`edges`), with requests per minute where BautaBase counts them.

## Capacity forecasts

`GET /admin/v1/capacity` (Studio → Capacity, and the Overview): for free disk on each server and folder, database connections (hourly peaks against `max_connections`), database size, stored files, users and realtime connections (the busiest server against `REALTIME_MAX_CONNECTIONS`), a straight line fitted by least squares through hourly averages of the sampled metrics (up to 14 days, within the metrics retention). Each item has the current value, the change per day, the value projected in 30 days, and, where there is a limit, the days until it is reached: under 7 days is failing, under 30 needs attention. With less than 24 hours of history there is no forecast and the item says so. A forecast is a trend, not a promise: a launch, an import or a clean-up changes it.

## Index advisor

Advisors → **Indexes**, or `GET /admin/v1/advisors/indexes` (the workload), `POST /admin/v1/advisors/indexes {"measure": true}` (the workload, measured) and `POST /admin/v1/advisors/indexes {"query": "SELECT ..."}` (one query; needs `sql:read`).

BautaBase plans the 50 statements that take the most time in `pg_stat_statements` (statements with `$1` parameters are planned generically, which needs PostgreSQL 16). Where a plan reads a table of 1,000 rows or more by a full scan with a filter, it proposes an index on the filtered columns: equality columns first, then one range column. Tables whose leading column is already indexed are skipped.

The gain is measured, not guessed. When the `hypopg` extension is installed, each index is created as a hypothetical index, which the planner considers but nothing builds, and every request is measured that way (`"method": "hypothetical"`). Without it, a `GET` never builds anything: its suggestions say they are not measured, and **Measure with trial indexes** (a `POST`) measures them. A trial index is built inside a transaction that is always rolled back (`"method": "trial"`), the planner is asked again, and the costs before and after are shown. The response's `measure` says which was used. Suggestions under a 10% gain are left out. The trial build locks writes to that table while it runs (it gives up after 2 seconds of waiting for a lock), so it is skipped on tables over 256 MB, which are proposed without a measured gain. Each suggestion comes with `CREATE INDEX CONCURRENTLY` to run by hand, and **Review and apply** for a plain `CREATE INDEX`. Only `SELECT` statements are analysed; nothing else is planned.

## Behavioural baselines

Studio → **Baselines**, or `GET /sentinel/v1/baselines` (`sentinel:read`).

BautaBase counts requests and failed requests per credential every minute: each admin token, member, API key and the service key, and end users by role (`credential_stats`). From the last 7 days in 15-minute windows (quiet windows count as zero), it learns each route's and each credential's usual volume, its spread and its usual error share, and compares the last 15 minutes with them:

- **requests**: at least 4 spreads above the usual volume (the spread is never taken below the square root of the mean), and at least 30 requests and three times the usual; an error from 8 spreads;
- **errors**: at least 10 failures, and a failing share of at least 20% that is twice the usual share and beyond its noise; an error from 50%;
- **new**: a token or API key with no history that makes 100 requests in 15 minutes.

A series is judged after 24 hours of history and shows **Learning** until then. Every 5 minutes one server records each new deviation (at most once an hour per series and metric) and logs a `security.behaviour_anomaly` event at `warn` or `error`, which alert rules and log drains can use. These complement Sentinel's fixed thresholds: they never block a request.

## Performance advisor

Observability → Database, or `GET /admin/v1/observability/performance`:

- slow queries (with `pg_stat_statements`; otherwise how to enable it);
- foreign keys without an index, with the `CREATE INDEX CONCURRENTLY` to run;
- tables read mostly by full scans;
- indexes that have never been used, with the `DROP INDEX CONCURRENTLY`;
- tables with many dead rows (autovacuum falling behind);
- API routes with a high p95.

## Status page

With `STATUS_PAGE=true`, `/status` (HTML) and `/status.json` show, to anyone, whether the API, Auth, Storage, Realtime, Functions and the database are operational, degraded or down (from the last 15 minutes' error rates and readiness checks), and the incidents of alert rules marked **public**. Nothing else is shown.

## Usage

`GET /admin/v1/usage?month=2026-11`: requests, data in and out, monthly active and new users, database size, stored files, function invocations and time, webhook deliveries, peak realtime connections. Create alert rules on the usage kinds to be told when a limit is passed.

## Support bundle

`GET /admin/v1/support-bundle` (Observability → Usage → Support bundle): a `.tar.gz` with the version, diagnostics, health, the configuration with every secret replaced by `[redacted]` and credentials removed from URLs, database settings and sizes, migrations, servers, recent metrics, alert history, request counts, and the last 24 hours of warnings and errors with IP addresses replaced by a hash. Downloading it is recorded in the audit log.

## Settings

| Variable                   | Default     | Description                                         |
| -------------------------- | ----------- | --------------------------------------------------- |
| `LOG_REQUESTS`             | `true`      | Log every request (statistics are kept either way)  |
| `LOG_IPS`                  | `true`      | Record IP addresses in the log                      |
| `LOG_RETENTION_DAYS`       | `7`         | Log entries and traces                              |
| `METRICS_RETENTION_DAYS`   | `90`        | Request statistics and metric samples               |
| `TRACE_SAMPLE_RATE`        | `0.01`      | Fraction of ordinary requests whose trace is stored |
| `TRACE_SLOW_MS`            | `1000`      | Requests at least this slow have their trace stored |
| `STATUS_PAGE`              | `false`     | Serve the public status page                        |
| `PAGERDUTY_EVENTS_URL`     | PagerDuty's | Events API endpoint                                 |
| `LOG_DRAIN_SETTLE_SECONDS` | `5`         | How old entries must be before drains send them     |

## Permissions

| Permission      | Allows                                                                                  |
| --------------- | --------------------------------------------------------------------------------------- |
| `metrics:read`  | Dashboards, metrics, health, usage, and reading alert rules and drains                  |
| `logs:read`     | Searching and exporting logs, SQL over logs, and traces (they contain user ids and IPs) |
| `alerts:write`  | Creating and changing alert rules, channels and log drains                              |
| `security:read` | The support bundle                                                                      |
