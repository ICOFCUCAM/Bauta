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

Every request to every service is logged (`stopalava.logs`): time, service, level, event, request id, trace id, method, route, path (with credentials removed), status, duration, bytes in and out, user, role, IP address, user agent. Other events are logged too:

| Service     | Events                                                                                                   |
| ----------- | -------------------------------------------------------------------------------------------------------- |
| `auth`      | `auth.signup`, `auth.login.<method>`, `auth.refresh`, `auth.oauth`, `auth.mfa.verify`, `auth.recover`... |
| `security`  | `security.<kind>`: blocked IPs, attacks, rate limits, rejected tokens (with severity)                    |
| `functions` | `function.invoke`: status, duration, cold start, number of console lines and outbound calls              |
| `webhooks`  | `webhook.delivered`, `webhook.failed`, `webhook.dead`, with latency and destination host                 |
| `system`    | `system.start`, `alert.firing`, `alert.resolved`                                                         |

Levels: `error` (5xx and failures), `warn` (4xx, retries), `info`. Health probes and Studio's static files are not logged unless they fail. Entries are written in batches, so logging adds no database round trip to requests, and kept `LOG_RETENTION_DAYS` (7); use a [log drain](#log-drains) to keep them longer.

**Explorer** (Observability → Logs, or `GET /admin/v1/logs`): filter by time range, service, level (`warn` means warnings and errors), event (`auth.*`), status (`404` or `5xx`), request id, trace id, user id, IP address, and text (path, message, data). Click an entry for all its fields and its trace. **Live** shows new entries as they arrive. **CSV** / **NDJSON** download the filtered log (up to 10,000 entries; `GET /admin/v1/logs/export?format=`).

## Traces

Each request carries a [W3C trace context](https://www.w3.org/TR/trace-context/): the `traceparent` header is accepted from the caller (so a trace can start in your app) or created, and returned in the response. Database queries add spans (every query slower than 20 ms, and a count and total for the others), and Edge Functions continue the trace: they receive `traceparent`, and their invocation becomes a span with its outbound calls.

Spans are stored for requests that failed (5xx), took `TRACE_SLOW_MS` (1 s) or longer, were sampled (`TRACE_SAMPLE_RATE`, 1%), arrived with the sampled flag set, or were sent with `X-Stopalava-Trace: 1` by an administrator. `GET /admin/v1/traces/{trace id or request id}` returns the spans (Studio shows them as a waterfall) and every log entry of the request.

## Dashboards

Each has a time range (15 minutes to 90 days, or `from`/`to`) and, for requests, the same figures for the previous period of equal length.

| Dashboard      | API                                       | Shows                                                                                                                                                                       |
| -------------- | ----------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Overview       | `/admin/v1/observability/overview`        | Requests, server and client error rates, p50/p95/p99 latency, data out, per service; the health score and firing alerts                                                     |
| API & services | `/admin/v1/observability/services/{name}` | Per route: requests, errors, p50/p90/p95/p99, data out; status classes                                                                                                      |
| Auth           | `/admin/v1/observability/auth`            | Sign-ups, sign-ins by method (succeeded and failed), refreshes, OAuth, MFA, recoveries, the new-account funnel, DAU/WAU/MAU, users per provider                             |
| Database       | `/admin/v1/observability/database`        | Connections, commits, cache hit rate, lock waits, longest query, size; queries running now, blocked queries, top statements (`pg_stat_statements`), the performance advisor |
| Functions      | `/admin/v1/observability/functions`       | Invocations, errors, cold starts, p50/p95 and slowest durations per function; running instances                                                                             |
| Realtime       | `/admin/v1/observability/realtime`        | Connections, subscriptions, messages in and out, joins, errors per minute                                                                                                   |
| Webhooks       | `/admin/v1/observability/webhooks`        | Per destination: success rate, retries, p50/p95 latency, last success and error; error codes; the queue (waiting, retrying, delayed, given up)                              |
| Servers        | `/admin/v1/observability/infrastructure`  | Every server: up or down, CPU, memory, event loop delay, free disk, connection pool                                                                                         |

Request figures come from per-minute statistics (`stopalava.request_stats`) with a latency histogram, so dashboards stay fast over months (`METRICS_RETENTION_DAYS`, 90). Percentiles are estimated from the histogram's buckets (1, 2, 5, 10, 25, 50, 100, 250, 500 ms, 1, 2.5, 5, 10, 30 s). Storage has its own dashboards under Storage → Usage.

## Metrics API

Each server samples every minute (`stopalava.metric_points`): `process_cpu_percent`, `process_memory_rss_bytes`, `process_heap_used_bytes`, `event_loop_delay_p99_ms`, `db_pool_total|idle|waiting`, `disk_free_bytes` and `disk_free_percent` (labels `dir`: `storage`, `backups`), `realtime_connections`, `realtime_subscriptions`, `realtime_*_per_min`, `function_instances`. One server also records `db_connections` (by `state`), `db_connections_total|max|percent`, `db_lock_waits`, `db_longest_query_seconds`, `db_size_bytes`, `db_cache_hit_percent`, `db_commits|rollbacks|deadlocks_per_min`, `storage_bytes`, `storage_objects` and `auth_users` (node `project`).

- `GET /admin/v1/observability/metrics` lists the metrics.
- `GET /admin/v1/observability/metrics?name=disk_free_percent&labels={"dir":"storage"}&range=7d&agg=min&by_node=true` returns a series.
- Prometheus: `GET /metrics` (counters and histograms of this server).

## Alerts

A rule measures something over a window and fires when it crosses its threshold (above, or below for free disk space). Rules are checked every minute by one server.

| Kind                                                                           | Measures                                                        |
| ------------------------------------------------------------------------------ | --------------------------------------------------------------- |
| `error_rate` (`service`, `min_requests`)                                       | % of requests answered 5xx                                      |
| `latency_p95` (`service`)                                                      | p95 latency in ms                                               |
| `failed_logins`                                                                | Failed sign-ins                                                 |
| `security_events` (`min_severity`, 4 by default)                               | Sentinel events at or above a severity                          |
| `function_errors` (`function`)                                                 | Failed invocations                                              |
| `webhook_dead`, `webhook_backlog`                                              | Deliveries given up / waiting                                   |
| `disk_free_percent`                                                            | Lowest free disk space (below the threshold fires)              |
| `db_connections_percent`, `db_lock_waits`, `db_longest_query_seconds`          | Database saturation                                             |
| `event_loop_delay`                                                             | A server's event loop delay (p99, ms)                           |
| `backup_age_hours`                                                             | Hours since the last successful backup                          |
| `servers_down`                                                                 | Servers that stopped reporting                                  |
| `db_size_bytes`, `storage_bytes`, `monthly_active_users`, `egress_bytes_month` | Usage limits                                                    |
| `log_count` (`service`, `level`, `event`)                                      | Log entries matching a filter, e.g. `event: "security.blocked"` |

When a rule fires, an **incident** opens and its **channels** are told; while it keeps firing nothing more is sent; when it comes back, the incident resolves and the channels are told again. Channels:

| Kind        | Target                    | Sends                                                                                                                  |
| ----------- | ------------------------- | ---------------------------------------------------------------------------------------------------------------------- |
| `email`     | Up to 20 addresses        | Through the project's mail settings                                                                                    |
| `webhook`   | URL                       | JSON, signed with the channel's own secret (shown once): `X-Stopalava-Signature: t=…,v1=HMAC-SHA256(secret, "t.body")` |
| `slack`     | Incoming webhook URL      | A message                                                                                                              |
| `discord`   | Webhook URL               | A message                                                                                                              |
| `teams`     | Incoming webhook URL      | A message                                                                                                              |
| `pagerduty` | Integration (routing) key | Events API v2: trigger, then resolve (same dedup key)                                                                  |

Targets are stored encrypted and never returned; URLs on private networks are refused (as for webhooks). **Send a test** checks a channel. Firing and resolution are also in the log (`alert.firing`, `alert.resolved`).

## Log drains

| Kind      | Settings                                                                       | Format                                                               |
| --------- | ------------------------------------------------------------------------------ | -------------------------------------------------------------------- |
| `http`    | `url`; optional secret                                                         | NDJSON; with a secret, `Authorization: Bearer` and an HMAC signature |
| `datadog` | `site` (`datadoghq.com`, `datadoghq.eu`…); secret = API key                    | Datadog Logs intake                                                  |
| `loki`    | `url`; secret = token (or password, with `username`)                           | Loki push API, one stream per service and level                      |
| `otlp`    | `url` of an OpenTelemetry collector; optional secret and `header`              | OTLP/HTTP JSON logs (`/v1/logs`), with trace ids                     |
| `s3`      | `endpoint`, `bucket`, `access_key_id`, `region`, `prefix`; secret = secret key | gzipped NDJSON files by date                                         |

A drain can be limited to some services and a minimum level. It starts from the moment it is created, ships up to 10,000 entries every 5 seconds in batches of 1,000, and remembers how far it got: a destination that is down is caught up when it comes back, without gaps or duplicates (entries are sent once they are 5 seconds old, so ones still being written are not skipped). Studio shows how far behind each drain is.

## Health

`GET /admin/v1/health` (and the Overview page): a score from 0 to 100, from checks that each say what is wrong and link to where to look: firing alerts, server error rate and p95 latency (15 minutes), backups and their restore tests, security findings, diagnostics, free disk space, database connections, servers that stopped reporting, failed webhook deliveries. A failing check costs 25 points, a warning 8.

The **advisor** compares each service's error rate in the last hour with its previous 24 hours and reports those failing much more than usual, with the failing routes and example requests.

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

| Permission      | Allows                                                                   |
| --------------- | ------------------------------------------------------------------------ |
| `metrics:read`  | Dashboards, metrics, health, usage, and reading alert rules and drains   |
| `logs:read`     | Searching and exporting logs, and traces (they contain user ids and IPs) |
| `alerts:write`  | Creating and changing alert rules, channels and log drains               |
| `security:read` | The support bundle                                                       |
