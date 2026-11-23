-- 0007: Edge Functions (sandboxed Deno), their secrets and invocation logs.

CREATE TABLE stopalava.functions (
  name           text PRIMARY KEY CHECK (name ~ '^[a-z0-9][a-z0-9_-]{0,62}$'),
  source         text NOT NULL CHECK (octet_length(source) <= 1048576),
  hash           text NOT NULL,
  version        int NOT NULL DEFAULT 1,
  verify_jwt     boolean NOT NULL DEFAULT true,
  timeout_ms     int NOT NULL DEFAULT 10000 CHECK (timeout_ms BETWEEN 100 AND 60000),
  memory_mb      int NOT NULL DEFAULT 128 CHECK (memory_mb BETWEEN 32 AND 1024),
  -- Outbound hosts the function may call; NULL means any public host.
  allowed_hosts  text[],
  -- Inject STOPALAVA_SERVICE_ROLE_KEY. Off by default: least privilege.
  service_key    boolean NOT NULL DEFAULT false,
  created_at     timestamptz NOT NULL DEFAULT now(),
  updated_at     timestamptz NOT NULL DEFAULT now()
);

-- Project-wide secrets exposed to functions as environment variables, encrypted by the server.
CREATE TABLE stopalava.function_secrets (
  name        text PRIMARY KEY CHECK (name ~ '^[A-Z_][A-Z0-9_]{0,62}$' AND name !~ '^(STOPALAVA_|DENO_)'),
  value_enc   text NOT NULL,
  created_at  timestamptz NOT NULL DEFAULT now(),
  updated_at  timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE stopalava.function_logs (
  id          bigserial PRIMARY KEY,
  function    text NOT NULL,
  version     int,
  at          timestamptz NOT NULL DEFAULT now(),
  method      text,
  path        text,
  status      int,
  duration_ms int,
  logs        jsonb NOT NULL DEFAULT '[]'::jsonb,
  egress      jsonb NOT NULL DEFAULT '[]'::jsonb,
  error       text,
  request_id  text
);
CREATE INDEX function_logs_fn_idx ON stopalava.function_logs (function, id DESC);
CREATE INDEX function_logs_at_idx ON stopalava.function_logs (at);
