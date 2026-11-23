-- 0014: coordinating Sentinel across servers (design 03).

-- Shared counters in fixed windows. UNLOGGED: fast, and losing them in a crash only resets the
-- current windows, which is harmless.
CREATE UNLOGGED TABLE sentinel.counters (
  key           text NOT NULL,
  window_start  bigint NOT NULL,   -- epoch milliseconds, aligned to the window length
  window_ms     int NOT NULL,
  count         bigint NOT NULL DEFAULT 0,
  PRIMARY KEY (key, window_start)
);
CREATE INDEX counters_expiry_idx ON sentinel.counters ((window_start + window_ms));

-- One row per running server: which ones are alive, and how their coordination is doing.
CREATE TABLE sentinel.nodes (
  id          text PRIMARY KEY,
  hostname    text NOT NULL,
  version     text NOT NULL,
  store       text NOT NULL,
  started_at  timestamptz NOT NULL DEFAULT now(),
  last_seen   timestamptz NOT NULL DEFAULT now(),
  sync_error  text
);
