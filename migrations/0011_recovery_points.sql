-- 0011: point-in-time recovery.

-- Named moments to recover to ("before the pricing migration"). Each row is committed in its own
-- transaction, so its commit record in the WAL carries the time: recovering to created_at gives the
-- database exactly as it was just before the row was written. Also used by recovery drills.
CREATE TABLE stopalava.recovery_points (
  id          bigserial PRIMARY KEY,
  name        text NOT NULL CHECK (length(name) BETWEEN 1 AND 200),
  created_at  timestamptz NOT NULL DEFAULT clock_timestamp(),
  lsn         pg_lsn NOT NULL DEFAULT pg_current_wal_lsn(),
  created_by  text
);
CREATE INDEX recovery_points_created_idx ON stopalava.recovery_points (created_at DESC);
