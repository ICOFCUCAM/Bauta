import type pg from 'pg';

/**
 * A structured snapshot of a database's schema (design 08): everything a diff, an ERD or
 * documentation needs, from one query, as plain JSON (so the CLI can compare a local database,
 * a scratch database and a remote project the same way).
 *
 * Platform schemas (auth, storage, bauta, sentinel, realtime, system catalogs) are left out:
 * they belong to BautaBase's own migrations. Objects that belong to extensions are left out too.
 */

export const PLATFORM_SCHEMAS = [
  'pg_catalog',
  'information_schema',
  'auth',
  'storage',
  'realtime',
  'bauta',
  'sentinel',
  'vault',
  'pgmq',
  'pgmq_public',
  'pg_toast',
  'bauta_logs',
];

export interface Column {
  name: string;
  type: string;
  nullable: boolean;
  default: string | null;
  identity: 'a' | 'd' | null;
  generated: string | null;
  comment: string | null;
}
export interface Constraint {
  name: string;
  type: 'p' | 'u' | 'f' | 'c' | 'x';
  definition: string;
  columns: string[];
  /** Foreign keys: the referenced table (schema.name) and columns. */
  references?: { table: string; columns: string[] };
}
export interface Index {
  name: string;
  definition: string;
  /** Created by a constraint (managed with it). */
  constraint: boolean;
  unique: boolean;
  columns: string[];
}
export interface Policy {
  name: string;
  cmd: string;
  permissive: boolean;
  roles: string[];
  using: string | null;
  check: string | null;
}
export interface Trigger {
  name: string;
  definition: string;
  enabled: boolean;
}
export interface Table {
  schema: string;
  name: string;
  kind: 'table' | 'partitioned';
  rls: boolean;
  rls_forced: boolean;
  comment: string | null;
  columns: Column[];
  constraints: Constraint[];
  indexes: Index[];
  policies: Policy[];
  triggers: Trigger[];
  rows: number;
}
export interface View {
  schema: string;
  name: string;
  materialized: boolean;
  definition: string;
  comment: string | null;
  columns: string[];
}
export interface Func {
  schema: string;
  name: string;
  args: string;
  kind: 'function' | 'procedure' | 'aggregate' | 'window';
  returns: string | null;
  language: string;
  security_definer: boolean;
  config: string[] | null;
  definition: string;
  comment: string | null;
}
export interface EnumType {
  schema: string;
  name: string;
  values: string[];
  comment: string | null;
}
export interface Sequence {
  schema: string;
  name: string;
  owned_by: string | null;
}
export interface Snapshot {
  version: 1;
  server_version: number;
  schemas: { name: string; comment: string | null }[];
  extensions: { name: string; version: string; schema: string }[];
  enums: EnumType[];
  sequences: Sequence[];
  tables: Table[];
  views: View[];
  functions: Func[];
}

const SYS = PLATFORM_SCHEMAS.map((s) => `'${s}'`).join(', ');

/** Objects that belong to an extension are not part of the user's schema. */
const NOT_EXT = (cls: string, oid: string) =>
  `NOT EXISTS (SELECT 1 FROM pg_depend d WHERE d.classid = '${cls}'::regclass AND d.objid = ${oid} AND d.deptype = 'e')`;

export const SNAPSHOT_SQL = `
WITH s AS (
  SELECT oid, nspname FROM pg_namespace WHERE nspname NOT IN (${SYS}) AND nspname NOT LIKE 'pg\\_%'
    AND ${NOT_EXT('pg_namespace', 'pg_namespace.oid')}
),
t AS (
  SELECT c.oid, s.nspname, c.relname, c.relkind, c.relrowsecurity, c.relforcerowsecurity, c.reltuples
    FROM pg_class c JOIN s ON s.oid = c.relnamespace
   WHERE c.relkind IN ('r', 'p') AND NOT c.relispartition AND ${NOT_EXT('pg_class', 'c.oid')}
)
SELECT jsonb_build_object(
  'version', 1,
  'server_version', current_setting('server_version_num')::int,
  'schemas', coalesce((SELECT jsonb_agg(jsonb_build_object('name', nspname, 'comment', obj_description(oid, 'pg_namespace')) ORDER BY nspname) FROM s), '[]'),
  'extensions', coalesce((SELECT jsonb_agg(jsonb_build_object('name', e.extname, 'version', e.extversion, 'schema', n.nspname) ORDER BY e.extname)
                            FROM pg_extension e JOIN pg_namespace n ON n.oid = e.extnamespace
                           WHERE e.extname <> 'plpgsql' AND n.nspname NOT IN (${SYS})), '[]'),
  'enums', coalesce((SELECT jsonb_agg(x ORDER BY x->>'schema', x->>'name') FROM (
      SELECT jsonb_build_object('schema', s.nspname, 'name', ty.typname, 'comment', obj_description(ty.oid, 'pg_type'),
               'values', (SELECT jsonb_agg(e.enumlabel ORDER BY e.enumsortorder) FROM pg_enum e WHERE e.enumtypid = ty.oid)) AS x
        FROM pg_type ty JOIN s ON s.oid = ty.typnamespace WHERE ty.typtype = 'e' AND ${NOT_EXT('pg_type', 'ty.oid')}) e), '[]'),
  'sequences', coalesce((SELECT jsonb_agg(jsonb_build_object('schema', s.nspname, 'name', c.relname,
                 'owned_by', (SELECT format('%I.%I.%I', sn.nspname, tc.relname, a.attname) FROM pg_depend d
                                JOIN pg_class tc ON tc.oid = d.refobjid JOIN pg_namespace sn ON sn.oid = tc.relnamespace
                                JOIN pg_attribute a ON a.attrelid = d.refobjid AND a.attnum = d.refobjsubid
                               WHERE d.objid = c.oid AND d.classid = 'pg_class'::regclass AND d.deptype IN ('a', 'i') LIMIT 1))
               ORDER BY s.nspname, c.relname)
                FROM pg_class c JOIN s ON s.oid = c.relnamespace WHERE c.relkind = 'S' AND ${NOT_EXT('pg_class', 'c.oid')}), '[]'),
  'tables', coalesce((SELECT jsonb_agg(jsonb_build_object(
      'schema', t.nspname, 'name', t.relname, 'kind', CASE WHEN t.relkind = 'p' THEN 'partitioned' ELSE 'table' END,
      'rls', t.relrowsecurity, 'rls_forced', t.relforcerowsecurity, 'comment', obj_description(t.oid, 'pg_class'),
      'rows', greatest(t.reltuples, 0)::bigint,
      'columns', coalesce((SELECT jsonb_agg(jsonb_build_object(
          'name', a.attname, 'type', format_type(a.atttypid, a.atttypmod), 'nullable', NOT a.attnotnull,
          'default', CASE WHEN a.attgenerated = '' THEN pg_get_expr(d.adbin, d.adrelid) END,
          'identity', nullif(a.attidentity, ''),
          'generated', CASE WHEN a.attgenerated <> '' THEN pg_get_expr(d.adbin, d.adrelid) END,
          'comment', col_description(t.oid, a.attnum)) ORDER BY a.attnum)
        FROM pg_attribute a LEFT JOIN pg_attrdef d ON d.adrelid = a.attrelid AND d.adnum = a.attnum
       WHERE a.attrelid = t.oid AND a.attnum > 0 AND NOT a.attisdropped), '[]'),
      'constraints', coalesce((SELECT jsonb_agg(jsonb_build_object(
          'name', con.conname, 'type', con.contype, 'definition', pg_get_constraintdef(con.oid),
          'columns', (SELECT coalesce(jsonb_agg(a.attname ORDER BY k.n), '[]') FROM unnest(con.conkey) WITH ORDINALITY k(attnum, n)
                        JOIN pg_attribute a ON a.attrelid = con.conrelid AND a.attnum = k.attnum),
          'references', CASE WHEN con.contype = 'f' THEN jsonb_build_object(
              'table', (SELECT format('%s.%s', rn.nspname, rc.relname) FROM pg_class rc JOIN pg_namespace rn ON rn.oid = rc.relnamespace WHERE rc.oid = con.confrelid),
              'columns', (SELECT coalesce(jsonb_agg(a.attname ORDER BY k.n), '[]') FROM unnest(con.confkey) WITH ORDINALITY k(attnum, n)
                            JOIN pg_attribute a ON a.attrelid = con.confrelid AND a.attnum = k.attnum)) END)
          ORDER BY con.contype, con.conname)
        FROM pg_constraint con WHERE con.conrelid = t.oid AND con.contype IN ('p', 'u', 'f', 'c', 'x')), '[]'),
      'indexes', coalesce((SELECT jsonb_agg(jsonb_build_object(
          'name', ic.relname, 'definition', pg_get_indexdef(i.indexrelid), 'unique', i.indisunique,
          'constraint', EXISTS (SELECT 1 FROM pg_constraint con WHERE con.conindid = i.indexrelid AND con.conrelid = t.oid),
          'columns', (SELECT coalesce(jsonb_agg(coalesce(a.attname, '(expression)') ORDER BY k.n), '[]')
                        FROM unnest(i.indkey::int2[]) WITH ORDINALITY k(attnum, n)
                        LEFT JOIN pg_attribute a ON a.attrelid = i.indrelid AND a.attnum = k.attnum))
          ORDER BY ic.relname)
        FROM pg_index i JOIN pg_class ic ON ic.oid = i.indexrelid WHERE i.indrelid = t.oid), '[]'),
      'policies', coalesce((SELECT jsonb_agg(jsonb_build_object(
          'name', p.polname, 'cmd', CASE p.polcmd WHEN 'r' THEN 'SELECT' WHEN 'a' THEN 'INSERT' WHEN 'w' THEN 'UPDATE' WHEN 'd' THEN 'DELETE' ELSE 'ALL' END,
          'permissive', p.polpermissive,
          'roles', CASE WHEN p.polroles = '{0}' THEN '["public"]'::jsonb ELSE (SELECT jsonb_agg(r.rolname ORDER BY r.rolname) FROM pg_roles r WHERE r.oid = ANY (p.polroles)) END,
          'using', pg_get_expr(p.polqual, p.polrelid), 'check', pg_get_expr(p.polwithcheck, p.polrelid)) ORDER BY p.polname)
        FROM pg_policy p WHERE p.polrelid = t.oid), '[]'),
      'triggers', coalesce((SELECT jsonb_agg(jsonb_build_object('name', tg.tgname, 'definition', pg_get_triggerdef(tg.oid), 'enabled', tg.tgenabled <> 'D') ORDER BY tg.tgname)
        FROM pg_trigger tg WHERE tg.tgrelid = t.oid AND NOT tg.tgisinternal), '[]')
    ) ORDER BY t.nspname, t.relname) FROM t), '[]'),
  'views', coalesce((SELECT jsonb_agg(jsonb_build_object(
      'schema', s.nspname, 'name', c.relname, 'materialized', c.relkind = 'm', 'definition', pg_get_viewdef(c.oid, true),
      'comment', obj_description(c.oid, 'pg_class'),
      'columns', (SELECT coalesce(jsonb_agg(a.attname ORDER BY a.attnum), '[]') FROM pg_attribute a WHERE a.attrelid = c.oid AND a.attnum > 0 AND NOT a.attisdropped))
      ORDER BY s.nspname, c.relname)
    FROM pg_class c JOIN s ON s.oid = c.relnamespace WHERE c.relkind IN ('v', 'm') AND ${NOT_EXT('pg_class', 'c.oid')}), '[]'),
  'functions', coalesce((SELECT jsonb_agg(jsonb_build_object(
      'schema', s.nspname, 'name', p.proname, 'args', pg_get_function_identity_arguments(p.oid),
      'kind', CASE p.prokind WHEN 'p' THEN 'procedure' WHEN 'a' THEN 'aggregate' WHEN 'w' THEN 'window' ELSE 'function' END,
      'returns', CASE WHEN p.prokind <> 'p' THEN pg_get_function_result(p.oid) END,
      'language', l.lanname, 'security_definer', p.prosecdef, 'config', p.proconfig,
      'definition', CASE WHEN p.prokind IN ('f', 'p', 'w') THEN pg_get_functiondef(p.oid) ELSE '' END,
      'comment', obj_description(p.oid, 'pg_proc'))
      ORDER BY s.nspname, p.proname, pg_get_function_identity_arguments(p.oid))
    FROM pg_proc p JOIN s ON s.oid = p.pronamespace JOIN pg_language l ON l.oid = p.prolang
   WHERE ${NOT_EXT('pg_proc', 'p.oid')}), '[]')
) AS snapshot`;

/**
 * Take a snapshot. The search path is emptied for the duration, so every name in definitions
 * (constraints, indexes, views, functions) is schema-qualified and can be replayed anywhere.
 */
export async function snapshot(pool: pg.Pool | pg.Client): Promise<Snapshot> {
  const isPool = 'totalCount' in pool;
  const c: pg.ClientBase = isPool ? await (pool as pg.Pool).connect() : (pool as pg.Client);
  try {
    await c.query('BEGIN READ ONLY');
    await c.query(`SET LOCAL search_path TO ''`);
    const r = (await c.query(SNAPSHOT_SQL)).rows[0].snapshot as Snapshot;
    await c.query('COMMIT');
    return r;
  } catch (e) {
    await c.query('ROLLBACK').catch(() => {});
    throw e;
  } finally {
    if (isPool) (c as pg.PoolClient).release();
  }
}

export const qi = (s: string) => `"${s.replace(/"/g, '""')}"`;
export const qname = (schema: string, name: string) => `${qi(schema)}.${qi(name)}`;
export const ql = (s: string) => `'${s.replace(/'/g, "''")}'`;
