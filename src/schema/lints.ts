import type { Config } from '../config.js';
import type { Category, Finding } from './advisor.js';
import { BATCH9_RULES } from './health-lints.js';

/**
 * The advisor's rule catalogue (gap batch 3): every check the advisor runs, with its category,
 * default level and an explanation, so Studio can list the rules, and administrators can turn a
 * rule off or change its level (bauta.advisor_rules). Also the checks added in batch 3: the
 * security and performance lints a Supabase project gets, adapted to BautaBase.
 */

export type Level = 'error' | 'warn' | 'info';
export type AdvisorType = 'security' | 'performance' | 'health';

export interface Rule {
  kind: string;
  /** Which advisor page lists it. */
  type: AdvisorType;
  category: Category;
  level: Level;
  title: string;
  description: string;
}

const r = (
  kind: string,
  type: AdvisorType,
  category: Category,
  level: Level,
  title: string,
  description: string,
): Rule => ({ kind, type, category, level, title, description });

/**
 * Rules whose findings take their level from what was found (a table's size, how far over a
 * budget, production or not): the catalogue level is the usual one, not every finding's. Their
 * default on the Rules page is "by finding", and any fixed level is an override.
 */
export const SCALED_RULES = new Set([
  'unindexed_foreign_key',
  'sequential_scans',
  'dead_rows',
  'slow_route',
  'db_connection_budget',
  'ssl_not_enforced',
]);

export const RULES: Rule[] = [
  // ------------------------------------------------------------------ security
  r(
    'rls_disabled',
    'security',
    'security',
    'error',
    'RLS disabled in an exposed table',
    'A table the API can reach has row level security off, so every row is visible (and, with grants, writable) by anyone with the public key or any signed-in user.',
  ),
  r(
    'rls_no_policies',
    'security',
    'security',
    'info',
    'RLS enabled, no policy',
    'Row level security is on but there are no policies: only the service role can use the table through the API. Intentional for private tables.',
  ),
  r(
    'policy_exists_rls_disabled',
    'security',
    'security',
    'error',
    'Policies exist but RLS is disabled',
    'Policies were written for the table but row level security is off, so they are ignored and every row is visible.',
  ),
  r(
    'rls_policy_always_true',
    'security',
    'security',
    'warn',
    'Permissive policy that always allows writes',
    'An INSERT, UPDATE, DELETE or ALL policy for anon or authenticated whose condition is simply true lets anyone change every row.',
  ),
  r(
    'rls_references_user_metadata',
    'security',
    'security',
    'error',
    'Policy trusts user_metadata',
    'user_metadata is editable by the user. A policy that checks it (a role, a tenant) can be satisfied by anyone; use app_metadata or a table instead.',
  ),
  r(
    'auth_users_exposed',
    'security',
    'security',
    'error',
    'auth.users exposed through a view',
    'A view the API can reach reads auth.users: emails, phone numbers and sign-in details of every user may be visible.',
  ),
  r(
    'security_definer_view',
    'security',
    'security',
    'error',
    'Security definer view',
    'Views run with their owner’s rights unless security_invoker is set, so row level security of the tables underneath is bypassed for callers.',
  ),
  r(
    'api_role_bypasses_rls',
    'security',
    'security',
    'error',
    'API role bypasses row level security',
    'anon or authenticated can become a superuser or a role with BYPASSRLS, so every policy is skipped for API requests.',
  ),
  r(
    'table_owned_by_api_role',
    'security',
    'security',
    'error',
    'Table owned by an API role',
    'A table’s owner is exempt from its row level security. When anon or authenticated own a table, their requests skip its policies.',
  ),
  r(
    'dynamic_sql_in_api_function',
    'security',
    'security',
    'warn',
    'API function builds SQL from strings',
    "EXECUTE with concatenated or %s-formatted text lets a caller inject statements, such as set_config('role', …), that leave the request’s role behind.",
  ),
  r(
    'definer_search_path',
    'security',
    'security',
    'warn',
    'SECURITY DEFINER function with a mutable search_path',
    'A caller can create objects that shadow the ones the function uses and make it run them with its owner’s rights.',
  ),
  r(
    'function_search_path_mutable',
    'security',
    'security',
    'warn',
    'Function search_path mutable',
    'A function without a fixed search_path resolves names through the caller’s search_path, which can change what it does.',
  ),
  r(
    'security_definer_function_executable',
    'security',
    'security',
    'warn',
    'SECURITY DEFINER function callable through the API',
    'anon or authenticated can call this function with /rest/v1/rpc, and it runs with its owner’s rights, bypassing row level security.',
  ),
  r(
    'extension_in_public',
    'security',
    'security',
    'warn',
    'Extension in the public schema',
    'Extension objects in public are exposed through the API and can clash with your names. Install extensions in a separate schema (extensions).',
  ),
  r(
    'materialized_view_in_api',
    'security',
    'security',
    'warn',
    'Materialized view in the API',
    'Materialized views can’t have row level security; every row is visible to roles allowed to select from them.',
  ),
  r(
    'foreign_table_in_api',
    'security',
    'security',
    'warn',
    'Foreign table in the API',
    'Foreign tables can’t have row level security; every row is visible to roles allowed to select from them.',
  ),
  r(
    'sensitive_columns_exposed',
    'security',
    'security',
    'error',
    'Sensitive columns exposed',
    'A table without row level security that the public key can read has columns that look sensitive (passwords, tokens, card or identity numbers).',
  ),
  r(
    'graphql_anon_table_exposed',
    'security',
    'security',
    'info',
    'Table visible in GraphQL to anonymous users',
    'With GraphQL introspection on, the table’s name and columns are listed to anyone with the public key, even if row level security hides its rows.',
  ),
  r(
    'public_bucket_allows_listing',
    'security',
    'security',
    'warn',
    'Public bucket allows listing',
    'Public buckets serve files by URL without a policy. A SELECT policy for anonymous users also lets anyone list every file name in the bucket.',
  ),
  r(
    'auth_leaked_password_protection',
    'security',
    'configuration',
    'warn',
    'Leaked password protection disabled',
    'Passwords known from data breaches are accepted. Turn on Authentication → Settings → Attack protection → Prevent use of leaked passwords.',
  ),
  r(
    'auth_otp_long_expiry',
    'security',
    'configuration',
    'warn',
    'Email links and codes valid for over an hour',
    'A long-lived link or code in an inbox is a longer window for someone else to use it. One hour or less is recommended.',
  ),
  r(
    'auth_insufficient_mfa_options',
    'security',
    'configuration',
    'warn',
    'Too few MFA options',
    'Authenticator apps are off and passkeys aren’t set up, so users can’t protect their accounts with a second factor.',
  ),
  r(
    'auth_anonymous_policies',
    'security',
    'security',
    'warn',
    'Policy allows anonymous users',
    'Anonymous sign-ins are on and anonymous users get the authenticated role. This policy for authenticated doesn’t check the is_anonymous claim, so guests pass it too.',
  ),
  r(
    'no_backup_admin',
    'security',
    'configuration',
    'warn',
    'Only one owner or admin',
    'If that person leaves or loses their second factor, nobody can administer the project. Invite a second owner or admin.',
  ),
  r(
    'ssl_not_enforced',
    'security',
    'configuration',
    'info',
    'Database connections are not encrypted',
    'The database server has ssl off, or BautaBase doesn’t require it (DATABASE_REQUIRE_TLS). Enforce TLS when the database is reached over a network.',
  ),
  r(
    'network_restrictions_unset',
    'security',
    'configuration',
    'info',
    'Any address may reach the project',
    'In production, NETWORK_ALLOWLIST can limit the API, Studio and Realtime to your servers, offices or VPN.',
  ),
  r(
    'unsupported_reg_types',
    'security',
    'schema',
    'warn',
    'Columns of reg* types',
    'Columns of types such as regproc or regclass hold internal identifiers that block pg_upgrade and break after a dump and restore.',
  ),
  // ------------------------------------------------------------------ performance
  r(
    'auth_rls_initplan',
    'performance',
    'performance',
    'warn',
    'Auth function called for every row in a policy',
    'auth.uid(), auth.jwt() or current_setting() in a policy is evaluated again for each row. Wrapping it as (select auth.uid()) runs it once per query.',
  ),
  r(
    'multiple_permissive_policies',
    'performance',
    'performance',
    'warn',
    'Multiple permissive policies',
    'Several permissive policies for the same role and action are all evaluated for every row. Combine them into one.',
  ),
  r(
    'unindexed_foreign_key',
    'performance',
    'performance',
    'info',
    'Unindexed foreign key',
    'Deleting or updating a referenced row scans the whole referencing table.',
  ),
  r(
    'unused_index',
    'performance',
    'performance',
    'info',
    'Unused index',
    'The index has never been used for a scan since statistics were reset; it costs space and slows writes.',
  ),
  r(
    'duplicate_index',
    'performance',
    'performance',
    'warn',
    'Duplicate index',
    'Two indexes cover the same columns the same way; one is enough.',
  ),
  r(
    'invalid_index',
    'performance',
    'performance',
    'warn',
    'Invalid index',
    'A failed concurrent build left an index that is maintained but never used.',
  ),
  r(
    'no_primary_key',
    'performance',
    'schema',
    'warn',
    'No primary key',
    'Rows can’t be identified reliably: replication, Realtime old values and the table editor need a primary key.',
  ),
  r(
    'sequential_scans',
    'performance',
    'performance',
    'info',
    'Frequent sequential scans',
    'A large table is read in full often; an index on the filtered columns would help.',
  ),
  r(
    'dead_rows',
    'performance',
    'performance',
    'info',
    'Many dead rows',
    'Updates and deletes left dead rows that vacuum hasn’t reclaimed yet.',
  ),
  r(
    'slow_query',
    'performance',
    'performance',
    'warn',
    'Slow query',
    'A statement whose average time is high (from pg_stat_statements).',
  ),
  r('slow_route', 'performance', 'performance', 'info', 'Slow API route', 'An API route whose recent latency is high.'),
  r(
    'never_analyzed',
    'performance',
    'performance',
    'warn',
    'Table never analyzed',
    'Without statistics the planner guesses row counts and can choose bad plans.',
  ),
  r(
    'pg_stat_statements',
    'performance',
    'configuration',
    'info',
    'Query statistics unavailable',
    'pg_stat_statements isn’t installed, so slow queries can’t be found.',
  ),
  r(
    'sequence_exhaustion',
    'performance',
    'schema',
    'warn',
    'Sequence running out',
    'When an integer sequence reaches its maximum, inserts fail.',
  ),
  r('json_column', 'performance', 'schema', 'info', 'json column', 'jsonb is faster to query and can be indexed.'),
  r(
    'timestamp_without_tz',
    'performance',
    'schema',
    'info',
    'timestamp without time zone',
    'timestamptz stores an absolute moment; timestamp is ambiguous across time zones.',
  ),
  // ------------------------------------------------------------------ health
  r(
    'long_transaction',
    'health',
    'performance',
    'warn',
    'Long transaction',
    'An open transaction holds locks and stops vacuum from cleaning up.',
  ),
  r(
    'role_statement_timeout',
    'health',
    'configuration',
    'info',
    'Role without statement timeout',
    'A runaway query from this role can run forever.',
  ),
  r(
    'autovacuum_off',
    'health',
    'configuration',
    'warn',
    'Autovacuum off',
    'Tables bloat and transaction ids can wrap around.',
  ),
  r(
    'idle_in_transaction_timeout',
    'health',
    'configuration',
    'info',
    'No idle-in-transaction timeout',
    'A session that never commits holds its locks forever.',
  ),
  r('shared_buffers_small', 'health', 'configuration', 'info', 'Small shared_buffers', 'Most reads go to disk.'),
  r(
    'connections_near_limit',
    'health',
    'configuration',
    'warn',
    'Connections near the limit',
    'New connections will soon be refused.',
  ),
  r(
    'track_io_timing',
    'health',
    'configuration',
    'info',
    'I/O timing not tracked',
    'Query plans and statistics don’t show time spent waiting on disk.',
  ),
  r(
    'check_failed',
    'health',
    'configuration',
    'info',
    'A check could not run',
    'The advisor couldn’t run one of its checks (permissions or version).',
  ),
  ...BATCH9_RULES,
];

export const RULE_BY_KIND = new Map(RULES.map((x) => [x.kind, x]));
/** Kinds not in the catalogue (new ones from the performance advisor) are listed by category. */
export function typeOf(kind: string, category: Category): AdvisorType {
  return RULE_BY_KIND.get(kind)?.type ?? (category === 'security' ? 'security' : 'performance');
}

type Add = (f: Omit<Finding, 'key'> & { key?: string }) => void;
type Query = <T = Record<string, unknown>>(sql: string, values?: unknown[]) => Promise<T[]>;
type Check = (name: string, fn: () => Promise<void>) => Promise<void>;

const SENSITIVE =
  '(password|passwd|pass_hash|secret|api_?key|access_?token|refresh_?token|private_?key|ssn|social_security|tax_?id|credit_?card|card_?number|cvv|iban|passport|national_id|date_of_birth|dob)';

/** The checks added in gap batch 3. `userNs` is the SQL condition for schemas apps own. */
export async function batch3Lints(q: Query, add: Add, check: Check, userNs: string, cfg?: Config) {
  const exposed = (alias: string) =>
    `(has_table_privilege('anon', ${alias}.oid, 'SELECT') OR has_table_privilege('authenticated', ${alias}.oid, 'SELECT'))`;

  await check('policies on tables without RLS', async () => {
    for (const x of await q<{ tbl: string; n: number }>(
      `SELECT format('%I.%I', n.nspname, c.relname) AS tbl, count(p.*)::int AS n
         FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace JOIN pg_policy p ON p.polrelid = c.oid
        WHERE c.relkind IN ('r', 'p') AND NOT c.relrowsecurity AND ${userNs}
        GROUP BY 1`,
    ))
      add({
        kind: 'policy_exists_rls_disabled',
        object: x.tbl,
        category: 'security',
        level: 'error',
        title: `${x.tbl} has ${x.n} polic${x.n === 1 ? 'y' : 'ies'} but row level security is off`,
        detail: 'The policies are ignored until row level security is on.',
        sql: `ALTER TABLE ${x.tbl} ENABLE ROW LEVEL SECURITY;`,
      });
  });

  await check('policy expressions', async () => {
    const policies = await q<{
      tbl: string;
      name: string;
      cmd: string;
      permissive: boolean;
      roles: string[];
      qual: string | null;
      check: string | null;
    }>(
      `SELECT format('%I.%I', n.nspname, c.relname) AS tbl, p.polname AS name,
              CASE p.polcmd WHEN 'r' THEN 'SELECT' WHEN 'a' THEN 'INSERT' WHEN 'w' THEN 'UPDATE' WHEN 'd' THEN 'DELETE' ELSE 'ALL' END AS cmd,
              p.polpermissive AS permissive,
              CASE WHEN p.polroles = '{0}' THEN ARRAY['public'] ELSE ARRAY(SELECT rolname::text FROM pg_roles WHERE oid = ANY(p.polroles) ORDER BY 1) END AS roles,
              pg_get_expr(p.polqual, p.polrelid) AS qual, pg_get_expr(p.polwithcheck, p.polrelid) AS check
         FROM pg_policy p JOIN pg_class c ON c.oid = p.polrelid JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE ${userNs}`,
    );
    const apiRole = (roles: string[]) => roles.some((x) => x === 'public' || x === 'anon' || x === 'authenticated');
    // Function calls that are re-evaluated per row unless wrapped in a scalar subquery.
    const perRow = /(auth\.(uid|jwt|role|email)\(\)|current_setting\()/i;
    const wrapped = /\(\s*SELECT\s+(auth\.(uid|jwt|role|email)\(\)|current_setting\()/gi;
    for (const p of policies) {
      const exprs = [p.qual, p.check].filter(Boolean).join(' ');
      const ident = `${p.name} on ${p.tbl}`;
      if (perRow.test(exprs.replace(wrapped, '')))
        add({
          kind: 'auth_rls_initplan',
          object: `${p.tbl}:${p.name}`,
          category: 'performance',
          level: 'warn',
          title: `Policy ${ident} calls an auth function for every row`,
          detail: `Wrap the call in a subquery, e.g. (select auth.uid()) = user_id, so it runs once per query. Current: ${exprs}`,
        });
      if (/user_metadata/i.test(exprs))
        add({
          kind: 'rls_references_user_metadata',
          object: `${p.tbl}:${p.name}`,
          category: 'security',
          level: 'error',
          title: `Policy ${ident} trusts user_metadata, which users can change`,
          detail: 'Use app_metadata (only the service role can change it) or a lookup table.',
        });
      if (
        p.permissive &&
        p.cmd !== 'SELECT' &&
        apiRole(p.roles) &&
        [p.qual, p.check].filter(Boolean).every((e) => /^\(?\s*true\s*\)?$/i.test(e!)) &&
        (p.qual || p.check)
      )
        add({
          kind: 'rls_policy_always_true',
          object: `${p.tbl}:${p.name}`,
          category: 'security',
          level: 'warn',
          title: `Policy ${ident} lets ${p.roles.join(', ')} ${p.cmd === 'ALL' ? 'change' : p.cmd.toLowerCase()} every row`,
          detail: 'Its condition is true. Limit it to the rows a user owns, e.g. (select auth.uid()) = user_id.',
        });
      if (cfg?.auth.anonymousEnabled && p.roles.includes('authenticated') && !/is_anonymous/i.test(exprs))
        add({
          kind: 'auth_anonymous_policies',
          object: `${p.tbl}:${p.name}`,
          category: 'security',
          level: 'warn',
          title: `Policy ${ident} also lets anonymous (guest) users through`,
          detail:
            "Anonymous users have the authenticated role. If guests shouldn't pass, add: and ((select auth.jwt()) ->> 'is_anonymous')::boolean is false",
        });
    }
    // Several permissive policies for one role and action on one table.
    const groups = new Map<string, string[]>();
    for (const p of policies.filter((x) => x.permissive))
      for (const role of p.roles)
        for (const cmd of p.cmd === 'ALL' ? ['SELECT', 'INSERT', 'UPDATE', 'DELETE'] : [p.cmd]) {
          const k = `${p.tbl}\u0000${role}\u0000${cmd}`;
          groups.set(k, [...(groups.get(k) ?? []), p.name]);
        }
    for (const [k, names] of groups) {
      if (names.length < 2) continue;
      const [tbl, role, cmd] = k.split('\u0000');
      add({
        kind: 'multiple_permissive_policies',
        object: `${tbl}:${role}:${cmd}`,
        category: 'performance',
        level: 'warn',
        title: `${tbl} has ${names.length} permissive ${cmd} policies for ${role}`,
        detail: `${names.join(', ')} are all evaluated for every row. Combine them into one policy with OR.`,
      });
    }
  });

  await check('views', async () => {
    // security_invoker views came in PostgreSQL 15; older servers get the fixes they can run.
    const invokerViews =
      Number((await q<{ v: string }>(`SELECT current_setting('server_version_num') AS v`))[0].v) >= 150000;
    for (const v of await q<{ view: string; invoker: boolean; users: boolean }>(
      `SELECT format('%I.%I', n.nspname, c.relname) AS view,
              coalesce(c.reloptions::text[] && ARRAY['security_invoker=true', 'security_invoker=on', 'security_invoker=1'], false) AS invoker,
              EXISTS (SELECT 1 FROM pg_rewrite rw JOIN pg_depend d ON d.objid = rw.oid
                       WHERE rw.ev_class = c.oid AND d.refobjid = 'auth.users'::regclass) AS users
         FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE c.relkind = 'v' AND ${userNs} AND ${exposed('c')}`,
    )) {
      if (v.users)
        add({
          kind: 'auth_users_exposed',
          object: v.view,
          category: 'security',
          level: 'error',
          title: `View ${v.view} exposes auth.users to the API`,
          detail: invokerViews
            ? 'Revoke it from anon and authenticated, or make it security_invoker and select only the columns a user may see of their own row.'
            : 'Revoke it from anon and authenticated. PostgreSQL 14 has no security_invoker views (they came in 15), so a view over auth.users always runs with its owner’s rights.',
          sql: `REVOKE SELECT ON ${v.view} FROM anon, authenticated;`,
        });
      if (!v.invoker)
        add({
          kind: 'security_definer_view',
          object: v.view,
          category: 'security',
          level: 'error',
          title: `View ${v.view} runs with its owner's rights and bypasses row level security`,
          detail: invokerViews
            ? 'Set security_invoker so the caller’s policies apply to the tables underneath. Forcing row level security on those tables also stops the owner from skipping them.'
            : 'PostgreSQL 14 has no security_invoker views (they came in 15). Force row level security on the tables underneath (ALTER TABLE … FORCE ROW LEVEL SECURITY), so the view’s owner is bound by their policies too, or revoke the view from anon and authenticated.',
          sql: invokerViews
            ? `ALTER VIEW ${v.view} SET (security_invoker = true);`
            : `REVOKE SELECT ON ${v.view} FROM anon, authenticated;`,
        });
    }
  });

  await check('roles that skip row level security', async () => {
    // API requests run as anon or authenticated. If either can become a superuser, a BYPASSRLS
    // role or a table's owner (by membership), row level security no longer protects that table.
    for (const r of await q<{ role: string; via: string }>(
      `SELECT a.rolname AS role, x.rolname AS via
         FROM pg_roles a JOIN pg_roles x ON (x.rolsuper OR x.rolbypassrls) AND pg_has_role(a.oid, x.oid, 'MEMBER')
        WHERE a.rolname IN ('anon', 'authenticated') ORDER BY 1, 2`,
    ))
      add({
        kind: 'api_role_bypasses_rls',
        object: r.role,
        category: 'security',
        level: 'error',
        title:
          r.role === r.via
            ? `API role ${r.role} bypasses row level security`
            : `API role ${r.role} can become ${r.via}, which bypasses row level security`,
        detail: 'Requests run as this role, so every policy is skipped for them.',
        sql:
          r.role === r.via
            ? `ALTER ROLE ${r.role} NOSUPERUSER NOBYPASSRLS;`
            : `REVOKE ${JSON.stringify(r.via)} FROM ${r.role};`,
      });
    for (const t of await q<{ tbl: string; owner: string; via: string }>(
      `SELECT format('%I.%I', n.nspname, c.relname) AS tbl, o.rolname AS owner, a.rolname AS via
         FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace JOIN pg_roles o ON o.oid = c.relowner
         JOIN pg_roles a ON a.rolname IN ('anon', 'authenticated') AND pg_has_role(a.oid, o.oid, 'MEMBER')
        WHERE c.relkind IN ('r', 'p') AND c.relrowsecurity AND NOT c.relforcerowsecurity AND ${userNs} AND ${exposed('c')}
        ORDER BY 1, 3`,
    ))
      add({
        kind: 'table_owned_by_api_role',
        object: t.tbl,
        category: 'security',
        level: 'error',
        title: `Table ${t.tbl} is owned by ${t.owner}, so ${t.via} requests skip its policies`,
        detail:
          'A table’s owner is exempt from its row level security. Give the table to the project owner, or force row level security on it.',
        sql: `ALTER TABLE ${t.tbl} OWNER TO CURRENT_USER;`,
      });
  });

  await check('relations without RLS support', async () => {
    for (const x of await q<{ rel: string; kind: string }>(
      `SELECT format('%I.%I', n.nspname, c.relname) AS rel, c.relkind::text AS kind
         FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE c.relkind IN ('m', 'f') AND ${userNs} AND ${exposed('c')}`,
    ))
      add({
        kind: x.kind === 'm' ? 'materialized_view_in_api' : 'foreign_table_in_api',
        object: x.rel,
        category: 'security',
        level: 'warn',
        title: `${x.kind === 'm' ? 'Materialized view' : 'Foreign table'} ${x.rel} is readable through the API without row level security`,
        detail: 'Revoke access from anon and authenticated, or move it to a schema the API does not expose.',
        sql: `REVOKE SELECT ON ${x.rel} FROM anon, authenticated;`,
      });
  });

  await check('functions', async () => {
    // Only functions in API schemas can be called through /rest/v1/rpc; trigger functions can't be called at all.
    for (const f of await q<{
      fn: string;
      definer: boolean;
      pinned: boolean;
      anon: boolean;
      auth: boolean;
      callable: boolean;
      dynamic: boolean;
    }>(
      `SELECT format('%I.%I(%s)', n.nspname, p.proname, pg_get_function_identity_arguments(p.oid)) AS fn,
              p.prosecdef AS definer, coalesce(p.proconfig::text LIKE '%search_path=%', false) AS pinned,
              has_function_privilege('anon', p.oid, 'EXECUTE') AS anon,
              has_function_privilege('authenticated', p.oid, 'EXECUTE') AS auth,
              (n.nspname = ANY($1) AND p.prorettype <> 'trigger'::regtype) AS callable,
              -- Dynamic SQL built from strings: EXECUTE with || or format('%s').
              (p.prolang = (SELECT oid FROM pg_language WHERE lanname = 'plpgsql')
                AND p.prosrc ~* '\\mexecute\\M' AND (p.prosrc ~ '\\|\\|' OR p.prosrc ~* 'format\\s*\\([^)]*%s')) AS dynamic
         FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
        WHERE ${userNs} AND p.prokind IN ('f', 'p')
          AND NOT EXISTS (SELECT 1 FROM pg_depend d WHERE d.objid = p.oid AND d.deptype = 'e')`,
      [cfg?.apiSchemas ?? ['public']],
    )) {
      // SECURITY DEFINER functions without a search_path are reported by definer_search_path.
      if (!f.definer && !f.pinned)
        add({
          kind: 'function_search_path_mutable',
          object: f.fn,
          category: 'security',
          level: 'warn',
          title: `Function ${f.fn} has a mutable search_path`,
          detail: 'Pin it, and refer to objects by schema-qualified names.',
          sql: `ALTER FUNCTION ${f.fn} SET search_path = '';`,
        });
      if (f.definer && f.callable && (f.anon || f.auth))
        add({
          kind: 'security_definer_function_executable',
          object: f.fn,
          category: 'security',
          level: 'warn',
          title: `SECURITY DEFINER function ${f.fn} can be called by ${f.anon ? 'anyone with the public key' : 'every signed-in user'}`,
          detail:
            'It runs with its owner’s rights through /rest/v1/rpc. Revoke EXECUTE from the API roles, or check the caller inside it.',
          sql: `REVOKE EXECUTE ON FUNCTION ${f.fn} FROM PUBLIC, anon, authenticated;`,
        });
      if (f.dynamic && f.callable && (f.anon || f.auth))
        add({
          kind: 'dynamic_sql_in_api_function',
          object: f.fn,
          category: 'security',
          level: 'warn',
          title: `Function ${f.fn} builds SQL from strings and can be called through the API`,
          detail:
            "If an argument reaches that SQL unquoted, a caller can inject statements, including RESET ROLE, which leaves the row level security of the request behind. Pass values with EXECUTE … USING, and names with format('%I').",
        });
    }
  });

  await check('extensions', async () => {
    for (const e of await q<{ name: string }>(
      `SELECT e.extname AS name FROM pg_extension e JOIN pg_namespace n ON n.oid = e.extnamespace WHERE n.nspname = 'public'`,
    ))
      add({
        kind: 'extension_in_public',
        object: e.name,
        category: 'security',
        level: 'warn',
        title: `Extension ${e.name} is installed in the public schema`,
        detail: e.name === 'plpgsql' ? undefined : 'Move it to its own schema, if the extension allows it.',
        sql: `CREATE SCHEMA IF NOT EXISTS extensions;\nALTER EXTENSION ${e.name} SET SCHEMA extensions;`,
      });
  });

  await check('column types', async () => {
    for (const x of await q<{ tbl: string; col: string; type: string }>(
      `SELECT format('%I.%I', n.nspname, c.relname) AS tbl, a.attname AS col, format_type(a.atttypid, a.atttypmod) AS type
         FROM pg_attribute a JOIN pg_class c ON c.oid = a.attrelid JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE c.relkind IN ('r', 'p') AND a.attnum > 0 AND NOT a.attisdropped AND ${userNs}
          AND a.atttypid IN ('regcollation'::regtype, 'regconfig'::regtype, 'regdictionary'::regtype,
                             'regnamespace'::regtype, 'regoper'::regtype, 'regoperator'::regtype,
                             'regproc'::regtype, 'regprocedure'::regtype)`,
    ))
      add({
        kind: 'unsupported_reg_types',
        object: `${x.tbl}.${x.col}`,
        category: 'schema',
        level: 'warn',
        title: `Column ${x.col} of ${x.tbl} has type ${x.type}`,
        detail: 'Store the name as text instead (cast with ::text); it survives upgrades and restores.',
        sql: `ALTER TABLE ${x.tbl} ALTER COLUMN ${JSON.stringify(x.col)} TYPE text USING ${JSON.stringify(x.col)}::text;`,
      });
  });

  await check('sensitive columns', async () => {
    for (const x of await q<{ tbl: string; cols: string[] }>(
      `SELECT format('%I.%I', n.nspname, c.relname) AS tbl, array_agg(a.attname::text ORDER BY a.attnum) AS cols
         FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace JOIN pg_attribute a ON a.attrelid = c.oid
        WHERE c.relkind IN ('r', 'p') AND NOT c.relrowsecurity AND ${userNs} AND a.attnum > 0 AND NOT a.attisdropped
          AND a.attname ~* $1 AND has_column_privilege('anon', c.oid, a.attnum, 'SELECT')
        GROUP BY 1`,
      [`^${SENSITIVE}$|_${SENSITIVE}$|^${SENSITIVE}_`],
    ))
      add({
        kind: 'sensitive_columns_exposed',
        object: x.tbl,
        category: 'security',
        level: 'error',
        title: `${x.tbl} exposes ${x.cols.join(', ')} to anyone with the public key`,
        detail: 'Turn row level security on, and keep secrets out of tables the API can read.',
        sql: `ALTER TABLE ${x.tbl} ENABLE ROW LEVEL SECURITY;`,
      });
  });

  if (cfg?.graphql.enabled && cfg.graphql.introspection)
    await check('GraphQL exposure', async () => {
      for (const x of await q<{ tbl: string }>(
        `SELECT format('%I.%I', n.nspname, c.relname) AS tbl
           FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
          WHERE c.relkind IN ('r', 'p', 'v', 'm') AND n.nspname = ANY($1) AND has_table_privilege('anon', c.oid, 'SELECT')`,
        [cfg.apiSchemas],
      ))
        add({
          kind: 'graphql_anon_table_exposed',
          object: x.tbl,
          category: 'security',
          level: 'info',
          title: `${x.tbl} is listed in the GraphQL schema for anonymous users`,
          detail: 'Revoke SELECT from anon if guests should not know it exists, or turn GraphQL introspection off.',
        });
    });

  await check('public buckets', async () => {
    for (const x of await q<{ bucket: string; policy: string }>(
      `SELECT b.id AS bucket, p.polname AS policy
         FROM storage.buckets b JOIN pg_policy p ON p.polrelid = 'storage.objects'::regclass
        WHERE b.public AND p.polcmd IN ('r', '*')
          AND (p.polroles = '{0}' OR p.polroles && ARRAY(SELECT oid FROM pg_roles WHERE rolname = 'anon'))
          AND (pg_get_expr(p.polqual, p.polrelid) LIKE '%' || quote_literal(b.id) || '%'
               -- A policy that never mentions bucket_id (USING (true), say) lets anyone list every bucket.
               OR p.polqual IS NULL OR pg_get_expr(p.polqual, p.polrelid) NOT LIKE '%bucket_id%')`,
    ))
      add({
        kind: 'public_bucket_allows_listing',
        object: x.bucket,
        category: 'security',
        level: 'warn',
        title: `Anyone can list every file in the public bucket ${x.bucket} (policy ${x.policy})`,
        detail: 'Public files are served by URL without any policy. Drop the SELECT policy unless listing is intended.',
      });
  });

  await check('administrators', async () => {
    const [m] = await q<{ n: number; total: number }>(
      `SELECT count(*) FILTER (WHERE role IN ('owner', 'admin'))::int AS n, count(*)::int AS total
         FROM bauta.admin_members WHERE status = 'active'`,
    );
    if (m && m.total > 0 && m.n === 1)
      add({
        kind: 'no_backup_admin',
        object: 'members',
        category: 'configuration',
        level: 'warn',
        title: 'Only one active owner or admin can administer this project',
        detail: 'Invite a second owner or admin in Access, so the project is never locked out.',
      });
  });

  await check('database TLS', async () => {
    const [s] = await q<{ ssl: string }>(`SELECT current_setting('ssl') AS ssl`);
    if (cfg && !cfg.databaseRequireTls && !/^(127\.|localhost|\[::1\]|::1)/.test(dbHost(cfg.databaseUrl)))
      add({
        kind: 'ssl_not_enforced',
        object: 'database',
        category: 'configuration',
        level: 'info',
        title:
          s?.ssl === 'on'
            ? 'The database is reached over the network but BautaBase does not require TLS'
            : 'The database server has TLS off and is reached over the network',
        detail: 'Turn ssl on in PostgreSQL, add sslmode=verify-full to DATABASE_URL and set DATABASE_REQUIRE_TLS=true.',
      });
  });

  // Apps that connect through the built-in pooler: their passwords and data cross the network too.
  if (cfg && (cfg.pooler.port !== undefined || cfg.pooler.sessionPort !== undefined)) {
    const p = cfg.pooler;
    const local = /^(127\.|localhost$|::1$)/.test(p.host);
    if (!local && !p.requireTls)
      add({
        kind: 'ssl_not_enforced',
        object: 'pooler',
        category: 'configuration',
        level: cfg.env === 'production' ? 'warn' : 'info',
        title:
          p.tlsCert && p.tlsKey
            ? 'The connection pooler accepts clients without TLS'
            : 'The connection pooler listens on the network without TLS',
        detail:
          p.tlsCert && p.tlsKey
            ? 'Set POOLER_REQUIRE_TLS=true so every client must connect with sslmode=require or stricter.'
            : 'Set POOLER_TLS_CERT and POOLER_TLS_KEY, then POOLER_REQUIRE_TLS=true, so client passwords and data are encrypted.',
      });
  }

  if (cfg) {
    const a = cfg.auth;
    if (!a.password.leakedCheck)
      add({
        kind: 'auth_leaked_password_protection',
        object: 'auth',
        category: 'configuration',
        level: 'warn',
        title: 'Leaked password protection is off',
        detail: 'Authentication → Settings → Attack protection → Prevent use of leaked passwords.',
      });
    if (a.otpTtlSec > 3600)
      add({
        kind: 'auth_otp_long_expiry',
        object: 'auth',
        category: 'configuration',
        level: 'warn',
        title: `Email links and codes stay valid for ${Math.round(a.otpTtlSec / 60)} minutes`,
        detail: 'Authentication → Settings → Emails → Email link and code lifetime: one hour or less.',
      });
    // Phone codes count when they can be sent (an SMS provider; a send-SMS hook is not visible here).
    const phoneMfa = a.mfa.phoneEnabled && a.sms.provider !== 'none';
    if (!a.mfa.totpEnabled && !phoneMfa && !a.passkeys.origins.length)
      add({
        kind: 'auth_insufficient_mfa_options',
        object: 'auth',
        category: 'configuration',
        level: 'warn',
        title: 'Users have no second factor to choose from',
        detail: 'Turn authenticator apps (TOTP) or phone codes on, or set up passkeys.',
      });
    if (cfg.env === 'production' && !cfg.networkAllowlist.length)
      add({
        kind: 'network_restrictions_unset',
        object: 'network',
        category: 'configuration',
        level: 'info',
        title: 'No network restrictions: any address may reach the project',
        detail: 'Project settings → Network restrictions, when only known networks need access.',
      });
  }
}

function dbHost(url: string) {
  try {
    return new URL(url).hostname;
  } catch {
    return '';
  }
}
