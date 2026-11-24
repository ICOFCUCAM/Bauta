-- 0016: observability (design 07): one log for every service, per-minute request rollups with
-- latency histograms, sampled metrics, request traces, alerts with channels and incidents, and
-- log drains.

-- Every service's events, in one place: HTTP requests, sign-ins, security events, function
-- invocations, webhook deliveries, realtime connections, system events. Kept LOG_RETENTION_DAYS.
CREATE TABLE stopalava.logs (
  id          bigserial PRIMARY KEY,
  at          timestamptz NOT NULL DEFAULT now(),
  service     text NOT NULL,          -- api | auth | storage | realtime | functions | database | security | webhooks | admin | system
  level       text NOT NULL DEFAULT 'info' CHECK (level IN ('debug', 'info', 'warn', 'error')),
  event       text NOT NULL,          -- http | auth.login | security.blocked | function.invoke | ...
  request_id  text,
  trace_id    text,
  method      text,
  route       text,
  path        text,
  status      int,
  duration_ms real,
  bytes_in    bigint,
  bytes_out   bigint,
  user_id     uuid,
  role        text,
  ip          text,
  user_agent  text,
  message     text,
  data        jsonb NOT NULL DEFAULT '{}'
);
CREATE INDEX logs_at_idx ON stopalava.logs (at);
CREATE INDEX logs_service_at_idx ON stopalava.logs (service, at);
CREATE INDEX logs_request_idx ON stopalava.logs (request_id) WHERE request_id IS NOT NULL;
CREATE INDEX logs_trace_idx ON stopalava.logs (trace_id) WHERE trace_id IS NOT NULL;
CREATE INDEX logs_user_idx ON stopalava.logs (user_id, at) WHERE user_id IS NOT NULL;
CREATE INDEX logs_errors_idx ON stopalava.logs (at) WHERE level IN ('warn', 'error');

-- Request counts per minute, route and status class, with a latency histogram (milliseconds,
-- bucket upper bounds in stopalava.latency_buckets()). Dashboards read these, not the raw log,
-- so they stay fast over months. Each server adds its own counts (upsert).
CREATE TABLE stopalava.request_stats (
  minute       timestamptz NOT NULL,
  service      text NOT NULL,
  route        text NOT NULL,
  method       text NOT NULL,
  status_class smallint NOT NULL,     -- 2, 3, 4, 5
  count        bigint NOT NULL,
  bytes_in     bigint NOT NULL DEFAULT 0,
  bytes_out    bigint NOT NULL DEFAULT 0,
  duration_sum double precision NOT NULL DEFAULT 0,
  buckets      bigint[] NOT NULL,
  PRIMARY KEY (minute, service, route, method, status_class)
);
CREATE INDEX request_stats_service_idx ON stopalava.request_stats (service, minute);

-- Sampled measurements (every minute per server): CPU, memory, event loop, disks, connection
-- pools, realtime, functions...
CREATE TABLE stopalava.metric_points (
  at     timestamptz NOT NULL DEFAULT now(),
  node   text NOT NULL,
  name   text NOT NULL,
  labels jsonb NOT NULL DEFAULT '{}',
  value  double precision NOT NULL
);
CREATE INDEX metric_points_name_idx ON stopalava.metric_points (name, at);
CREATE INDEX metric_points_at_idx ON stopalava.metric_points (at);

-- Spans of traced requests (errors, slow requests, a sample, and requests that asked to be traced).
CREATE TABLE stopalava.spans (
  trace_id    text NOT NULL,
  span_id     text NOT NULL,
  parent_id   text,
  name        text NOT NULL,
  service     text NOT NULL,
  start_at    timestamptz NOT NULL,
  duration_ms real NOT NULL,
  status      text NOT NULL DEFAULT 'ok' CHECK (status IN ('ok', 'error')),
  attrs       jsonb NOT NULL DEFAULT '{}',
  PRIMARY KEY (trace_id, span_id)
);
CREATE INDEX spans_start_idx ON stopalava.spans (start_at);

-- Where alerts go. Targets (webhook URLs, e-mail addresses, integration keys) are sealed.
CREATE TABLE stopalava.alert_channels (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name          text NOT NULL,
  kind          text NOT NULL CHECK (kind IN ('email', 'webhook', 'slack', 'discord', 'teams', 'pagerduty')),
  target_sealed text NOT NULL,
  created_at    timestamptz NOT NULL DEFAULT now(),
  last_sent_at  timestamptz,
  last_error    text
);

CREATE TABLE stopalava.alert_rules (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name        text NOT NULL,
  kind        text NOT NULL,
  params      jsonb NOT NULL DEFAULT '{}',
  threshold   double precision NOT NULL,
  window_min  int NOT NULL DEFAULT 5 CHECK (window_min BETWEEN 1 AND 1440),
  severity    text NOT NULL DEFAULT 'warning' CHECK (severity IN ('info', 'warning', 'critical')),
  channels    uuid[] NOT NULL DEFAULT '{}',
  enabled     boolean NOT NULL DEFAULT true,
  -- Shown on the public status page while it fires.
  public      boolean NOT NULL DEFAULT false,
  created_at  timestamptz NOT NULL DEFAULT now(),
  last_value  double precision,
  last_checked_at timestamptz
);

CREATE TABLE stopalava.alert_incidents (
  id                 bigserial PRIMARY KEY,
  rule_id            uuid REFERENCES stopalava.alert_rules(id) ON DELETE SET NULL,
  rule_name          text NOT NULL,
  severity           text NOT NULL,
  started_at         timestamptz NOT NULL DEFAULT now(),
  resolved_at        timestamptz,
  peak_value         double precision,
  last_value         double precision,
  message            text NOT NULL,
  notified_at        timestamptz,
  notify_errors      jsonb NOT NULL DEFAULT '[]'
);
CREATE INDEX alert_incidents_open_idx ON stopalava.alert_incidents (rule_id) WHERE resolved_at IS NULL;

-- Shipping the log elsewhere. Each drain remembers how far it got (log id).
CREATE TABLE stopalava.log_drains (
  id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name           text NOT NULL,
  kind           text NOT NULL CHECK (kind IN ('http', 'datadog', 'loki', 'otlp', 's3')),
  config         jsonb NOT NULL DEFAULT '{}',
  secret_sealed  text,
  services       text[],               -- NULL: every service
  min_level      text NOT NULL DEFAULT 'info' CHECK (min_level IN ('debug', 'info', 'warn', 'error')),
  enabled        boolean NOT NULL DEFAULT true,
  cursor         bigint NOT NULL DEFAULT 0,
  shipped        bigint NOT NULL DEFAULT 0,
  last_shipped_at timestamptz,
  last_error     text,
  created_at     timestamptz NOT NULL DEFAULT now()
);

-- For function and webhook analytics.
ALTER TABLE stopalava.function_logs ADD COLUMN cold_start boolean, ADD COLUMN trace_id text;
ALTER TABLE stopalava.webhook_deliveries ADD COLUMN last_duration_ms int;
CREATE INDEX webhook_deliveries_created_idx ON stopalava.webhook_deliveries (created_at);
