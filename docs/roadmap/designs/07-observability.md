# Design 07: Observability

Register items: ST-OBS-01 to ST-OBS-18, X-12, OPS-15 to OPS-21, OPS-33, AUTH-22, ST-AUTH-07, RT-05, FN-07, FN-13, ST-FN-06, ST-FN-07, WH-01, WH-09, WH-10, SEC-13, ST-HOME-02, ST-HOME-05, ECO-15, ECO-16 (build order #8). The user guide is [docs/observability.md](../../observability.md).

## Goal

> One place to see how every service is doing and why: what happened (logs), where the time went (traces), how things trend (dashboards), when to act (alerts), and how to take it elsewhere (drains), without adding latency to requests or an external system to run.

## 1. Three stores, sized for their job

| Table                     | Written                                                                                                    | Read by                            | Kept                     |
| ------------------------- | ---------------------------------------------------------------------------------------------------------- | ---------------------------------- | ------------------------ |
| `stopalava.logs`          | Every request and event, batched (1 s)                                                                     | Explorer, traces, drains, advisors | `LOG_RETENTION_DAYS`     |
| `stopalava.request_stats` | Per minute, route, status class, with a latency histogram; each server adds its counts every 30 s (upsert) | Dashboards, alerts, health, usage  | `METRICS_RETENTION_DAYS` |
| `stopalava.metric_points` | Every minute per server, plus one project-wide sample (advisory lock)                                      | Dashboards, alerts, metrics API    | `METRICS_RETENTION_DAYS` |

Dashboards over months read rollups, not millions of log rows. Percentiles come from summed histograms (linear interpolation inside a bucket), which compose across servers and minutes, unlike averages of percentiles.

## 2. Logging without cost to the request

Hooks registered first (`onRequest`, `onResponse`) capture every request, including refused ones. Rows go to an in-memory buffer flushed every second or at 500 rows with one `INSERT … SELECT FROM jsonb_to_recordset`; rollups are counted in memory. A failed write is reported, never retried into the request path. URLs are redacted (`apikey`, tokens, codes, S3 signatures) before they are stored.

## 3. Traces

`AsyncLocalStorage` holds the request's trace context, entered in the first `onRequest` hook, so every later hook and the handler see it. The database wrapper reports every query's duration (plain queries, and queries inside RLS transactions through a proxy on the client); slow ones become spans, the rest a count. Functions receive a child `traceparent`, and their invocation (finishing after the response for streams) is added as a detached span with its outbound calls. Storing every span would cost more than the request, so spans are kept only for errors, slow, sampled, parent-sampled or administrator-requested requests; the log row always has the trace id.

## 4. Alerts

Rules are rows; one server evaluates them each minute (advisory lock). An incident is the unit of notification: opened once, resolved once, with peak and last values. Channel targets are sealed with a key derived from the server secret; webhook channels get their own signing secret. Outbound requests go through the SSRF-guarded fetch (DNS answers checked at connect time, redirects re-checked).

## 5. Drains

Each drain has a cursor (last log id shipped). Log ids are assigned at insert but become visible at commit, so a drain only reads up to the highest id older than `LOG_DRAIN_SETTLE_SECONDS`; with batch commits taking well under a second, a lower id can't appear behind the cursor. A failure keeps the cursor, records the error, and the next round retries from there. Formats are built in (NDJSON, Datadog, Loki, OTLP JSON, gzipped S3 objects); no agent or SDK.

## 6. Health, advisors, status

The health score aggregates checks that each carry the reason and a link. The error advisor compares a service's last hour with its previous day. The performance advisor reads PostgreSQL's statistics views (and `pg_stat_statements` when present) and proposes exact SQL. The status page is opt-in and shows only component states and incidents of rules marked public.

## 7. Security and privacy

- Logs contain user ids and IP addresses: reading them needs `logs:read`, separate from `metrics:read` (aggregates only). `LOG_IPS=false` stops recording IPs.
- Exports and support bundles are audited. Bundles redact secrets by key name and URL credentials, and hash IP addresses.
- Every channel and drain destination is validated against private networks.

## Not in this stage

- Alert rules on arbitrary SQL, and anomaly detection beyond the error-rate advisor.
- Traces for background work (webhook deliveries, schedules) linked to the request that caused it.
- Exporting traces to OTLP (logs only).
- Per-request memory measurement for functions (the configured limit is shown).
