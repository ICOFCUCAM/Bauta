-- Webhook retry policies and replays (design 12).
-- Each webhook has its own retry policy; replays are counted so receivers and operators can tell a
-- replayed delivery from a first attempt.

ALTER TABLE stopalava.webhooks
  ADD COLUMN IF NOT EXISTS max_attempts        int NOT NULL DEFAULT 8     CHECK (max_attempts BETWEEN 1 AND 20),
  ADD COLUMN IF NOT EXISTS backoff_seconds     int NOT NULL DEFAULT 10    CHECK (backoff_seconds BETWEEN 1 AND 3600),
  ADD COLUMN IF NOT EXISTS max_backoff_seconds int NOT NULL DEFAULT 3600  CHECK (max_backoff_seconds BETWEEN 1 AND 86400),
  ADD COLUMN IF NOT EXISTS timeout_ms          int NOT NULL DEFAULT 10000 CHECK (timeout_ms BETWEEN 1000 AND 30000);

ALTER TABLE stopalava.webhook_deliveries
  ADD COLUMN IF NOT EXISTS replays     int NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS replayed_at timestamptz;
