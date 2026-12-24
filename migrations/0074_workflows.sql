-- Workflows (transformation plan, phase E3): a trigger (manual, a schedule, a change to a table or a
-- queue message) and ordered steps (an Edge Function, SQL, an HTTP call, a queue message), with the
-- history of every run and the result of each step.
CREATE TABLE bauta.workflows (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name text NOT NULL UNIQUE CHECK (name ~ '^[a-z0-9][a-z0-9_-]{0,62}$'),
  description text NOT NULL DEFAULT '',
  trigger jsonb NOT NULL,
  steps jsonb NOT NULL,
  enabled boolean NOT NULL DEFAULT true,
  max_attempts int NOT NULL DEFAULT 3 CHECK (max_attempts BETWEEN 1 AND 10),
  next_run_at timestamptz,
  created_by text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE bauta.workflow_runs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workflow_id uuid NOT NULL REFERENCES bauta.workflows (id) ON DELETE CASCADE,
  trigger text NOT NULL,
  input jsonb,
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'running', 'succeeded', 'failed')),
  attempt int NOT NULL DEFAULT 0,
  -- One entry per step that ran: {name, type, status, ms, output, error}.
  steps jsonb NOT NULL DEFAULT '[]',
  error text,
  queue_msg_id bigint,
  created_at timestamptz NOT NULL DEFAULT now(),
  available_at timestamptz NOT NULL DEFAULT now(),
  started_at timestamptz,
  finished_at timestamptz,
  lease_until timestamptz
);
CREATE INDEX workflow_runs_due_idx ON bauta.workflow_runs (available_at) WHERE status IN ('pending', 'running');
CREATE INDEX workflow_runs_workflow_idx ON bauta.workflow_runs (workflow_id, created_at DESC);
CREATE UNIQUE INDEX workflow_runs_queue_msg_idx ON bauta.workflow_runs (workflow_id, queue_msg_id)
  WHERE queue_msg_id IS NOT NULL;

-- Runs in the transaction that changed the row, as for webhooks: the run is only queued if that
-- transaction commits.
CREATE FUNCTION bauta.enqueue_workflow_run() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
BEGIN
  INSERT INTO bauta.workflow_runs (workflow_id, trigger, input)
  VALUES (
    TG_ARGV[0]::uuid,
    'database',
    jsonb_build_object(
      'type', TG_OP,
      'schema', TG_TABLE_SCHEMA,
      'table', TG_TABLE_NAME,
      'record', CASE WHEN TG_OP = 'DELETE' THEN NULL ELSE to_jsonb(NEW) END,
      'old_record', CASE WHEN TG_OP = 'INSERT' THEN NULL ELSE to_jsonb(OLD) END
    )
  );
  RETURN NULL;
END $$;
REVOKE EXECUTE ON FUNCTION bauta.enqueue_workflow_run() FROM PUBLIC;
REVOKE ALL ON bauta.workflows, bauta.workflow_runs FROM PUBLIC, anon, authenticated, service_role;
