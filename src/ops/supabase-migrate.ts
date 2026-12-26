import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import pg from 'pg';
import { dropUnsupportedSettings, pgEnvFromUrl } from '../backup/service.js';

/**
 * Moving a Supabase project to BautaBase (`bauta migrate`): the database side. The source is a
 * Supabase project's Postgres connection string; every session on it is READ ONLY, so nothing
 * here can change the source. The target is the BautaBase project's database.
 *
 *  - inspect:  what the source holds (app schemas, tables and rows, RLS policies, functions,
 *              triggers, grants, extensions, storage buckets and files, auth users);
 *  - plan:     the ordered steps and the blockers, checked against the target;
 *  - database: the app's schemas (not Supabase's own) with their data, functions, triggers, RLS
 *              policies and grants, in one transaction. Policies and grants are recreated from
 *              the source's catalogs, one by one; one that can't be reproduced stops the copy
 *              (nothing is written) unless the caller accepts the gaps, and is always reported;
 *  - storage:  bucket settings and storage policies (files are copied by the server's import);
 *  - validate: rows per table, policies, functions, triggers, grants, buckets and files compared.
 */

/** Schemas Supabase manages: never copied (BautaBase has its own auth and storage). */
const INTERNAL_SCHEMAS = new Set([
  'auth',
  'storage',
  'extensions',
  'graphql',
  'graphql_public',
  'realtime',
  '_realtime',
  'supabase_functions',
  'supabase_migrations',
  'vault',
  'pgsodium',
  'pgsodium_masks',
  'net',
  'cron',
  'pgbouncer',
  '_analytics',
  '_supavisor',
  'pgtle',
  'information_schema',
]);

/** Supabase's platform roles: grants to them are not copied (BautaBase's own roles take their place). */
const INTERNAL_ROLE = /^(postgres|supabase_.*|dashboard_user|pgbouncer|authenticator|pgsodium_.*|pg_.*)$/;

/** Roles whose grants the copy sets to match the source (with any custom role the source grants to). */
const API_ROLES = ['PUBLIC', 'anon', 'authenticated', 'service_role'];

/** Supabase platform extensions that are not copied, and why. */
const PLATFORM_EXTENSIONS: Record<string, string> = {
  plpgsql: 'built in',
  pg_graphql: 'BautaBase serves GraphQL itself at /graphql/v1',
  supabase_vault: 'BautaBase has its own vault schema; Supabase Vault secrets are not copied',
  pgsodium: 'Supabase-managed encryption keys cannot be moved; not available on BautaBase',
  pg_stat_statements: 'server statistics; not copied',
};

export interface TableInfo {
  schema: string;
  name: string;
  rows: number;
  rls: boolean;
  force_rls: boolean;
}

export interface PolicyInfo {
  schema: string;
  table: string;
  name: string;
  permissive: boolean;
  cmd: string;
  roles: string[];
  qual: string | null;
  with_check: string | null;
}

export interface FunctionInfo {
  schema: string;
  name: string;
  args: string;
  kind: string;
  language: string;
  security_definer: boolean;
  definition_md5: string | null;
}

export interface TriggerInfo {
  schema: string;
  table: string;
  name: string;
  function: string;
  definition: string;
}

export interface GrantInfo {
  kind: 'table' | 'sequence' | 'routine' | 'schema' | 'column';
  object: string;
  column: string | null;
  grantee: string;
  privilege: string;
  grantable: boolean;
}

export interface ExtensionInfo {
  name: string;
  version: string;
  schema: string;
  used_by: number;
}

export interface BucketInfo {
  id: string;
  public: boolean;
  file_size_limit: number | null;
  allowed_mime_types: string[] | null;
  objects: number;
  bytes: number;
}

export interface Inventory {
  source: { host: string; database: string; version: string };
  schemas: string[];
  tables: TableInfo[];
  views: number;
  sequences: number;
  policies: PolicyInfo[];
  functions: FunctionInfo[];
  triggers: TriggerInfo[];
  /** Triggers on Supabase's own tables (auth.users, storage.objects) calling the app's functions. */
  internal_triggers: TriggerInfo[];
  grants: GrantInfo[];
  default_privileges: number;
  extensions: ExtensionInfo[];
  /** Foreign keys from app tables to auth.users, as "schema.table". */
  auth_references: string[];
  storage: { present: boolean; buckets: BucketInfo[]; policies: PolicyInfo[] };
  auth: { present: boolean; users: number; deleted_users: number; identities: number };
}

export interface Blocker {
  code: string;
  message: string;
  /** The flag that lets the step go on anyway (the item is then reported, not reproduced). */
  override?: string;
  step: 'auth' | 'database' | 'storage';
}

export interface TargetFacts {
  roles: string[];
  extensions: { name: string; schema: string }[];
  available_extensions: string[];
  existing_tables: string[];
  existing_schemas: string[];
  publications: string[];
  /** Source user ids missing from the target's auth.users. */
  missing_users: number;
  storage_policies: PolicyInfo[];
  buckets: string[];
  /** The target's PostgreSQL major version, when known. */
  server_major?: number;
}

export interface PlanStep {
  step: string;
  command: string;
  summary: string;
  details: string[];
}

export interface Plan {
  created_at: string;
  source: Inventory['source'];
  steps: PlanStep[];
  blockers: Blocker[];
  warnings: string[];
  extensions: { name: string; schema: string; action: 'create' | 'present' | 'skip' | 'missing'; note: string }[];
}

const q = (s: string) => `"${s.replace(/"/g, '""')}"`;
const lit = (s: string) => `'${s.replace(/'/g, "''")}'`;
export const BUCKET_ID = /^[a-z0-9][a-z0-9_-]{1,62}$/;

/** Connect to a database; `readOnly` makes every transaction of the session read-only. */
export async function connect(url: string, opts: { readOnly?: boolean; app?: string } = {}): Promise<pg.Client> {
  const u = new URL(url);
  const mode = u.searchParams.get('sslmode');
  // Supabase requires TLS with certificates from its own CA: encrypted, verified only on request.
  const ssl =
    mode === 'disable' || (!mode && /^(localhost|127\.0\.0\.1|::1|\[::1\])$/.test(u.hostname))
      ? false
      : { rejectUnauthorized: mode === 'verify-full' || mode === 'verify-ca' };
  u.searchParams.delete('sslmode');
  const c = new pg.Client({
    connectionString: u.toString(),
    ssl,
    application_name: opts.app ?? 'bauta-migrate',
    connectionTimeoutMillis: 15_000,
  });
  await c.connect();
  if (opts.readOnly) await c.query('SET SESSION CHARACTERISTICS AS TRANSACTION READ ONLY');
  await c.query(`SET search_path = ''`);
  return c;
}

/** Host and database of a connection string, without the password. */
export function describeUrl(url: string) {
  const u = new URL(url);
  return { host: u.host, database: decodeURIComponent(u.pathname.slice(1)) || 'postgres' };
}

async function appSchemas(c: pg.Client): Promise<string[]> {
  const r = await c.query<{ nspname: string }>(
    `SELECT n.nspname FROM pg_namespace n
      WHERE n.nspname NOT LIKE 'pg\\_%'
        AND NOT EXISTS (SELECT 1 FROM pg_depend d WHERE d.classid = 'pg_namespace'::regclass
                         AND d.objid = n.oid AND d.deptype = 'e')
      ORDER BY 1`,
  );
  return r.rows.map((x) => x.nspname).filter((s) => !INTERNAL_SCHEMAS.has(s) && !s.startsWith('supabase_'));
}

const NOT_EXTENSION_MEMBER = (classid: string, oid: string) =>
  `NOT EXISTS (SELECT 1 FROM pg_depend d WHERE d.classid = '${classid}'::regclass AND d.objid = ${oid} AND d.deptype = 'e')`;

async function tables(c: pg.Client, schemas: string[], counts = true): Promise<TableInfo[]> {
  const r = await c.query<{ schema: string; name: string; rls: boolean; force_rls: boolean }>(
    `SELECT n.nspname AS schema, c.relname AS name, c.relrowsecurity AS rls, c.relforcerowsecurity AS force_rls
       FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = ANY($1) AND c.relkind IN ('r', 'p') AND NOT c.relispartition
        AND ${NOT_EXTENSION_MEMBER('pg_class', 'c.oid')}
      ORDER BY 1, 2`,
    [schemas],
  );
  const out: TableInfo[] = [];
  for (const t of r.rows) {
    const rows = counts
      ? Number((await c.query(`SELECT count(*) AS n FROM ${q(t.schema)}.${q(t.name)}`)).rows[0].n)
      : 0;
    out.push({ ...t, rows });
  }
  return out;
}

async function policies(c: pg.Client, schemas: string[]): Promise<PolicyInfo[]> {
  const r = await c.query(
    `SELECT schemaname AS schema, tablename AS table, policyname AS name, permissive = 'PERMISSIVE' AS permissive,
            cmd, roles::text[] AS roles, qual, with_check
       FROM pg_policies WHERE schemaname = ANY($1) ORDER BY 1, 2, 3`,
    [schemas],
  );
  return r.rows.map((p) => ({ ...p, roles: [...p.roles].sort() }));
}

async function functions(c: pg.Client, schemas: string[]): Promise<FunctionInfo[]> {
  const r = await c.query(
    `SELECT n.nspname AS schema, p.proname AS name, pg_get_function_identity_arguments(p.oid) AS args,
            p.prokind AS kind, l.lanname AS language, p.prosecdef AS security_definer,
            CASE WHEN p.prokind IN ('f', 'p') THEN md5(pg_get_functiondef(p.oid)) END AS definition_md5
       FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace JOIN pg_language l ON l.oid = p.prolang
      WHERE n.nspname = ANY($1) AND ${NOT_EXTENSION_MEMBER('pg_proc', 'p.oid')}
      ORDER BY 1, 2, 3`,
    [schemas],
  );
  return r.rows;
}

async function triggers(c: pg.Client, schemas: string[]): Promise<{ app: TriggerInfo[]; internal: TriggerInfo[] }> {
  const r = await c.query<TriggerInfo & { in_app: boolean }>(
    `SELECT n.nspname AS schema, c.relname AS table, t.tgname AS name,
            format('%I.%I', pn.nspname, p.proname) AS function, pg_get_triggerdef(t.oid) AS definition,
            n.nspname = ANY($1) AS in_app
       FROM pg_trigger t JOIN pg_class c ON c.oid = t.tgrelid JOIN pg_namespace n ON n.oid = c.relnamespace
       JOIN pg_proc p ON p.oid = t.tgfoid JOIN pg_namespace pn ON pn.oid = p.pronamespace
      WHERE NOT t.tgisinternal AND (n.nspname = ANY($1) OR pn.nspname = ANY($1))
      ORDER BY 1, 2, 3`,
    [schemas],
  );
  const strip = ({ in_app: _i, ...t }: TriggerInfo & { in_app: boolean }) => (void _i, t);
  return { app: r.rows.filter((t) => t.in_app).map(strip), internal: r.rows.filter((t) => !t.in_app).map(strip) };
}

/** Explicit grants on the app's objects (owners' own and Supabase's platform roles left out). */
async function grants(c: pg.Client, schemas: string[]): Promise<GrantInfo[]> {
  const r = await c.query<GrantInfo>(
    `WITH objs AS (
       SELECT CASE WHEN c.relkind = 'S' THEN 'sequence' ELSE 'table' END AS kind,
              format('%I.%I', n.nspname, c.relname) AS object, NULL::text AS column,
              coalesce(c.relacl, acldefault(CASE WHEN c.relkind = 'S' THEN 's' ELSE 'r' END::"char", c.relowner)) AS acl,
              c.relowner AS owner
         FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE n.nspname = ANY($1) AND c.relkind IN ('r', 'p', 'v', 'm', 'S', 'f') AND NOT c.relispartition
          AND ${NOT_EXTENSION_MEMBER('pg_class', 'c.oid')}
       UNION ALL
       SELECT 'routine', format('%I.%I(%s)', n.nspname, p.proname, pg_get_function_identity_arguments(p.oid)), NULL,
              coalesce(p.proacl, acldefault('f', p.proowner)), p.proowner
         FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
        WHERE n.nspname = ANY($1) AND p.prokind IN ('f', 'p', 'a', 'w') AND ${NOT_EXTENSION_MEMBER('pg_proc', 'p.oid')}
       UNION ALL
       SELECT 'schema', format('%I', n.nspname), NULL, coalesce(n.nspacl, acldefault('n', n.nspowner)), n.nspowner
         FROM pg_namespace n WHERE n.nspname = ANY($1)
       UNION ALL
       SELECT 'column', format('%I.%I', n.nspname, c.relname), a.attname, a.attacl, c.relowner
         FROM pg_attribute a JOIN pg_class c ON c.oid = a.attrelid JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE n.nspname = ANY($1) AND a.attacl IS NOT NULL AND a.attnum > 0 AND NOT a.attisdropped
     )
     SELECT o.kind, o.object, o.column,
            CASE WHEN x.grantee = 0 THEN 'PUBLIC' ELSE pg_get_userbyid(x.grantee) END AS grantee,
            x.privilege_type AS privilege, x.is_grantable AS grantable
       FROM objs o, aclexplode(o.acl) x
      WHERE x.grantee <> o.owner
      ORDER BY 1, 2, 3, 4, 5`,
    [schemas],
  );
  return r.rows.filter((g) => !INTERNAL_ROLE.test(g.grantee));
}

async function extensions(c: pg.Client, schemas: string[]): Promise<ExtensionInfo[]> {
  // Used by: app objects that depend on one of the extension's objects (column types, defaults,
  // indexes, views, functions), or function bodies that name the extension's schema.
  const r = await c.query<ExtensionInfo>(
    `SELECT e.extname AS name, e.extversion AS version, en.nspname AS schema,
            (SELECT count(DISTINCT (d.classid, d.objid))::int
               FROM pg_depend m JOIN pg_depend d ON d.refclassid = m.classid AND d.refobjid = m.objid
              WHERE m.refclassid = 'pg_extension'::regclass AND m.refobjid = e.oid AND m.deptype = 'e'
                AND d.deptype IN ('n', 'a')
                AND coalesce(
                      (SELECT relnamespace FROM pg_class WHERE d.classid = 'pg_class'::regclass AND oid = d.objid),
                      (SELECT pronamespace FROM pg_proc WHERE d.classid = 'pg_proc'::regclass AND oid = d.objid),
                      (SELECT c2.relnamespace FROM pg_attrdef ad JOIN pg_class c2 ON c2.oid = ad.adrelid
                        WHERE d.classid = 'pg_attrdef'::regclass AND ad.oid = d.objid),
                      (SELECT c3.relnamespace FROM pg_rewrite rw JOIN pg_class c3 ON c3.oid = rw.ev_class
                        WHERE d.classid = 'pg_rewrite'::regclass AND rw.oid = d.objid),
                      (SELECT connamespace FROM pg_constraint WHERE d.classid = 'pg_constraint'::regclass AND oid = d.objid),
                      (SELECT typnamespace FROM pg_type WHERE d.classid = 'pg_type'::regclass AND oid = d.objid)
                    ) IN (SELECT oid FROM pg_namespace WHERE nspname = ANY($1)))
            + (SELECT count(*)::int FROM pg_proc p JOIN pg_namespace pn ON pn.oid = p.pronamespace
                WHERE pn.nspname = ANY($1) AND en.nspname NOT IN ('public', 'pg_catalog')
                  AND p.prosrc ILIKE '%' || en.nspname || '.%') AS used_by
       FROM pg_extension e JOIN pg_namespace en ON en.oid = e.extnamespace
      ORDER BY 1`,
    [schemas],
  );
  return r.rows;
}

async function exists(c: pg.Client, rel: string) {
  return (await c.query(`SELECT to_regclass($1) IS NOT NULL AS ok`, [rel])).rows[0].ok as boolean;
}

/** What the source holds. Read-only. */
export async function inspect(sourceUrl: string): Promise<Inventory> {
  const c = await connect(sourceUrl, { readOnly: true });
  try {
    const schemas = await appSchemas(c);
    const version = (await c.query(`SELECT current_setting('server_version') AS v`)).rows[0].v as string;
    const trig = await triggers(c, schemas);
    const counts = (
      await c.query(
        `SELECT count(*) FILTER (WHERE c.relkind IN ('v', 'm'))::int AS views, count(*) FILTER (WHERE c.relkind = 'S')::int AS sequences,
              (SELECT count(*)::int FROM pg_default_acl d JOIN pg_namespace n ON n.oid = d.defaclnamespace WHERE n.nspname = ANY($1)) AS defacl
         FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = ANY($1)`,
        [schemas],
      )
    ).rows[0];
    const authRefs = await c.query<{ t: string }>(
      `SELECT DISTINCT format('%I.%I', n.nspname, c.relname) AS t
         FROM pg_constraint k JOIN pg_class c ON c.oid = k.conrelid JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE k.contype = 'f' AND k.confrelid = to_regclass('auth.users') AND n.nspname = ANY($1) ORDER BY 1`,
      [schemas],
    );
    const inv: Inventory = {
      source: { ...describeUrl(sourceUrl), version },
      schemas,
      tables: await tables(c, schemas),
      views: counts.views,
      sequences: counts.sequences,
      policies: await policies(c, schemas),
      functions: await functions(c, schemas),
      triggers: trig.app,
      internal_triggers: trig.internal,
      grants: await grants(c, schemas),
      default_privileges: counts.defacl,
      extensions: await extensions(c, schemas),
      auth_references: authRefs.rows.map((r) => r.t),
      storage: { present: false, buckets: [], policies: [] },
      auth: { present: false, users: 0, deleted_users: 0, identities: 0 },
    };
    if ((await exists(c, 'storage.buckets')) && (await exists(c, 'storage.objects'))) {
      const b = await c.query(
        `SELECT b.id, b.public, b.file_size_limit, b.allowed_mime_types,
                count(o.id)::int AS objects, coalesce(sum((o.metadata->>'size')::bigint), 0)::bigint AS bytes
           FROM storage.buckets b LEFT JOIN storage.objects o ON o.bucket_id = b.id
          GROUP BY 1, 2, 3, 4 ORDER BY 1`,
      );
      inv.storage = {
        present: true,
        buckets: b.rows.map((x) => ({
          ...x,
          public: x.public === true,
          file_size_limit: x.file_size_limit === null ? null : Number(x.file_size_limit),
          bytes: Number(x.bytes),
        })),
        policies: await policies(c, ['storage']),
      };
    }
    if (await exists(c, 'auth.users')) {
      const a = (
        await c.query(
          `SELECT count(*) FILTER (WHERE deleted_at IS NULL)::int AS users, count(*) FILTER (WHERE deleted_at IS NOT NULL)::int AS deleted
             FROM auth.users`,
        )
      ).rows[0];
      const ids = (await exists(c, 'auth.identities'))
        ? Number((await c.query(`SELECT count(*) AS n FROM auth.identities`)).rows[0].n)
        : 0;
      inv.auth = { present: true, users: a.users, deleted_users: a.deleted, identities: ids };
    }
    return inv;
  } finally {
    await c.end().catch(() => {});
  }
}

/** Source user ids (not deleted) that the target's auth.users doesn't have. */
async function missingUsers(sourceUrl: string, target: pg.Client): Promise<number> {
  const s = await connect(sourceUrl, { readOnly: true });
  try {
    if (!(await exists(s, 'auth.users'))) return 0;
    const ids = (await s.query<{ id: string }>(`SELECT id::text FROM auth.users WHERE deleted_at IS NULL`)).rows.map(
      (r) => r.id,
    );
    const have = await target.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM auth.users WHERE id = ANY($1::uuid[])`,
      [ids],
    );
    return ids.length - have.rows[0].n;
  } finally {
    await s.end().catch(() => {});
  }
}

export async function targetFacts(targetUrl: string, sourceUrl: string, inv: Inventory): Promise<TargetFacts> {
  const t = await connect(targetUrl);
  try {
    const roles = (await t.query<{ rolname: string }>(`SELECT rolname FROM pg_roles`)).rows.map((r) => r.rolname);
    const ext = (
      await t.query<{ name: string; schema: string }>(
        `SELECT e.extname AS name, n.nspname AS schema FROM pg_extension e JOIN pg_namespace n ON n.oid = e.extnamespace`,
      )
    ).rows;
    const avail = (await t.query<{ name: string }>(`SELECT name FROM pg_available_extensions`)).rows.map((r) => r.name);
    const existing = (
      await t.query<{ t: string }>(
        `SELECT format('%s.%s', n.nspname, c.relname) AS t FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
          WHERE n.nspname = ANY($1) AND c.relkind IN ('r', 'p', 'v', 'm', 'f')`,
        [inv.schemas],
      )
    ).rows.map((r) => r.t);
    const schemas = (await t.query<{ nspname: string }>(`SELECT nspname FROM pg_namespace`)).rows.map((r) => r.nspname);
    const pubs = (await t.query<{ pubname: string }>(`SELECT pubname FROM pg_publication`)).rows.map((r) => r.pubname);
    const buckets = (await exists(t, 'storage.buckets'))
      ? (await t.query<{ id: string }>(`SELECT id FROM storage.buckets`)).rows.map((r) => r.id)
      : [];
    return {
      roles,
      extensions: ext,
      available_extensions: avail,
      existing_tables: existing,
      existing_schemas: schemas,
      publications: pubs,
      missing_users: inv.auth.present ? await missingUsers(sourceUrl, t) : 0,
      storage_policies: await policies(t, ['storage']),
      buckets,
      server_major: Math.floor(
        Number((await t.query(`SELECT current_setting('server_version_num') AS v`)).rows[0].v) / 10000,
      ),
    };
  } finally {
    await t.end().catch(() => {});
  }
}

const policyRoles = (p: PolicyInfo) => p.roles.filter((r) => r !== 'public');
const fmtSize = (n: number) =>
  n < 1024 ** 2
    ? `${(n / 1024).toFixed(1)} KB`
    : n < 1024 ** 3
      ? `${(n / 1024 ** 2).toFixed(1)} MB`
      : `${(n / 1024 ** 3).toFixed(2)} GB`;
export const policyLabel = (p: PolicyInfo) => `${p.schema}.${p.table}: ${p.name}`;
export const grantLabel = (g: GrantInfo) =>
  `${g.privilege}${g.column ? ` (${g.column})` : ''} on ${g.kind === 'column' ? 'table' : g.kind} ${g.object} to ${g.grantee}`;
const samePolicy = (a: PolicyInfo, b: PolicyInfo) =>
  a.cmd === b.cmd &&
  a.permissive === b.permissive &&
  a.roles.join(',') === b.roles.join(',') &&
  norm(a.qual) === norm(b.qual) &&
  norm(a.with_check) === norm(b.with_check);
const norm = (s: string | null) => (s ?? '').replace(/\s+/g, ' ').trim();

/** Storage policies on the target that the source doesn't have (BautaBase's defaults, for one). */
export function extraStoragePolicies(inv: Inventory, facts: TargetFacts) {
  return facts.storage_policies.filter(
    (t) => !inv.storage.policies.some((s) => s.table === t.table && s.name === t.name),
  );
}

/** What can't be reproduced as it is (each one reported; the copy stops unless accepted). */
export function gaps(inv: Inventory, facts: TargetFacts) {
  const roles = new Set(facts.roles);
  const out: { kind: 'policy' | 'grant' | 'trigger'; name: string; reason: string }[] = [];
  for (const p of inv.policies) {
    const missing = policyRoles(p).filter((r) => !roles.has(r));
    if (missing.length)
      out.push({ kind: 'policy', name: policyLabel(p), reason: `role ${missing.join(', ')} does not exist on Bauta` });
  }
  for (const g of inv.grants)
    if (g.grantee !== 'PUBLIC' && !roles.has(g.grantee))
      out.push({ kind: 'grant', name: grantLabel(g), reason: `role ${g.grantee} does not exist on Bauta` });
  for (const t of inv.internal_triggers)
    out.push({
      kind: 'trigger',
      name: `${t.schema}.${t.table}: ${t.name} → ${t.function}()`,
      reason: `on Supabase's own ${t.schema}.${t.table}, which BautaBase replaces (its columns differ); not copied`,
    });
  return out;
}

export function extensionActions(inv: Inventory, facts?: TargetFacts): Plan['extensions'] {
  return inv.extensions.map((e) => {
    if (PLATFORM_EXTENSIONS[e.name])
      return { name: e.name, schema: e.schema, action: 'skip', note: PLATFORM_EXTENSIONS[e.name] };
    if (!facts) return { name: e.name, schema: e.schema, action: 'create', note: 'not checked against BautaBase yet' };
    const here = facts.extensions.find((x) => x.name === e.name);
    if (here && here.schema === e.schema)
      return { name: e.name, schema: e.schema, action: 'present', note: 'installed on BautaBase' };
    if (here)
      return {
        name: e.name,
        schema: e.schema,
        action: e.used_by ? 'missing' : 'present',
        note: `installed on BautaBase in schema ${here.schema}${e.used_by ? `, but ${e.used_by} app object(s) use it from ${e.schema}` : ' (not used by the app)'}`,
      };
    if (facts.available_extensions.includes(e.name))
      return { name: e.name, schema: e.schema, action: 'create', note: `created in schema ${e.schema}` };
    return {
      name: e.name,
      schema: e.schema,
      action: e.used_by ? 'missing' : 'skip',
      note: `not available on BautaBase's PostgreSQL${e.used_by ? `; ${e.used_by} app object(s) use it` : ' (not used by the app)'}`,
    };
  });
}

/** The ordered plan, with blockers, checked against the target. */
export function buildPlan(inv: Inventory, facts: TargetFacts): Plan {
  const blockers: Blocker[] = [];
  const warnings: string[] = [];
  const exts = extensionActions(inv, facts);
  for (const e of exts.filter((x) => x.action === 'missing'))
    blockers.push({ step: 'database', code: 'extension_unavailable', message: `Extension ${e.name}: ${e.note}` });
  for (const e of exts.filter((x) => x.action === 'skip' && x.note !== 'built in'))
    warnings.push(`Extension ${e.name} is not copied: ${e.note}.`);
  const clash = inv.tables.map((t) => `${t.schema}.${t.name}`).filter((t) => facts.existing_tables.includes(t));
  if (clash.length)
    blockers.push({
      step: 'database',
      code: 'tables_exist',
      message: `${clash.length} table(s) already exist on BautaBase: ${clash.slice(0, 10).join(', ')}${clash.length > 10 ? ', …' : ''}`,
    });
  if (inv.auth_references.length && facts.missing_users)
    blockers.push({
      step: 'database',
      code: 'users_first',
      message: `${inv.auth_references.join(', ')} reference auth.users, and ${facts.missing_users} Supabase user(s) are not on BautaBase yet: run \`bauta migrate auth\` first`,
    });
  for (const g of gaps(inv, facts))
    blockers.push({
      step: 'database',
      code: `${g.kind}_gap`,
      message: `${g.name}: ${g.reason}`,
      override: '--allow-gaps',
    });
  for (const b of inv.storage.buckets.filter((x) => !BUCKET_ID.test(x.id)))
    blockers.push({
      step: 'storage',
      code: 'bucket_id',
      message: `Bucket "${b.id}": BautaBase bucket ids are 2-63 lowercase letters, digits, - and _`,
    });
  const extra = extraStoragePolicies(inv, facts);
  if (extra.length)
    blockers.push({
      step: 'storage',
      code: 'target_storage_policies',
      message: `Bauta has storage policies the Supabase project doesn't (${extra.map((p) => `${p.table}: ${p.name}`).join(', ')}); they may allow more than the source did`,
      override: '--replace-storage-policies (drop them) or --keep-target-policies',
    });
  const definers = inv.functions.filter((f) => f.security_definer);
  if (definers.length)
    warnings.push(
      `${definers.length} SECURITY DEFINER function(s) (${definers.map((f) => `${f.schema}.${f.name}`).join(', ')}) will be owned by, and run as, the role that runs the copy.`,
    );
  if (inv.default_privileges)
    warnings.push(
      `${inv.default_privileges} ALTER DEFAULT PRIVILEGES setting(s) are not copied: tables created later on BautaBase get BautaBase's default grants.`,
    );
  const files = inv.storage.buckets.reduce((n, b) => n + b.objects, 0);
  const bytes = inv.storage.buckets.reduce((n, b) => n + b.bytes, 0);
  const rows = inv.tables.reduce((n, t) => n + t.rows, 0);
  const steps: PlanStep[] = [
    {
      step: 'auth',
      command: 'bauta migrate auth [--sessions]',
      summary: inv.auth.present
        ? `Import ${inv.auth.users} user(s) with passwords, identities and MFA`
        : 'No auth schema on the source',
      details: [
        `${inv.auth.identities} login identities; ${inv.auth.deleted_users} deleted user(s) skipped`,
        inv.auth_references.length
          ? `First, because ${inv.auth_references.join(', ')} reference auth.users`
          : 'No app table references auth.users',
      ],
    },
    {
      step: 'database',
      command: 'bauta migrate database [--dry-run] [--allow-gaps]',
      summary: `Copy schema(s) ${inv.schemas.join(', ')}: ${inv.tables.length} table(s), ${rows} row(s)`,
      details: [
        `${inv.policies.length} RLS policies on ${inv.tables.filter((t) => t.rls).length} table(s) with RLS enabled`,
        `${inv.functions.length} function(s), ${inv.triggers.length} trigger(s), ${inv.views} view(s), ${inv.sequences} sequence(s)`,
        `${inv.grants.length} grant(s) to ${[...new Set(inv.grants.map((g) => g.grantee))].join(', ') || 'nobody'}`,
        ...exts.filter((e) => e.action === 'create').map((e) => `Create extension ${e.name} in schema ${e.schema}`),
        'One transaction: on any error nothing is written',
      ],
    },
    {
      step: 'storage',
      command: 'bauta migrate storage --s3-endpoint <url> --s3-access-key-id <id> (SUPABASE_S3_SECRET_ACCESS_KEY)',
      summary: inv.storage.present
        ? `${inv.storage.buckets.length} bucket(s), ${files} file(s) (${fmtSize(bytes)}), ${inv.storage.policies.length} storage policies`
        : 'No storage schema on the source',
      details: [
        'Bucket settings (public, size limit, allowed types) and storage policies',
        'Files through the Supabase S3 endpoint; re-runnable: files already copied are skipped',
      ],
    },
    {
      step: 'validate',
      command: 'bauta migrate validate',
      summary: 'Compare rows, policies, functions, triggers, grants, buckets and files',
      details: ['Exits non-zero on any difference'],
    },
    {
      step: 'cutover',
      command: 'bauta migrate cutover',
      summary: 'Checklist: final delta, then the URLs and keys to switch in your app',
      details: ['Reads only; changes nothing on Supabase'],
    },
  ];
  return { created_at: new Date().toISOString(), source: inv.source, steps, blockers, warnings, extensions: exts };
}

export function planText(p: Plan): string {
  const l: string[] = [
    `Migration plan: Supabase ${p.source.host}/${p.source.database} (PostgreSQL ${p.source.version}) → Bauta`,
    '',
  ];
  p.steps.forEach((s, i) => {
    l.push(`${i + 1}. ${s.step}: ${s.summary}`, `   $ ${s.command}`);
    for (const d of s.details) l.push(`   - ${d}`);
  });
  l.push('', p.blockers.length ? `Blockers (${p.blockers.length}):` : 'Blockers: none');
  for (const b of p.blockers)
    l.push(`  [${b.step}] ${b.message}${b.override ? ` (to continue anyway: ${b.override})` : ''}`);
  if (p.warnings.length) l.push('', 'Warnings:', ...p.warnings.map((w) => `  ${w}`));
  return l.join('\n') + '\n';
}

// Running the PostgreSQL tools --------------------------------------------------------------

const tool = (name: string) => (process.env.PG_BIN_DIR ? path.join(process.env.PG_BIN_DIR, name) : name);

function exec(
  cmd: string,
  args: string[],
  env: NodeJS.ProcessEnv,
): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    const c = spawn(tool(cmd), args, { env, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    c.stdout.on('data', (d) => (stdout += d));
    c.stderr.on('data', (d) => (stderr += d));
    c.on('error', (e) => resolve({ code: -1, stdout, stderr: `${stderr}${cmd}: ${e.message}` }));
    c.on('close', (code) => resolve({ code: code ?? -1, stdout, stderr }));
  });
}

/** TOC entries the copy leaves out: schemas (created first), and grants and policies (recreated one by one). */
const SKIP_TOC = /^\d+; \d+ \d+ (ACL|DEFAULT ACL|POLICY|SCHEMA|PUBLICATION(?! TABLE)|COMMENT - SCHEMA) /;

export interface DatabaseResult {
  status: 'copied' | 'dry_run' | 'stopped' | 'failed';
  gaps: { kind: string; name: string; reason: string }[];
  error?: string;
  tables: number;
  rows: number;
}

function sqlPolicy(p: PolicyInfo) {
  const roles = p.roles.map((r) => (r === 'public' ? 'PUBLIC' : q(r))).join(', ');
  return (
    `CREATE POLICY ${q(p.name)} ON ${q(p.schema)}.${q(p.table)} AS ${p.permissive ? 'PERMISSIVE' : 'RESTRICTIVE'} FOR ${p.cmd} TO ${roles}` +
    (p.qual !== null ? ` USING (${p.qual})` : '') +
    (p.with_check !== null ? ` WITH CHECK (${p.with_check})` : '')
  );
}

const onObject = (g: { kind: GrantInfo['kind']; object: string }) =>
  `${g.kind === 'column' ? 'TABLE' : g.kind.toUpperCase()} ${g.object}`;
function sqlGrant(g: GrantInfo) {
  const who = g.grantee === 'PUBLIC' ? 'PUBLIC' : q(g.grantee);
  return `GRANT ${g.privilege}${g.column ? ` (${q(g.column)})` : ''} ON ${onObject(g)} TO ${who}${g.grantable ? ' WITH GRANT OPTION' : ''}`;
}

/** A statement that, when it fails, is recorded as a gap instead of failing the transaction. */
function guarded(kind: string, name: string, sql: string) {
  const tag = `m${randomBytes(6).toString('hex')}`;
  return `DO $${tag}$ BEGIN EXECUTE ${dollar(sql)}; EXCEPTION WHEN OTHERS THEN INSERT INTO pg_temp.bauta_migrate_gaps VALUES (${lit(kind)}, ${lit(name)}, SQLERRM); END $${tag}$;`;
}
const dollar = (s: string) => {
  let tag = 'q';
  while (s.includes(`$${tag}$`)) tag = `q${randomBytes(3).toString('hex')}`;
  return `$${tag}$${s}$${tag}$`;
};

/**
 * Copy the app's schemas with their data. Everything runs in one psql transaction: an error
 * anywhere (or a gap, unless `allowGaps`) rolls it all back. `dryRun` rehearses and rolls back.
 */
export async function copyDatabase(
  sourceUrl: string,
  targetUrl: string,
  inv: Inventory,
  facts: TargetFacts,
  o: { dir: string; allowGaps?: boolean; dryRun?: boolean; log?: (l: string) => void },
): Promise<DatabaseResult> {
  const log = o.log ?? (() => {});
  const known = gaps(inv, facts);
  const result: DatabaseResult = {
    status: 'failed',
    gaps: known,
    tables: inv.tables.length,
    rows: inv.tables.reduce((n, t) => n + t.rows, 0),
  };
  if (known.length && !o.allowGaps) {
    result.status = 'stopped';
    result.error = `${known.length} item(s) can't be reproduced on BautaBase; nothing was written`;
    return result;
  }
  await mkdir(o.dir, { recursive: true });
  const dump = path.join(o.dir, 'database.dump');
  const srcEnv = {
    ...pgEnvFromUrl(sourceUrl, { appName: 'bauta-migrate' }),
    PGOPTIONS: '-c default_transaction_read_only=on',
  };
  const dstEnv = pgEnvFromUrl(targetUrl, { appName: 'bauta-migrate' });
  log(`Dumping ${inv.schemas.join(', ')} from the source (read-only)`);
  const d = await exec(
    'pg_dump',
    [
      '--format=custom',
      '--no-owner',
      '--no-subscriptions',
      '--no-tablespaces',
      '-f',
      dump,
      ...inv.schemas.flatMap((s) => ['-n', s]),
    ],
    srcEnv,
  );
  if (d.code !== 0) return { ...result, error: `pg_dump failed: ${lastLine(d.stderr)}` };
  const list = await exec('pg_restore', ['-l', dump], process.env);
  if (list.code !== 0) return { ...result, error: `pg_restore -l failed: ${lastLine(list.stderr)}` };
  const pubs = new Set(facts.publications);
  const kept = list.stdout.split('\n').filter((line) => {
    if (SKIP_TOC.test(line)) return false;
    // Publication membership only for a publication BautaBase has (supabase_realtime).
    const m = /^\d+; \d+ \d+ PUBLICATION TABLE \S+ (\S+) /.exec(line);
    return !m || pubs.has(m[1]);
  });
  const listFile = path.join(o.dir, 'database.list');
  await writeFile(listFile, kept.join('\n'));
  const rawSql = path.join(o.dir, 'database.raw.sql');
  const r = await exec('pg_restore', ['--no-owner', '--no-acl', '-L', listFile, '-f', rawSql, dump], process.env);
  if (r.code !== 0) return { ...result, error: `pg_restore failed: ${lastLine(r.stderr)}` };
  // Newer client tools write settings an older target doesn't know (pg_restore 17 starts with
  // `SET transaction_timeout`, which PostgreSQL 16 and older reject): those header lines are dropped.
  const restoreSql = path.join(o.dir, 'database.sql');
  await pipeline(
    createReadStream(rawSql),
    dropUnsupportedSettings(facts.server_major ?? 17),
    createWriteStream(restoreSql),
  );

  const exts = extensionActions(inv, facts).filter((e) => e.action === 'create');
  const roles = new Set(facts.roles);
  const managed = [...new Set([...API_ROLES, ...inv.grants.map((g) => g.grantee)])].filter(
    (x) => x === 'PUBLIC' || roles.has(x),
  );
  const objects = new Map<string, { kind: GrantInfo['kind']; object: string }>();
  for (const k of await allAppObjects(sourceUrl, inv.schemas)) objects.set(`${k.kind} ${k.object}`, k);
  const lines = [
    `SET client_min_messages = warning;`,
    `CREATE TEMP TABLE bauta_migrate_gaps (kind text, name text, reason text);`,
    ...[...new Set(exts.map((e) => e.schema))].map((s) => `CREATE SCHEMA IF NOT EXISTS ${q(s)};`),
    ...exts.map((e) => `CREATE EXTENSION IF NOT EXISTS ${q(e.name)} WITH SCHEMA ${q(e.schema)};`),
    ...inv.schemas.map((s) => `CREATE SCHEMA IF NOT EXISTS ${q(s)};`),
    `\\i '${restoreSql.replace(/'/g, "''")}'`,
    `SET search_path = '';`,
    // Grants: the API roles' (and the source's own roles') privileges on each object are set to
    // the source's, on BautaBase's side too (BautaBase's default privileges included).
    ...[...objects.values()]
      .filter((x) => x.kind !== 'column')
      .flatMap((x) =>
        managed
          .filter((m) => !(x.kind === 'schema' && m === 'PUBLIC'))
          .map((m) => `REVOKE ALL ON ${onObject(x)} FROM ${m === 'PUBLIC' ? 'PUBLIC' : q(m)};`),
      ),
    ...inv.grants
      .filter((g) => g.grantee === 'PUBLIC' || roles.has(g.grantee))
      .map((g) => guarded('grant', grantLabel(g), sqlGrant(g))),
    ...inv.policies
      .filter((p) => policyRoles(p).every((x) => roles.has(x)))
      .map((p) => guarded('policy', policyLabel(p), sqlPolicy(p))),
    `DO $end$ DECLARE g text; BEGIN
       SELECT json_agg(json_build_object('kind', kind, 'name', name, 'reason', reason))::text INTO g FROM pg_temp.bauta_migrate_gaps;
       IF g IS NOT NULL THEN ${o.allowGaps ? `RAISE WARNING 'BAUTA_GAPS %', g;` : `RAISE EXCEPTION 'BAUTA_GAPS %', g;`} END IF;
       ${o.dryRun ? `RAISE EXCEPTION 'BAUTA_DRY_RUN';` : ''}
     END $end$;`,
  ];
  const mainSql = path.join(o.dir, 'migrate.sql');
  await writeFile(mainSql, lines.join('\n') + '\n');
  log(
    o.dryRun
      ? 'Rehearsing the restore on BautaBase (rolled back at the end)'
      : 'Restoring into BautaBase (one transaction)',
  );
  const p = await exec('psql', ['-X', '-q', '-1', '-v', 'ON_ERROR_STOP=1', '-f', mainSql], dstEnv);
  const found = /BAUTA_GAPS (\[.*\])/.exec(p.stderr);
  if (found) result.gaps = [...known, ...(JSON.parse(found[1]) as DatabaseResult['gaps'])];
  if (p.code === 0) result.status = 'copied';
  else if (/BAUTA_DRY_RUN/.test(p.stderr)) result.status = 'dry_run';
  else if (found && !o.allowGaps) {
    result.status = 'stopped';
    result.error = `${result.gaps.length} item(s) could not be reproduced on BautaBase; nothing was written`;
  } else result.error = `Restore failed, nothing was written: ${firstError(p.stderr)}`;
  return result;
}

async function allAppObjects(sourceUrl: string, schemas: string[]) {
  const c = await connect(sourceUrl, { readOnly: true });
  try {
    const r = await c.query<{ kind: GrantInfo['kind']; object: string }>(
      `SELECT CASE WHEN c.relkind = 'S' THEN 'sequence' ELSE 'table' END AS kind, format('%I.%I', n.nspname, c.relname) AS object
         FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE n.nspname = ANY($1) AND c.relkind IN ('r', 'p', 'v', 'm', 'S', 'f') AND NOT c.relispartition
          AND ${NOT_EXTENSION_MEMBER('pg_class', 'c.oid')}
       UNION ALL
       SELECT 'routine', format('%I.%I(%s)', n.nspname, p.proname, pg_get_function_identity_arguments(p.oid))
         FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
        WHERE n.nspname = ANY($1) AND p.prokind IN ('f', 'p') AND ${NOT_EXTENSION_MEMBER('pg_proc', 'p.oid')}
       UNION ALL
       SELECT 'schema', format('%I', nspname) FROM pg_namespace WHERE nspname = ANY($1)`,
      [schemas],
    );
    return r.rows;
  } finally {
    await c.end().catch(() => {});
  }
}

const lastLine = (s: string) => s.trim().split('\n').pop() ?? '';
const firstError = (s: string) =>
  (s.split('\n').find((l) => /ERROR:/.test(l)) ?? lastLine(s)).replace(/^.*?ERROR:\s*/, '').trim();

// Storage -----------------------------------------------------------------------------------

export interface StorageSetup {
  buckets_created: string[];
  buckets_updated: string[];
  policies_created: string[];
  policies_dropped: string[];
  gaps: { kind: string; name: string; reason: string }[];
  status: 'done' | 'stopped';
  error?: string;
}

/**
 * Buckets (with their settings) and storage policies, in one transaction on the target. A
 * storage policy that can't be created stops it all unless `allowGaps`; storage policies on BautaBase
 * that the source doesn't have stop it unless they are replaced (dropped) or kept on purpose.
 */
export async function setupStorage(
  targetUrl: string,
  inv: Inventory,
  facts: TargetFacts,
  o: { allowGaps?: boolean; replacePolicies?: boolean; keepTargetPolicies?: boolean },
): Promise<StorageSetup> {
  const out: StorageSetup = {
    buckets_created: [],
    buckets_updated: [],
    policies_created: [],
    policies_dropped: [],
    gaps: [],
    status: 'stopped',
  };
  const bad = inv.storage.buckets.filter((b) => !BUCKET_ID.test(b.id));
  if (bad.length) {
    out.error = `Bucket id(s) BautaBase can't use: ${bad.map((b) => b.id).join(', ')}`;
    return out;
  }
  const extra = extraStoragePolicies(inv, facts);
  if (extra.length && !o.replacePolicies && !o.keepTargetPolicies) {
    out.error = `Bauta has storage policies the source doesn't: ${extra.map((p) => `${p.table}: ${p.name}`).join(', ')}. Pass --replace-storage-policies to drop them, or --keep-target-policies to keep them.`;
    return out;
  }
  const roles = new Set(facts.roles);
  const t = await connect(targetUrl);
  try {
    await t.query('BEGIN');
    for (const b of inv.storage.buckets) {
      const r = await t.query<{ created: boolean }>(
        `INSERT INTO storage.buckets (id, public, file_size_limit, allowed_mime_types) VALUES ($1, $2, $3, $4)
         ON CONFLICT (id) DO UPDATE SET public = EXCLUDED.public, file_size_limit = EXCLUDED.file_size_limit,
                                        allowed_mime_types = EXCLUDED.allowed_mime_types
         RETURNING (xmax = 0) AS created`,
        [b.id, b.public, b.file_size_limit, b.allowed_mime_types],
      );
      (r.rows[0].created ? out.buckets_created : out.buckets_updated).push(b.id);
    }
    if (o.replacePolicies)
      for (const p of extra) {
        await t.query(`DROP POLICY ${q(p.name)} ON storage.${q(p.table)}`);
        out.policies_dropped.push(policyLabel(p));
      }
    for (const p of inv.storage.policies) {
      const here = facts.storage_policies.find((x) => x.table === p.table && x.name === p.name);
      if (here && samePolicy(here, p)) continue; // copied by an earlier run
      const missing = policyRoles(p).filter((r) => !roles.has(r));
      if (missing.length) {
        out.gaps.push({
          kind: 'policy',
          name: policyLabel(p),
          reason: `role ${missing.join(', ')} does not exist on Bauta`,
        });
        continue;
      }
      await t.query('SAVEPOINT p');
      try {
        if (here) await t.query(`DROP POLICY ${q(p.name)} ON storage.${q(p.table)}`);
        await t.query(sqlPolicy(p));
        await t.query('RELEASE SAVEPOINT p');
        out.policies_created.push(policyLabel(p));
      } catch (e) {
        await t.query('ROLLBACK TO SAVEPOINT p');
        out.gaps.push({ kind: 'policy', name: policyLabel(p), reason: (e as Error).message });
      }
    }
    if (out.gaps.length && !o.allowGaps) {
      await t.query('ROLLBACK');
      out.error = `${out.gaps.length} storage policy(ies) can't be reproduced on BautaBase; nothing was written`;
      return out;
    }
    await t.query('COMMIT');
    out.status = 'done';
    return out;
  } catch (e) {
    await t.query('ROLLBACK').catch(() => {});
    throw e;
  } finally {
    await t.end().catch(() => {});
  }
}

/**
 * After the files are copied: each file's owner, content type and cache setting as Supabase
 * recorded them (an import sees only the bytes), so policies on `owner` keep working.
 */
export async function copyObjectMetadata(sourceUrl: string, targetUrl: string, bucket: string): Promise<number> {
  const s = await connect(sourceUrl, { readOnly: true });
  const t = await connect(targetUrl);
  try {
    const hasOwnerId = (
      await s.query(
        `SELECT 1 FROM pg_attribute WHERE attrelid = 'storage.objects'::regclass AND attname = 'owner_id' AND NOT attisdropped`,
      )
    ).rowCount;
    let n = 0;
    for (let after = ''; ;) {
      const r = await s.query<{ name: string; owner: string | null; mime: string | null; cache: string | null }>(
        `SELECT name, ${hasOwnerId ? `coalesce(owner::text, owner_id)` : 'owner::text'} AS owner,
                metadata->>'mimetype' AS mime, metadata->>'cacheControl' AS cache
           FROM storage.objects WHERE bucket_id = $1 AND name > $2 ORDER BY name COLLATE "C" LIMIT 1000`,
        [bucket, after],
      );
      if (!r.rows.length) break;
      after = r.rows[r.rows.length - 1].name;
      const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
      const u = await t.query(
        `UPDATE storage.objects o SET owner = coalesce(x.owner::uuid, o.owner), mime_type = coalesce(x.mime, o.mime_type),
                cache_control = coalesce(x.cache, o.cache_control)
           FROM unnest($2::text[], $3::text[], $4::text[], $5::text[]) AS x(name, owner, mime, cache)
          WHERE o.bucket_id = $1 AND o.name = x.name`,
        [
          bucket,
          r.rows.map((x) => x.name),
          r.rows.map((x) => (x.owner && uuid.test(x.owner) ? x.owner : null)),
          r.rows.map((x) => (x.mime && /^[\w.+-]+\/[\w.+-]+$/.test(x.mime) ? x.mime : null)),
          r.rows.map((x) => (x.cache ? (/^\d+$/.test(x.cache) ? `max-age=${x.cache}` : x.cache) : null)),
        ],
      );
      n += u.rowCount ?? 0;
      if (r.rows.length < 1000) break;
    }
    return n;
  } finally {
    await s.end().catch(() => {});
    await t.end().catch(() => {});
  }
}

// Validate ----------------------------------------------------------------------------------

export interface Check {
  area: string;
  name: string;
  source: string;
  target: string;
  ok: boolean;
}

/** Everything compared between source and target; `ok` is false on any difference. */
export async function validate(sourceUrl: string, targetUrl: string): Promise<{ ok: boolean; checks: Check[] }> {
  const s = await connect(sourceUrl, { readOnly: true });
  const t = await connect(targetUrl);
  const checks: Check[] = [];
  const add = (area: string, name: string, a: unknown, b: unknown) =>
    checks.push({ area, name, source: String(a ?? '—'), target: String(b ?? '—'), ok: a === b });
  try {
    const schemas = await appSchemas(s);
    const [st, tt] = [await tables(s, schemas), await tables(t, schemas)];
    for (const x of st) {
      const y = tt.find((z) => z.schema === x.schema && z.name === x.name);
      add('rows', `${x.schema}.${x.name}`, x.rows, y?.rows);
      add('rls', `${x.schema}.${x.name}`, rlsLabel(x), y && rlsLabel(y));
    }
    const setCheck = <T>(area: string, a: T[], b: T[], key: (x: T) => string, def: (x: T) => string) => {
      const am = new Map(a.map((x) => [key(x), def(x)]));
      const bm = new Map(b.map((x) => [key(x), def(x)]));
      for (const k of new Set([...am.keys(), ...bm.keys()]))
        add(
          area,
          k,
          am.has(k) ? 'present' : undefined,
          bm.has(k) ? (am.get(k) === bm.get(k) ? 'present' : 'differs') : undefined,
        );
    };
    const pdef = (p: PolicyInfo) => JSON.stringify([p.cmd, p.permissive, p.roles, norm(p.qual), norm(p.with_check)]);
    setCheck('policy', await policies(s, schemas), await policies(t, schemas), policyLabel, pdef);
    if (await exists(s, 'storage.objects'))
      setCheck('storage policy', await policies(s, ['storage']), await policies(t, ['storage']), policyLabel, pdef);
    setCheck(
      'function',
      await functions(s, schemas),
      await functions(t, schemas),
      (f) => `${f.schema}.${f.name}(${f.args})`,
      (f) => `${f.definition_md5}`,
    );
    setCheck(
      'trigger',
      (await triggers(s, schemas)).app,
      (await triggers(t, schemas)).app,
      (x) => `${x.schema}.${x.table}: ${x.name}`,
      (x) => x.definition,
    );
    const tRoles = new Set(
      (await t.query<{ rolname: string }>(`SELECT rolname FROM pg_roles`)).rows.map((r) => r.rolname),
    );
    const sg = await grants(s, schemas);
    const managed = new Set([...API_ROLES, ...sg.map((g) => g.grantee)]);
    const relevant = (g: GrantInfo) => managed.has(g.grantee) && !(g.kind === 'schema' && g.grantee === 'PUBLIC');
    setCheck(
      'grant',
      sg.filter(relevant),
      (await grants(t, schemas)).filter((g) => relevant(g) && (g.grantee === 'PUBLIC' || tRoles.has(g.grantee))),
      grantLabel,
      (g) => String(g.grantable),
    );
    if ((await exists(s, 'storage.buckets')) && (await exists(t, 'storage.buckets'))) {
      const sb = await s.query(
        `SELECT b.id, b.public, b.file_size_limit, b.allowed_mime_types, count(o.id)::int AS n,
                coalesce(sum((o.metadata->>'size')::bigint), 0)::text AS bytes
           FROM storage.buckets b LEFT JOIN storage.objects o ON o.bucket_id = b.id GROUP BY 1, 2, 3, 4 ORDER BY 1`,
      );
      const tb = await t.query(
        `SELECT b.id, b.public, b.file_size_limit, b.allowed_mime_types, count(o.id)::int AS n,
                coalesce(sum(o.size), 0)::text AS bytes
           FROM storage.buckets b LEFT JOIN storage.objects o ON o.bucket_id = b.id GROUP BY 1, 2, 3, 4`,
      );
      const settings = (b: Record<string, unknown>) =>
        `public=${b.public} limit=${b.file_size_limit ?? 'none'} types=${(b.allowed_mime_types as string[] | null)?.join(',') ?? 'any'}`;
      for (const b of sb.rows) {
        const y = tb.rows.find((z) => z.id === b.id);
        add('bucket', b.id, settings(b), y && settings(y));
        add('files', b.id, b.n, y?.n);
        add('bytes', b.id, b.bytes, y?.bytes);
      }
    }
    if (await exists(s, 'auth.users')) {
      const ids = (await s.query<{ id: string }>(`SELECT id::text FROM auth.users WHERE deleted_at IS NULL`)).rows.map(
        (r) => r.id,
      );
      const here = (await t.query(`SELECT count(*)::int AS n FROM auth.users WHERE id = ANY($1::uuid[])`, [ids]))
        .rows[0].n;
      add('auth', 'users (by id)', ids.length, here);
    }
    return { ok: checks.every((c) => c.ok), checks };
  } finally {
    await s.end().catch(() => {});
    await t.end().catch(() => {});
  }
}

const rlsLabel = (x: TableInfo) => (x.rls ? (x.force_rls ? 'forced' : 'enabled') : 'off');

// State (for resuming) ------------------------------------------------------------------------

export interface MigrationState {
  steps: Record<string, { at: string; status: string }>;
  buckets: Record<string, { status: 'done' | 'failed'; files: number; skipped: number; at: string }>;
}

export async function readState(dir: string): Promise<MigrationState> {
  try {
    return JSON.parse(await readFile(path.join(dir, 'state.json'), 'utf8')) as MigrationState;
  } catch {
    return { steps: {}, buckets: {} };
  }
}

export async function saveState(dir: string, st: MigrationState) {
  await mkdir(dir, { recursive: true });
  await writeFile(path.join(dir, 'state.json'), JSON.stringify(st, null, 2) + '\n');
}
