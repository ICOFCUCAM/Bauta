-- 0082: dead-letter settings and depth/age samples per queue (M2.5, docs/database.md#dead-letter-queues).
--
-- Queues are read directly with pgmq's SQL API, so Bauta can't see a consumer fail. A message read
-- max_reads times whose visibility timeout has run out was not deleted by any of those readers:
-- the sweeper moves it to the queue's dead-letter queue, wrapped with where it came from.
CREATE TABLE IF NOT EXISTS bauta.queue_policies (
  queue_name        text PRIMARY KEY CHECK (queue_name ~ '^[a-z_][a-z0-9_]{0,47}$'),
  max_reads         int NOT NULL CHECK (max_reads BETWEEN 1 AND 1000),
  dead_letter_queue text NOT NULL CHECK (dead_letter_queue ~ '^[a-z_][a-z0-9_]{0,47}$' AND dead_letter_queue <> queue_name),
  updated_at        timestamptz NOT NULL DEFAULT now(),
  updated_by        text
);

-- Sampled every minute on one server; kept 14 days.
CREATE TABLE IF NOT EXISTS bauta.queue_samples (
  queue_name      text NOT NULL,
  at              timestamptz NOT NULL DEFAULT now(),
  depth           bigint NOT NULL,
  oldest_age_secs int,
  dead_lettered   int NOT NULL DEFAULT 0,
  PRIMARY KEY (queue_name, at)
);
CREATE INDEX IF NOT EXISTS queue_samples_at_idx ON bauta.queue_samples (at);

REVOKE ALL ON bauta.queue_policies, bauta.queue_samples FROM PUBLIC;
