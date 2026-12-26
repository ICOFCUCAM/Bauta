import type pg from 'pg';

/**
 * The control plane's own database (docs/roadmap/CONTROL-PLANE.md, step C1). It holds metadata
 * only: accounts, organisations, plans, regions and hosts, projects as desired state, operations
 * and the audit trail. No customer data and no project secrets are ever stored here.
 *
 * Steps are applied in order, once each, under an advisory lock (several control servers may
 * start together). A step is never edited after release: add a new one.
 */
const STEPS: string[] = [
  `
  CREATE SCHEMA IF NOT EXISTS control;

  CREATE TABLE control.accounts (
    id text PRIMARY KEY DEFAULT 'acct_' || replace(gen_random_uuid()::text, '-', ''),
    email text NOT NULL,
    name text NOT NULL DEFAULT '',
    password_hash text NOT NULL,
    email_verified_at timestamptz,
    superadmin boolean NOT NULL DEFAULT false,
    created_at timestamptz NOT NULL DEFAULT now()
  );
  CREATE UNIQUE INDEX accounts_email ON control.accounts (lower(email));

  -- One-use tokens (email verification); only a hash is kept.
  CREATE TABLE control.account_tokens (
    token_hash text PRIMARY KEY,
    account_id text NOT NULL REFERENCES control.accounts ON DELETE CASCADE,
    kind text NOT NULL CHECK (kind IN ('verify_email')),
    expires_at timestamptz NOT NULL
  );

  -- Signed-in sessions; only a hash of the bearer token is kept.
  CREATE TABLE control.sessions (
    token_hash text PRIMARY KEY,
    account_id text NOT NULL REFERENCES control.accounts ON DELETE CASCADE,
    created_at timestamptz NOT NULL DEFAULT now(),
    expires_at timestamptz NOT NULL,
    ip text
  );
  CREATE INDEX sessions_account ON control.sessions (account_id);

  -- Plans: limits a subscription gives. Prices and paid plans come with billing (after Stripe).
  CREATE TABLE control.plans (
    id text PRIMARY KEY,
    name text NOT NULL,
    max_projects int NOT NULL,
    max_size text NOT NULL,
    entitlements text[] NOT NULL DEFAULT '{}'
  );
  INSERT INTO control.plans (id, name, max_projects, max_size) VALUES ('free', 'Free', 2, 'small');

  -- Project sizes: what a project stack reserves on a host (app and database together).
  CREATE TABLE control.sizes (
    id text PRIMARY KEY,
    rank int NOT NULL UNIQUE,
    app_memory_mb int NOT NULL,
    db_memory_mb int NOT NULL
  );
  INSERT INTO control.sizes VALUES ('small', 1, 1024, 1024), ('medium', 2, 2048, 2048), ('large', 3, 4096, 4096);

  CREATE TABLE control.organizations (
    id text PRIMARY KEY DEFAULT 'org_' || replace(gen_random_uuid()::text, '-', ''),
    name text NOT NULL,
    plan text NOT NULL DEFAULT 'free' REFERENCES control.plans,
    -- Products an eligible administrator activated (OPALAVA terms); with the plan's, the entitlements.
    products text[] NOT NULL DEFAULT '{}',
    version int NOT NULL DEFAULT 1,
    created_at timestamptz NOT NULL DEFAULT now(),
    deleted_at timestamptz
  );

  CREATE TABLE control.memberships (
    organization_id text NOT NULL REFERENCES control.organizations ON DELETE CASCADE,
    account_id text NOT NULL REFERENCES control.accounts ON DELETE CASCADE,
    role text NOT NULL CHECK (role IN ('owner', 'admin', 'developer', 'read_only')),
    created_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (organization_id, account_id)
  );
  CREATE INDEX memberships_account ON control.memberships (account_id);

  -- Hosting regions. Only an open region with fresh capacity can take a new project.
  CREATE TABLE control.regions (
    id text PRIMARY KEY,
    country text NOT NULL,
    location text NOT NULL,
    status text NOT NULL CHECK (status IN ('open', 'planned', 'closed')),
    -- Memory kept free on every host, on top of what projects reserve.
    headroom_mb int NOT NULL DEFAULT 1024,
    sort int NOT NULL DEFAULT 0
  );
  INSERT INTO control.regions (id, country, location, status, sort) VALUES
    ('de', 'Germany', 'Nuremberg', 'open', 1),
    ('fi', 'Finland', '', 'planned', 2),
    ('nl', 'Netherlands', '', 'planned', 3),
    ('no', 'Norway', '', 'planned', 4),
    ('se', 'Sweden', '', 'planned', 5);

  -- Hosts in a region, with the capacity their agent last reported (step C2 sends the reports).
  CREATE TABLE control.hosts (
    id text PRIMARY KEY,
    region_id text NOT NULL REFERENCES control.regions,
    free_memory_mb int NOT NULL,
    free_disk_mb int NOT NULL,
    reported_at timestamptz NOT NULL,
    draining boolean NOT NULL DEFAULT false
  );

  -- Projects as desired state. The stack itself (database, BautaBase, keys) lives on a host.
  CREATE TABLE control.projects (
    id text PRIMARY KEY DEFAULT 'prj_' || replace(gen_random_uuid()::text, '-', ''),
    organization_id text NOT NULL REFERENCES control.organizations,
    name text NOT NULL,
    region_id text NOT NULL REFERENCES control.regions,
    size text NOT NULL REFERENCES control.sizes,
    status text NOT NULL CHECK (status IN ('queued', 'creating', 'active', 'resizing', 'paused', 'deleting', 'deleted', 'failed')),
    host_id text REFERENCES control.hosts,
    url text,
    version int NOT NULL DEFAULT 1,
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now()
  );
  CREATE INDEX projects_org ON control.projects (organization_id) WHERE status <> 'deleted';

  -- Long-running changes to a project, done by a region agent (step C2) and polled by callers.
  CREATE TABLE control.operations (
    id text PRIMARY KEY DEFAULT 'op_' || replace(gen_random_uuid()::text, '-', ''),
    project_id text NOT NULL REFERENCES control.projects,
    kind text NOT NULL CHECK (kind IN ('create', 'resize', 'pause', 'resume', 'delete')),
    params jsonb NOT NULL DEFAULT '{}',
    status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'running', 'succeeded', 'failed', 'cancelled')),
    error text,
    created_by text REFERENCES control.accounts,
    created_at timestamptz NOT NULL DEFAULT now(),
    finished_at timestamptz
  );
  CREATE INDEX operations_pending ON control.operations (created_at) WHERE status IN ('pending', 'running');

  CREATE TABLE control.audit (
    id bigserial PRIMARY KEY,
    at timestamptz NOT NULL DEFAULT now(),
    actor text,
    action text NOT NULL,
    target text,
    organization_id text,
    detail jsonb NOT NULL DEFAULT '{}',
    ip text
  );
  CREATE INDEX audit_org ON control.audit (organization_id, at DESC);
  `,
  // Step C2-0: two-factor sign-in (docs/roadmap/C2-AGENT-SECURITY.md, decision 7). An account's
  // own authenticator seed is sealed (AES-256-GCM, CONTROL_MFA_KEY); passkeys keep public keys
  // only; recovery codes are kept as hashes. A session starts at level 1 and reaches level 2 with
  // the second factor; `verified_at` is when it last proved it, for re-authentication.
  `
  ALTER TABLE control.sessions
    ADD COLUMN aal smallint NOT NULL DEFAULT 1 CHECK (aal IN (1, 2)),
    ADD COLUMN verified_at timestamptz;

  CREATE TABLE control.mfa_totp (
    id text PRIMARY KEY DEFAULT 'totp_' || replace(gen_random_uuid()::text, '-', ''),
    account_id text NOT NULL REFERENCES control.accounts ON DELETE CASCADE,
    totp_sealed text NOT NULL,
    confirmed_at timestamptz,
    last_step bigint NOT NULL DEFAULT 0,
    created_at timestamptz NOT NULL DEFAULT now()
  );
  CREATE UNIQUE INDEX mfa_totp_one ON control.mfa_totp (account_id) WHERE confirmed_at IS NOT NULL;

  CREATE TABLE control.passkeys (
    id text PRIMARY KEY DEFAULT 'pk_' || replace(gen_random_uuid()::text, '-', ''),
    account_id text NOT NULL REFERENCES control.accounts ON DELETE CASCADE,
    credential_id text NOT NULL UNIQUE,
    public_key bytea NOT NULL,
    counter bigint NOT NULL DEFAULT 0,
    transports text[] NOT NULL DEFAULT '{}',
    name text NOT NULL DEFAULT '',
    created_at timestamptz NOT NULL DEFAULT now(),
    last_used_at timestamptz
  );
  CREATE INDEX passkeys_account ON control.passkeys (account_id);

  CREATE TABLE control.recovery_codes (
    account_id text NOT NULL REFERENCES control.accounts ON DELETE CASCADE,
    code_hash text NOT NULL,
    used_at timestamptz,
    PRIMARY KEY (account_id, code_hash)
  );

  CREATE TABLE control.webauthn_challenges (
    id text PRIMARY KEY DEFAULT 'chal_' || replace(gen_random_uuid()::text, '-', ''),
    account_id text NOT NULL REFERENCES control.accounts ON DELETE CASCADE,
    kind text NOT NULL CHECK (kind IN ('register', 'assert')),
    challenge text NOT NULL,
    expires_at timestamptz NOT NULL,
    used_at timestamptz
  );
  `,
];

const LOCK = 727301;

/** Bring the control database up to date. */
export async function migrateControl(pool: pg.Pool): Promise<number> {
  const client = await pool.connect();
  try {
    await client.query('SELECT pg_advisory_lock($1)', [LOCK]);
    await client.query(
      `CREATE TABLE IF NOT EXISTS public.control_schema (step int PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now())`,
    );
    const { rows } = await client.query<{ n: number }>(
      `SELECT coalesce(max(step), 0)::int AS n FROM public.control_schema`,
    );
    let applied = 0;
    for (let i = rows[0].n; i < STEPS.length; i++) {
      await client.query('BEGIN');
      try {
        await client.query(STEPS[i]);
        await client.query('INSERT INTO public.control_schema (step) VALUES ($1)', [i + 1]);
        await client.query('COMMIT');
        applied++;
      } catch (e) {
        await client.query('ROLLBACK');
        throw e;
      }
    }
    return applied;
  } finally {
    await client.query('SELECT pg_advisory_unlock($1)', [LOCK]).catch(() => {});
    client.release();
  }
}
