// @ts-check
/**
 * SQL templates and quickstarts for the SQL editor's gallery. Templates are short scripts for one
 * task; quickstarts set up a small app's schema (tables, row level security, triggers). Everything
 * here is written for BautaBase's schemas: auth.users has user_metadata, auth.uid() returns the
 * signed-in user's id, realtime.enable(table) turns on change events and storage.buckets holds buckets.
 */

/**
 * `needs` is the label shown on the card; `extensions` (to be available on the server), `preload`
 * (to be in shared_preload_libraries) and `minVersion` (server_version_num, such as 150000 for
 * PostgreSQL 15) are what `templateUnavailable` checks.
 * @typedef {{ id: string; kind: 'template' | 'quickstart'; group: string; title: string; description: string; sql: string; needs?: string; extensions?: string[]; preload?: string[]; minVersion?: number }} SqlTemplate
 */

/** @type {SqlTemplate[]} */
export const SQL_TEMPLATES = [
  // ------------------------------------------------------------------ schema
  {
    id: 'create-table',
    kind: 'template',
    group: 'Schema',
    title: 'Create table',
    description: 'A table with an identity key, timestamps and row level security switched on.',
    sql: `create table public.projects (
  id bigint generated always as identity primary key,
  name text not null,
  owner_id uuid not null default auth.uid() references auth.users (id) on delete cascade,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

alter table public.projects enable row level security;

create policy "Owners can do everything with their projects"
  on public.projects for all to authenticated
  using ((select auth.uid()) = owner_id)
  with check ((select auth.uid()) = owner_id);`,
  },
  {
    id: 'add-view',
    kind: 'template',
    group: 'Schema',
    title: 'Add view',
    description: 'A view that runs with the caller’s rights (security_invoker), so row level security still applies.',
    needs: 'PostgreSQL 15 or newer',
    minVersion: 150000,
    sql: `create view public.recent_projects
with (security_invoker = true) as
  select id, name, created_at
  from public.projects
  where created_at > now() - interval '30 days';`,
  },
  {
    id: 'add-column',
    kind: 'template',
    group: 'Schema',
    title: 'Add column',
    description: 'Adds a column with a default; existing rows get the default too.',
    sql: `alter table public.projects
  add column if not exists status text not null default 'active'
  check (status in ('active', 'archived'));`,
  },
  {
    id: 'add-comments',
    kind: 'template',
    group: 'Schema',
    title: 'Add comments',
    description: 'Describes a table and a column. Comments show in Studio, the API docs and generated types.',
    sql: `comment on table public.projects is 'Projects people create and own.';
comment on column public.projects.status is 'active or archived.';`,
  },
  {
    id: 'updated-at',
    kind: 'template',
    group: 'Schema',
    title: 'Automatically update timestamps',
    description: 'A trigger that sets updated_at to now() whenever a row changes.',
    sql: `create or replace function public.set_updated_at()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  new.updated_at := now();
  return new;
end;
$$;

create trigger projects_set_updated_at
  before update on public.projects
  for each row execute function public.set_updated_at();`,
  },
  {
    id: 'increment',
    kind: 'template',
    group: 'Schema',
    title: 'Increment field value',
    description: 'A function the API can call (POST /rest/v1/rpc/increment_views) to add to a counter atomically.',
    sql: `alter table public.projects add column if not exists views bigint not null default 0;

create or replace function public.increment_views(project_id bigint, amount int default 1)
returns bigint
language sql
security invoker
set search_path = ''
as $$
  update public.projects
     set views = views + amount
   where id = project_id
  returning views;
$$;`,
  },
  {
    id: 'foreign-key',
    kind: 'template',
    group: 'Schema',
    title: 'Add a foreign key with its index',
    description: 'Links two tables and indexes the new column, so joins and cascading deletes stay fast.',
    sql: `create table public.tasks (
  id bigint generated always as identity primary key,
  project_id bigint not null references public.projects (id) on delete cascade,
  title text not null,
  done boolean not null default false
);

create index tasks_project_id_idx on public.tasks (project_id);`,
  },
  {
    id: 'full-text-search',
    kind: 'template',
    group: 'Schema',
    title: 'Full text search',
    description: 'A generated search column with a GIN index. Query it through the API with ?fts=wfts.word.',
    sql: `alter table public.projects
  add column if not exists fts tsvector
  generated always as (to_tsvector('english', coalesce(name, ''))) stored;

create index if not exists projects_fts_idx on public.projects using gin (fts);

-- Try it:
select id, name from public.projects where fts @@ websearch_to_tsquery('english', 'launch plan');`,
  },
  {
    id: 'soft-delete',
    kind: 'template',
    group: 'Schema',
    title: 'Soft delete',
    description: 'Marks rows as deleted instead of removing them, and hides them from the API.',
    sql: `alter table public.projects add column if not exists deleted_at timestamptz;

create policy "Hide deleted projects"
  on public.projects as restrictive for select to authenticated, anon
  using (deleted_at is null);`,
  },
  {
    id: 'enable-realtime',
    kind: 'template',
    group: 'Schema',
    title: 'Send changes to Realtime',
    description: 'Streams inserts, updates and deletes on a table to subscribed clients.',
    sql: `select realtime.enable('public.projects');
-- Supabase clients can also use: alter publication supabase_realtime add table public.projects;`,
  },

  // ------------------------------------------------------------------ inspect
  {
    id: 'list-tables',
    kind: 'template',
    group: 'Inspect',
    title: 'List tables',
    description: 'Every table in public with an estimated row count and its size.',
    sql: `select c.relname as table,
       c.reltuples::bigint as estimated_rows,
       pg_size_pretty(pg_total_relation_size(c.oid)) as size,
       c.relrowsecurity as rls_enabled
from pg_class c
join pg_namespace n on n.oid = c.relnamespace
where n.nspname = 'public' and c.relkind in ('r', 'p')
order by 1;`,
  },
  {
    id: 'tables-without-rls',
    kind: 'template',
    group: 'Inspect',
    title: 'Tables without row level security',
    description: 'Tables the API can read freely because row level security is off.',
    sql: `select n.nspname as schema, c.relname as table
from pg_class c
join pg_namespace n on n.oid = c.relnamespace
where n.nspname = 'public' and c.relkind = 'r' and not c.relrowsecurity;`,
  },
  {
    id: 'largest-tables',
    kind: 'template',
    group: 'Inspect',
    title: 'Largest tables',
    description: 'Tables by total size, including indexes and TOAST.',
    sql: `select n.nspname as schema, c.relname as table,
       pg_size_pretty(pg_total_relation_size(c.oid)) as total,
       pg_size_pretty(pg_indexes_size(c.oid)) as indexes
from pg_class c
join pg_namespace n on n.oid = c.relnamespace
where c.relkind = 'r' and n.nspname not in ('pg_catalog', 'information_schema')
order by pg_total_relation_size(c.oid) desc
limit 20;`,
  },
  {
    id: 'show-extensions',
    kind: 'template',
    group: 'Inspect',
    title: 'Show extensions',
    description: 'Installed extensions, then the ones available to install.',
    sql: `select e.extname as name, e.extversion as version, n.nspname as schema
from pg_extension e join pg_namespace n on n.oid = e.extnamespace
order by 1;

select name, default_version, comment
from pg_available_extensions
where installed_version is null
order by 1;`,
  },
  {
    id: 'show-version',
    kind: 'template',
    group: 'Inspect',
    title: 'Show version',
    description: 'The Postgres server version.',
    sql: `select version(), current_setting('server_version_num')::int as version_num;`,
  },
  {
    id: 'active-connections',
    kind: 'template',
    group: 'Inspect',
    title: 'Show active connections',
    description: 'Connections by user, application and state.',
    sql: `select usename as role, application_name, client_addr, state,
       count(*) as connections,
       max(now() - state_change) as longest_in_state
from pg_stat_activity
where backend_type = 'client backend'
group by 1, 2, 3, 4
order by connections desc;`,
  },
  {
    id: 'long-running',
    kind: 'template',
    group: 'Inspect',
    title: 'Long-running queries',
    description: 'Queries running for more than five seconds. Cancel one with pg_cancel_backend(pid).',
    sql: `select pid, usename as role, now() - query_start as running_for, state, left(query, 200) as query
from pg_stat_activity
where state <> 'idle' and query_start < now() - interval '5 seconds' and pid <> pg_backend_pid()
order by running_for desc;`,
  },
  {
    id: 'locks',
    kind: 'template',
    group: 'Inspect',
    title: 'Blocked queries and what blocks them',
    description: 'Each waiting query with the query holding the lock it waits for.',
    sql: `select blocked.pid as blocked_pid, left(blocked.query, 120) as blocked_query,
       blocking.pid as blocking_pid, left(blocking.query, 120) as blocking_query,
       now() - blocked.query_start as waiting_for
from pg_stat_activity blocked
join lateral unnest(pg_blocking_pids(blocked.pid)) as b(pid) on true
join pg_stat_activity blocking on blocking.pid = b.pid
order by waiting_for desc;`,
  },
  {
    id: 'unused-indexes',
    kind: 'template',
    group: 'Inspect',
    title: 'Unused indexes',
    description: 'Indexes never used since statistics were reset, largest first. Keep primary keys and unique indexes.',
    sql: `select s.schemaname as schema, s.relname as table, s.indexrelname as index,
       pg_size_pretty(pg_relation_size(s.indexrelid)) as size, i.indisunique as unique
from pg_stat_user_indexes s
join pg_index i on i.indexrelid = s.indexrelid
where s.idx_scan = 0 and not i.indisprimary
order by pg_relation_size(s.indexrelid) desc;`,
  },
  {
    id: 'hit-rate',
    kind: 'template',
    group: 'Inspect',
    title: 'Hit rate',
    description: 'How often tables and indexes are read from memory. Below 99% usually means more memory would help.',
    sql: `select 'index hit rate' as name,
       round(100 * sum(idx_blks_hit)::numeric / nullif(sum(idx_blks_hit + idx_blks_read), 0), 2) as percent
from pg_statio_user_indexes
union all
select 'table hit rate',
       round(100 * sum(heap_blks_hit)::numeric / nullif(sum(heap_blks_hit + heap_blks_read), 0), 2)
from pg_statio_user_tables;`,
  },
  {
    id: 'large-objects',
    kind: 'template',
    group: 'Inspect',
    title: 'Large objects',
    description:
      'The largest objects in the database (tables, indexes, TOAST and materialized views), then any lo_import large objects.',
    sql: `select n.nspname as schema, c.relname as name,
       case c.relkind when 'r' then 'table' when 'p' then 'partitioned table' when 'i' then 'index'
                      when 'I' then 'partitioned index' when 't' then 'TOAST' when 'm' then 'materialized view'
                      else c.relkind::text end as kind,
       pg_size_pretty(pg_relation_size(c.oid)) as size
from pg_class c
join pg_namespace n on n.oid = c.relnamespace
where c.relkind in ('r', 'p', 'i', 'I', 't', 'm')
order by pg_relation_size(c.oid) desc
limit 50;

-- Large objects stored with lo_import (pg_largeobject_metadata is readable by every role).
select pg_get_userbyid(lomowner) as owner, count(*) as large_objects
from pg_largeobject_metadata
group by lomowner
order by 2 desc;`,
  },
  {
    id: 'replication-status',
    kind: 'template',
    group: 'Inspect',
    title: 'Replication status report',
    description: 'Connected replicas with their lag, and replication slots with the WAL they hold back.',
    sql: `select application_name, client_addr, state, sync_state,
       write_lag, flush_lag, replay_lag
from pg_stat_replication;

select slot_name, slot_type, active, database,
       pg_size_pretty(pg_wal_lsn_diff(pg_current_wal_lsn(), restart_lsn)) as retained_wal
from pg_replication_slots
order by pg_wal_lsn_diff(pg_current_wal_lsn(), restart_lsn) desc nulls last;`,
  },

  // ------------------------------------------------------------------ performance
  {
    id: 'pg-stat-statements',
    kind: 'template',
    group: 'Performance',
    title: 'pg_stat_statements report',
    description: 'Turns on query statistics and lists the queries that use the most time in total.',
    needs: 'pg_stat_statements in shared_preload_libraries',
    extensions: ['pg_stat_statements'],
    preload: ['pg_stat_statements'],
    sql: `create extension if not exists pg_stat_statements;

select calls, round(total_exec_time::numeric, 1) as total_ms,
       round(mean_exec_time::numeric, 2) as mean_ms, rows,
       round(100 * total_exec_time::numeric / sum(total_exec_time::numeric) over (), 1) as percent_of_time,
       left(query, 200) as query
from pg_stat_statements
order by total_exec_time desc
limit 20;`,
  },
  {
    id: 'most-frequent',
    kind: 'template',
    group: 'Performance',
    title: 'Most frequently invoked',
    description: 'Queries run the most times.',
    needs: 'pg_stat_statements in shared_preload_libraries',
    extensions: ['pg_stat_statements'],
    preload: ['pg_stat_statements'],
    sql: `create extension if not exists pg_stat_statements;

select calls, round(mean_exec_time::numeric, 2) as mean_ms, rows, left(query, 200) as query
from pg_stat_statements
order by calls desc
limit 20;`,
  },
  {
    id: 'most-time',
    kind: 'template',
    group: 'Performance',
    title: 'Most time consuming',
    description: 'Queries that used the most time in total.',
    needs: 'pg_stat_statements in shared_preload_libraries',
    extensions: ['pg_stat_statements'],
    preload: ['pg_stat_statements'],
    sql: `create extension if not exists pg_stat_statements;

select round(total_exec_time::numeric, 1) as total_ms, calls,
       round(mean_exec_time::numeric, 2) as mean_ms, left(query, 200) as query
from pg_stat_statements
order by total_exec_time desc
limit 20;`,
  },
  {
    id: 'slowest',
    kind: 'template',
    group: 'Performance',
    title: 'Slowest execution time',
    description: 'Queries with the highest average and worst-case time.',
    needs: 'pg_stat_statements in shared_preload_libraries',
    extensions: ['pg_stat_statements'],
    preload: ['pg_stat_statements'],
    sql: `create extension if not exists pg_stat_statements;

select round(mean_exec_time::numeric, 2) as mean_ms, round(max_exec_time::numeric, 2) as max_ms,
       calls, left(query, 200) as query
from pg_stat_statements
where calls > 1
order by mean_exec_time desc
limit 20;`,
  },
  {
    id: 'reset-statistics',
    kind: 'template',
    group: 'Performance',
    title: 'Reset query statistics',
    description: 'Starts query and index statistics from zero, e.g. after adding an index.',
    needs: 'pg_stat_statements in shared_preload_libraries',
    extensions: ['pg_stat_statements'],
    preload: ['pg_stat_statements'],
    sql: `create extension if not exists pg_stat_statements;

select pg_stat_statements_reset();
select pg_stat_reset();`,
  },

  // ------------------------------------------------------------------ auth
  {
    id: 'recent-sign-ups',
    kind: 'template',
    group: 'Auth',
    title: 'Recent sign-ups',
    description: 'The newest accounts and whether they confirmed their email.',
    sql: `select email, created_at, email_confirmed_at, last_sign_in_at
from auth.users
order by created_at desc
limit 20;`,
  },
  {
    id: 'sign-ups-per-day',
    kind: 'template',
    group: 'Auth',
    title: 'Sign-ups per day',
    description: 'New accounts per day for the last 30 days.',
    sql: `select date_trunc('day', created_at)::date as day, count(*) as sign_ups
from auth.users
where created_at > now() - interval '30 days'
group by 1
order by 1 desc;`,
  },
  {
    id: 'hook-custom-claims',
    kind: 'template',
    group: 'Auth',
    title: 'Auth hook: custom access token claims',
    description:
      'Adds a user_role claim to every access token. Set AUTH_HOOK_CUSTOM_ACCESS_TOKEN=public.custom_access_token_hook.',
    sql: `create table if not exists public.user_roles (
  user_id uuid primary key references auth.users (id) on delete cascade,
  role text not null check (role in ('admin', 'member'))
);
alter table public.user_roles enable row level security;

create or replace function public.custom_access_token_hook(event jsonb)
returns jsonb
language plpgsql
stable
set search_path = ''
as $$
declare
  claims jsonb := event -> 'claims';
  user_role text;
begin
  select r.role into user_role from public.user_roles r where r.user_id = (event ->> 'user_id')::uuid;
  claims := jsonb_set(claims, '{user_role}', coalesce(to_jsonb(user_role), 'null'::jsonb));
  return jsonb_build_object('claims', claims);
end;
$$;`,
  },
  {
    id: 'hook-before-user-created',
    kind: 'template',
    group: 'Auth',
    title: 'Auth hook: only allow some email domains',
    description:
      'Rejects sign-ups from other domains. Set AUTH_HOOK_BEFORE_USER_CREATED=public.before_user_created_hook.',
    sql: `create or replace function public.before_user_created_hook(event jsonb)
returns jsonb
language plpgsql
set search_path = ''
as $$
begin
  if split_part(event -> 'user' ->> 'email', '@', 2) not in ('example.com', 'example.org') then
    return jsonb_build_object('error', jsonb_build_object(
      'message', 'Sign-ups are limited to company email addresses.',
      'http_code', 403));
  end if;
  return '{}'::jsonb;
end;
$$;`,
  },
  {
    id: 'hook-send-email',
    kind: 'template',
    group: 'Auth',
    title: 'Auth hook: send auth emails from your own outbox',
    description:
      'Auth emails (sign-up, magic link, recovery, email change) go into an outbox table instead of SMTP; your own worker sends and deletes them. Set AUTH_HOOK_SEND_EMAIL=public.send_email_hook.',
    sql: `create table if not exists public.auth_email_outbox (
  id bigint generated always as identity primary key,
  user_id uuid not null,
  email text not null,
  action text not null,
  token text,
  token_hash text,
  confirmation_url text,
  redirect_to text,
  created_at timestamptz not null default now()
);
-- One-time codes: only the hook and your worker (running as the database owner) read this table.
alter table public.auth_email_outbox enable row level security;
revoke all on public.auth_email_outbox from anon, authenticated;

create or replace function public.send_email_hook(event jsonb)
returns jsonb
language plpgsql
set search_path = ''
as $$
begin
  insert into public.auth_email_outbox (user_id, email, action, token, token_hash, confirmation_url, redirect_to)
  values (
    (event -> 'user' ->> 'id')::uuid,
    event -> 'user' ->> 'email',
    event -> 'email_data' ->> 'email_action_type',
    event -> 'email_data' ->> 'token',
    event -> 'email_data' ->> 'token_hash',
    event -> 'email_data' ->> 'confirmation_url',
    event -> 'email_data' ->> 'redirect_to');
  -- Wake a worker that LISTENs on this channel (it reads the row, sends it, then deletes it).
  perform pg_notify('auth_email_outbox', '');
  return '{}'::jsonb;
end;
$$;`,
  },
  {
    id: 'hook-send-sms',
    kind: 'template',
    group: 'Auth',
    title: 'Auth hook: send SMS codes from your own outbox',
    description:
      'One-time codes for phone sign-in and phone MFA go into an outbox table instead of the SMS provider; your own worker sends and deletes them. Set AUTH_HOOK_SEND_SMS=public.send_sms_hook.',
    sql: `create table if not exists public.auth_sms_outbox (
  id bigint generated always as identity primary key,
  user_id uuid not null,
  phone text not null,
  otp text not null,
  message text not null,
  created_at timestamptz not null default now()
);
-- One-time codes: only the hook and your worker (running as the database owner) read this table.
alter table public.auth_sms_outbox enable row level security;
revoke all on public.auth_sms_outbox from anon, authenticated;

create or replace function public.send_sms_hook(event jsonb)
returns jsonb
language plpgsql
set search_path = ''
as $$
begin
  if coalesce(event -> 'user' ->> 'phone', '') !~ '^\\+[0-9]{8,15}$' then
    return jsonb_build_object('error', jsonb_build_object(
      'message', 'This phone number can not receive codes.',
      'http_code', 422));
  end if;
  insert into public.auth_sms_outbox (user_id, phone, otp, message)
  values (
    (event -> 'user' ->> 'id')::uuid,
    event -> 'user' ->> 'phone',
    event -> 'sms' ->> 'otp',
    event -> 'sms' ->> 'message');
  -- Wake a worker that LISTENs on this channel (it reads the row, sends it, then deletes it).
  perform pg_notify('auth_sms_outbox', '');
  return '{}'::jsonb;
end;
$$;`,
  },
  {
    id: 'hook-password-verification',
    kind: 'template',
    group: 'Auth',
    title: 'Auth hook: lock out after repeated wrong passwords',
    description:
      'After 5 wrong passwords within 15 minutes, refuses sign-ins for that user until 15 minutes after the last one. Set AUTH_HOOK_PASSWORD_VERIFICATION_ATTEMPT=public.password_verification_attempt_hook.',
    sql: `create table if not exists public.password_failed_verification_attempts (
  user_id uuid primary key references auth.users (id) on delete cascade,
  failures int not null default 0,
  last_failed_at timestamptz not null default now()
);
-- Only the hook (running as the database owner) uses this table.
alter table public.password_failed_verification_attempts enable row level security;

create or replace function public.password_verification_attempt_hook(event jsonb)
returns jsonb
language plpgsql
set search_path = ''
as $$
declare
  uid uuid := (event ->> 'user_id')::uuid;
  attempts public.password_failed_verification_attempts;
begin
  select * into attempts from public.password_failed_verification_attempts where user_id = uid;
  -- Forget failures older than the window.
  if attempts.user_id is not null and attempts.last_failed_at < now() - interval '15 minutes' then
    delete from public.password_failed_verification_attempts where user_id = uid;
    attempts := null;
  end if;
  if attempts.failures >= 5 then
    return jsonb_build_object(
      'decision', 'reject',
      'message', 'Too many wrong passwords. Try again in 15 minutes.',
      'should_logout_user', false);
  end if;
  if (event ->> 'valid')::boolean then
    delete from public.password_failed_verification_attempts where user_id = uid;
  else
    insert into public.password_failed_verification_attempts (user_id, failures, last_failed_at)
    values (uid, 1, now())
    on conflict (user_id) do update set failures = password_failed_verification_attempts.failures + 1, last_failed_at = now();
  end if;
  return jsonb_build_object('decision', 'continue');
end;
$$;`,
  },
  {
    id: 'hook-mfa-verification',
    kind: 'template',
    group: 'Auth',
    title: 'Auth hook: limit MFA code attempts to one every 2 seconds',
    description:
      'Refuses a code entered less than 2 seconds after a wrong one for the same factor, which makes guessing codes impractical. Set AUTH_HOOK_MFA_VERIFICATION_ATTEMPT=public.mfa_verification_attempt_hook.',
    sql: `create table if not exists public.mfa_failed_verification_attempts (
  user_id uuid not null references auth.users (id) on delete cascade,
  factor_id uuid not null,
  last_failed_at timestamptz not null default now(),
  primary key (user_id, factor_id)
);
-- Only the hook (running as the database owner) uses this table.
alter table public.mfa_failed_verification_attempts enable row level security;

create or replace function public.mfa_verification_attempt_hook(event jsonb)
returns jsonb
language plpgsql
set search_path = ''
as $$
declare
  uid uuid := (event ->> 'user_id')::uuid;
  fid uuid := (event ->> 'factor_id')::uuid;
  last_failed timestamptz;
begin
  select last_failed_at into last_failed
    from public.mfa_failed_verification_attempts where user_id = uid and factor_id = fid;
  if last_failed is not null and now() - last_failed < interval '2 seconds' then
    return jsonb_build_object('decision', 'reject', 'message', 'Wait a moment before entering another code.');
  end if;
  if (event ->> 'valid')::boolean then
    delete from public.mfa_failed_verification_attempts where user_id = uid and factor_id = fid;
  else
    insert into public.mfa_failed_verification_attempts (user_id, factor_id, last_failed_at)
    values (uid, fid, now())
    on conflict (user_id, factor_id) do update set last_failed_at = now();
  end if;
  return jsonb_build_object('decision', 'continue');
end;
$$;`,
  },
  {
    id: 'install-dbdev',
    kind: 'template',
    group: 'Schema',
    title: 'Install dbdev (database.dev packages)',
    description:
      'Installs the dbdev client so dbdev.install(package) adds packages from database.dev. Needs the pg_tle and http extensions on the database server, and the public API key from database.dev’s installation instructions in place of the placeholder.',
    needs: 'pg_tle and http extensions',
    extensions: ['http', 'pg_tle'],
    sql: `create extension if not exists http with schema extensions;
create extension if not exists pg_tle;
select pgtle.uninstall_extension_if_exists('supabase-dbdev');
drop extension if exists "supabase-dbdev";
select pgtle.install_extension(
  'supabase-dbdev',
  resp.contents ->> 'version',
  'PostgreSQL package manager',
  resp.contents ->> 'sql'
)
from extensions.http((
  'GET',
  'https://api.database.dev/rest/v1/package_versions?select=sql,version&package_name=eq.supabase-dbdev&order=version.desc&limit=1',
  array[('apiKey', '<database.dev public API key>')::extensions.http_header],
  null,
  null
)) x,
lateral (select ((row_to_json(x) -> 'content') #>> '{}')::json -> 0) resp(contents);
create extension "supabase-dbdev";
select dbdev.install('supabase-dbdev');
drop extension if exists "supabase-dbdev";
create extension "supabase-dbdev";
-- Then, for example: select dbdev.install('<handle>-<package>'); create extension "<handle>-<package>";`,
  },

  // ------------------------------------------------------------------ quickstarts
  {
    id: 'qs-todo',
    kind: 'quickstart',
    group: 'Quickstarts',
    title: 'Todo list',
    description: 'Each person sees and changes only their own todos.',
    sql: `create table public.todos (
  id bigint generated always as identity primary key,
  user_id uuid not null default auth.uid() references auth.users (id) on delete cascade,
  task text not null check (char_length(task) between 1 and 500),
  is_complete boolean not null default false,
  inserted_at timestamptz not null default now()
);
create index todos_user_id_idx on public.todos (user_id);

alter table public.todos enable row level security;

create policy "Read own todos" on public.todos for select to authenticated
  using ((select auth.uid()) = user_id);
create policy "Create own todos" on public.todos for insert to authenticated
  with check ((select auth.uid()) = user_id);
create policy "Update own todos" on public.todos for update to authenticated
  using ((select auth.uid()) = user_id) with check ((select auth.uid()) = user_id);
create policy "Delete own todos" on public.todos for delete to authenticated
  using ((select auth.uid()) = user_id);
-- The API reaches a table only with a grant; the policies above then pick the rows.
grant select, insert, update, delete on public.todos to authenticated;

select realtime.enable('public.todos');`,
  },
  {
    id: 'qs-user-management',
    kind: 'quickstart',
    group: 'Quickstarts',
    title: 'User management starter',
    description: 'Public profiles created automatically at sign-up, plus an avatars bucket people can upload to.',
    sql: `create table public.profiles (
  id uuid primary key references auth.users (id) on delete cascade,
  username text unique check (char_length(username) >= 3),
  full_name text,
  avatar_url text,
  website text,
  updated_at timestamptz
);

alter table public.profiles enable row level security;

create policy "Profiles are public" on public.profiles for select to anon, authenticated using (true);
create policy "People insert their own profile" on public.profiles for insert to authenticated
  with check ((select auth.uid()) = id);
create policy "People update their own profile" on public.profiles for update to authenticated
  using ((select auth.uid()) = id);
grant select on public.profiles to anon, authenticated;
grant insert, update on public.profiles to authenticated;

-- Create a profile row whenever someone signs up.
create or replace function public.handle_new_user()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  insert into public.profiles (id, full_name, avatar_url)
  values (new.id, new.user_metadata ->> 'full_name', new.user_metadata ->> 'avatar_url');
  return new;
end;
$$;
revoke execute on function public.handle_new_user() from public, anon, authenticated;

create trigger on_auth_user_created
  after insert on auth.users
  for each row execute function public.handle_new_user();

-- Avatars: anyone can view, people upload into a folder named after their user id.
insert into storage.buckets (id, public) values ('avatars', true) on conflict (id) do nothing;

create policy "Avatars are public" on storage.objects for select to anon, authenticated
  using (bucket_id = 'avatars');
create policy "People upload their own avatar" on storage.objects for insert to authenticated
  with check (bucket_id = 'avatars' and (storage.foldername(name))[1] = (select auth.uid())::text);
create policy "People replace their own avatar" on storage.objects for update to authenticated
  using (bucket_id = 'avatars' and (storage.foldername(name))[1] = (select auth.uid())::text);`,
  },
  {
    id: 'qs-chat',
    kind: 'quickstart',
    group: 'Quickstarts',
    title: 'Chat app',
    description: 'Channels, members and messages, like a small Slack. Only members read and post in a channel.',
    sql: `create table public.channels (
  id bigint generated always as identity primary key,
  slug text unique not null check (slug ~ '^[a-z0-9-]{2,40}$'),
  created_by uuid not null default auth.uid() references auth.users (id),
  inserted_at timestamptz not null default now()
);

create table public.channel_members (
  channel_id bigint references public.channels (id) on delete cascade,
  user_id uuid references auth.users (id) on delete cascade,
  role text not null default 'member' check (role in ('owner', 'member')),
  primary key (channel_id, user_id)
);
create index channel_members_user_idx on public.channel_members (user_id);

create table public.messages (
  id bigint generated always as identity primary key,
  channel_id bigint not null references public.channels (id) on delete cascade,
  user_id uuid not null default auth.uid() references auth.users (id),
  message text not null check (char_length(message) between 1 and 4000),
  inserted_at timestamptz not null default now()
);
create index messages_channel_idx on public.messages (channel_id, inserted_at desc);

-- Membership check used by the policies (security definer so it can read channel_members).
create or replace function public.is_member(channel bigint)
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select exists (
    select 1 from public.channel_members m
    where m.channel_id = channel and m.user_id = (select auth.uid())
  );
$$;

alter table public.channels enable row level security;
alter table public.channel_members enable row level security;
alter table public.messages enable row level security;

create policy "Members and creators see their channels" on public.channels for select to authenticated
  using (public.is_member(id) or created_by = (select auth.uid()));
create policy "Anyone signed in creates channels" on public.channels for insert to authenticated
  with check (created_by = (select auth.uid()));
create policy "Members see who else is in" on public.channel_members for select to authenticated
  using (public.is_member(channel_id));
create policy "Channel creators add members" on public.channel_members for insert to authenticated
  with check (exists (
    select 1 from public.channels c where c.id = channel_id and c.created_by = (select auth.uid())));
create policy "Members leave, creators remove" on public.channel_members for delete to authenticated
  using (user_id = (select auth.uid()) or exists (
    select 1 from public.channels c where c.id = channel_id and c.created_by = (select auth.uid())));
create policy "Members read messages" on public.messages for select to authenticated
  using (public.is_member(channel_id));
create policy "Members post as themselves" on public.messages for insert to authenticated
  with check (user_id = (select auth.uid()) and public.is_member(channel_id));
create policy "Authors delete their messages" on public.messages for delete to authenticated
  using (user_id = (select auth.uid()));

grant select, insert on public.channels to authenticated;
grant select, insert, delete on public.channel_members, public.messages to authenticated;

select realtime.enable('public.messages');`,
  },
  {
    id: 'qs-stripe',
    kind: 'quickstart',
    group: 'Quickstarts',
    title: 'Stripe subscriptions',
    description:
      'Customers, products, prices and subscriptions kept in sync by a Stripe webhook function. People read their own subscription.',
    sql: `create table public.customers (
  id uuid primary key references auth.users (id) on delete cascade,
  stripe_customer_id text unique
);
alter table public.customers enable row level security; -- no policies: only the server reads this

create table public.products (
  id text primary key,
  active boolean,
  name text,
  description text,
  image text,
  metadata jsonb
);
alter table public.products enable row level security;
create policy "Products are public" on public.products for select to anon, authenticated using (true);

create type public.pricing_interval as enum ('day', 'week', 'month', 'year');
create table public.prices (
  id text primary key,
  product_id text references public.products (id),
  active boolean,
  currency text check (char_length(currency) = 3),
  unit_amount bigint,
  interval public.pricing_interval,
  interval_count integer,
  trial_period_days integer,
  metadata jsonb
);
alter table public.prices enable row level security;
create policy "Prices are public" on public.prices for select to anon, authenticated using (true);

create type public.subscription_status as enum
  ('trialing', 'active', 'canceled', 'incomplete', 'incomplete_expired', 'past_due', 'unpaid', 'paused');
create table public.subscriptions (
  id text primary key,
  user_id uuid not null references auth.users (id) on delete cascade,
  status public.subscription_status,
  price_id text references public.prices (id),
  quantity integer,
  cancel_at_period_end boolean,
  current_period_start timestamptz,
  current_period_end timestamptz,
  ended_at timestamptz,
  trial_end timestamptz,
  metadata jsonb,
  created timestamptz not null default now()
);
create index subscriptions_user_idx on public.subscriptions (user_id);
alter table public.subscriptions enable row level security;
create policy "People read their own subscription" on public.subscriptions for select to authenticated
  using ((select auth.uid()) = user_id);

grant select on public.products, public.prices to anon, authenticated;
grant select on public.subscriptions to authenticated;

-- Next: create the "Stripe webhook" Edge Function and write events into these tables
-- with the service key.`,
  },
  {
    id: 'qs-authjs',
    kind: 'quickstart',
    group: 'Quickstarts',
    title: 'NextAuth (Auth.js) schema',
    description:
      'The tables the Auth.js adapter expects, in their own schema that only the service key can reach. Add next_auth to API_SCHEMAS so the adapter can use it.',
    sql: `create schema if not exists next_auth;
revoke all on schema next_auth from public, anon, authenticated;

create table next_auth.users (
  id uuid primary key default gen_random_uuid(),
  name text,
  email text unique,
  "emailVerified" timestamptz,
  image text
);

create table next_auth.sessions (
  id uuid primary key default gen_random_uuid(),
  expires timestamptz not null,
  "sessionToken" text unique not null,
  "userId" uuid references next_auth.users (id) on delete cascade
);

create table next_auth.accounts (
  id uuid primary key default gen_random_uuid(),
  type text not null,
  provider text not null,
  "providerAccountId" text not null,
  refresh_token text,
  access_token text,
  expires_at bigint,
  token_type text,
  scope text,
  id_token text,
  session_state text,
  oauth_token_secret text,
  oauth_token text,
  "userId" uuid references next_auth.users (id) on delete cascade,
  unique (provider, "providerAccountId")
);

create table next_auth.verification_tokens (
  identifier text,
  token text primary key,
  expires timestamptz not null
);

-- A helper for row level security on your own tables: the Auth.js user id from the access token.
create or replace function next_auth.uid()
returns uuid
language sql
stable
set search_path = ''
as $$
  select coalesce(
    nullif(current_setting('request.jwt.claim.sub', true), ''),
    (nullif(current_setting('request.jwt.claims', true), '')::jsonb ->> 'sub')
  )::uuid
$$;

-- The adapter connects with the service key: only service_role reaches this schema.
-- Then add next_auth to API_SCHEMAS (Project settings → Data API) so the API serves it.
grant usage on schema next_auth to service_role;
grant all on all tables in schema next_auth to service_role;`,
  },
  {
    id: 'qs-vector-search',
    kind: 'quickstart',
    group: 'Quickstarts',
    title: 'Vector search',
    description:
      'Documents with embeddings and a match_documents function for similarity search (works with any embedding model).',
    needs: 'the pgvector extension (vector)',
    extensions: ['vector'],
    sql: `create schema if not exists extensions;
create extension if not exists vector with schema extensions;

create table public.documents (
  id bigint generated always as identity primary key,
  content text not null,
  metadata jsonb not null default '{}',
  embedding extensions.vector(1536)
);
alter table public.documents enable row level security;
create policy "Documents are readable when signed in" on public.documents for select to authenticated using (true);
grant select on public.documents to authenticated;

create index documents_embedding_idx on public.documents
  using hnsw (embedding extensions.vector_cosine_ops);

create or replace function public.match_documents(
  query_embedding extensions.vector(1536),
  match_threshold float default 0.78,
  match_count int default 10
)
returns table (id bigint, content text, metadata jsonb, similarity float)
language sql
stable
set search_path = ''
as $$
  select d.id, d.content, d.metadata, 1 - (d.embedding operator(extensions.<=>) query_embedding) as similarity
  from public.documents d
  where 1 - (d.embedding operator(extensions.<=>) query_embedding) > match_threshold
  order by d.embedding operator(extensions.<=>) query_embedding
  limit match_count;
$$;`,
  },
  {
    id: 'qs-langchain',
    kind: 'quickstart',
    group: 'Quickstarts',
    title: 'LangChain vector store',
    description:
      'The documents table and match_documents(query_embedding, match_count, filter) that LangChain’s Supabase vector store calls.',
    needs: 'the pgvector extension (vector)',
    extensions: ['vector'],
    sql: `create schema if not exists extensions;
create extension if not exists vector with schema extensions;

create table public.documents (
  id bigserial primary key,
  content text,
  metadata jsonb,
  embedding extensions.vector(1536)
);
alter table public.documents enable row level security;
-- No policies: LangChain writes and searches with the service key, so the documents stay private.

create or replace function public.match_documents(
  query_embedding extensions.vector(1536),
  match_count int default null,
  filter jsonb default '{}'
)
returns table (id bigint, content text, metadata jsonb, similarity float)
language plpgsql
stable
set search_path = ''
as $$
begin
  return query
  select d.id, d.content, d.metadata, 1 - (d.embedding operator(extensions.<=>) query_embedding) as similarity
  from public.documents d
  where d.metadata @> filter
  order by d.embedding operator(extensions.<=>) query_embedding
  limit match_count;
end;
$$;`,
  },
  {
    id: 'qs-colors',
    kind: 'quickstart',
    group: 'Quickstarts',
    title: 'Colors',
    description: 'A small public table of named colors to try queries, filters and the API with.',
    sql: `create table public.colors (
  id bigint generated always as identity primary key,
  name text not null unique,
  hex text not null check (hex ~ '^#[0-9a-f]{6}$'),
  red smallint generated always as (('x' || substr(hex, 2, 2))::bit(8)::int) stored,
  green smallint generated always as (('x' || substr(hex, 4, 2))::bit(8)::int) stored,
  blue smallint generated always as (('x' || substr(hex, 6, 2))::bit(8)::int) stored
);
alter table public.colors enable row level security;
create policy "Colors are public" on public.colors for select to anon, authenticated using (true);
grant select on public.colors to anon, authenticated;

insert into public.colors (name, hex) values
  ('black', '#000000'), ('white', '#ffffff'), ('red', '#ff0000'), ('lime', '#00ff00'),
  ('blue', '#0000ff'), ('yellow', '#ffff00'), ('cyan', '#00ffff'), ('magenta', '#ff00ff'),
  ('silver', '#c0c0c0'), ('gray', '#808080'), ('maroon', '#800000'), ('olive', '#808000'),
  ('green', '#008000'), ('purple', '#800080'), ('teal', '#008080'), ('navy', '#000080'),
  ('orange', '#ffa500'), ('pink', '#ffc0cb'), ('brown', '#a52a2a'), ('gold', '#ffd700');`,
  },
  {
    id: 'qs-instruments',
    kind: 'quickstart',
    group: 'Quickstarts',
    title: 'Instruments',
    description: 'A tiny public table used in many framework guides: create it, then read it from your app.',
    sql: `create table public.instruments (
  id bigint generated always as identity primary key,
  name text not null
);
alter table public.instruments enable row level security;
create policy "Instruments are public" on public.instruments for select to anon, authenticated using (true);
grant select on public.instruments to anon, authenticated;

insert into public.instruments (name) values ('violin'), ('viola'), ('cello');`,
  },
];

/** Groups in display order. */
export const SQL_TEMPLATE_GROUPS = ['Schema', 'Inspect', 'Performance', 'Auth', 'Quickstarts'];

/**
 * Why a template can't run on this database server, or null when it can. `server` is the answer of
 * GET /admin/v1/database/extensions: an extension must be available (installed or installable),
 * one listed in `preload` must also be in shared_preload_libraries, and the server must be at least
 * `minVersion`.
 * @param {SqlTemplate} t
 * @param {{ extensions: { name: string }[]; shared_preload_libraries?: string[]; server_version?: number }} server
 * @returns {string | null}
 */
export function templateUnavailable(t, server) {
  if (t.minVersion && server.server_version && server.server_version < t.minVersion)
    return `Not available on this database server: it needs PostgreSQL ${Math.floor(t.minVersion / 10000)} or newer, and this server runs PostgreSQL ${Math.floor(server.server_version / 10000)}.`;
  const available = new Set(server.extensions.map((e) => e.name));
  const missing = (t.extensions ?? []).filter((x) => !available.has(x));
  const and = (/** @type {string[]} */ xs) =>
    xs.length > 1 ? `${xs.slice(0, -1).join(', ')} and ${xs.at(-1)}` : xs[0];
  if (missing.length)
    return `Not available on this database server: the ${and(missing)} extension${missing.length > 1 ? 's are' : ' is'} not installed there.`;
  const loaded = new Set(server.shared_preload_libraries ?? []);
  const unloaded = (t.preload ?? []).filter((x) => !loaded.has(x));
  if (unloaded.length)
    return `Not available on this database server: ${and(unloaded)} must be in shared_preload_libraries (needs a restart).`;
  return null;
}
