import type { FastifyInstance } from 'fastify';
import type pg from 'pg';
import { audit, requireService, type Ctx } from '../context.js';
import { ApiError } from '../rest/query.js';
import { qi, ql } from './catalog.js';
import { HOSTED_WRAPPERS, versionAtLeast, wasmOptions, type HostedWrapper } from './wrapper-catalog.js';

/**
 * Foreign data wrappers: query tables that live elsewhere (another Postgres, MySQL, SQL Server,
 * Oracle, SQLite, CSV files) as if they were local. Built on PostgreSQL's own FDW machinery:
 * a wrapper kind is an extension, a connection is a foreign server with a user mapping, and the
 * remote tables are foreign tables in a schema of your choice (not exposed through the API
 * unless you add the schema and grant access).
 */

export interface Field {
  name: string;
  label: string;
  required?: boolean;
  secret?: boolean;
  default?: string;
  hint?: string;
}

export interface WrapperKind {
  id: string;
  label: string;
  extension: string;
  /** The FOREIGN DATA WRAPPER the extension creates. */
  fdw: string;
  description: string;
  server: Field[];
  user: Field[];
  /** Options for each foreign table, when its tables are created one by one. */
  table: Field[];
  /** Supports IMPORT FOREIGN SCHEMA. */
  canImport: boolean;
  /** Can list the remote side's schemas and tables. */
  canBrowse: boolean;
  /** One of Supabase Wrappers' (wrapper-catalog.ts). */
  hosted?: HostedWrapper;
}

/** Supabase Wrappers as wrapper kinds: credentials are server options, secrets go in the vault. */
const HOSTED_KINDS: WrapperKind[] = HOSTED_WRAPPERS.map((w) => ({
  id: w.id,
  label: w.label,
  extension: 'wrappers',
  fdw: w.fdw,
  description: w.description,
  server: w.server.map((f) => ({
    name: f.name,
    label: f.label,
    required: f.required,
    secret: f.vault,
    default: f.default,
    hint: f.vault ? (f.hint ? `${f.hint}. Stored in the vault` : 'Stored in the vault') : f.hint,
  })),
  user: [],
  table: [],
  canImport: !!w.import,
  canBrowse: false,
  hosted: w,
}));
/** The kind of an installed wrapper: our own list first, then Supabase Wrappers'. */
const ALL_KINDS = () => [...WRAPPER_KINDS, ...HOSTED_KINDS];
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const USER_PASSWORD: Field[] = [
  { name: 'user', label: 'User', required: true },
  { name: 'password', label: 'Password', secret: true },
];

export const WRAPPER_KINDS: WrapperKind[] = [
  {
    id: 'postgres',
    label: 'PostgreSQL',
    extension: 'postgres_fdw',
    fdw: 'postgres_fdw',
    description: 'Tables in another PostgreSQL database: Supabase, Neon, RDS, Cloud SQL or your own',
    server: [
      { name: 'host', label: 'Host', required: true },
      { name: 'port', label: 'Port', default: '5432' },
      { name: 'dbname', label: 'Database', required: true, default: 'postgres' },
      { name: 'sslmode', label: 'SSL mode', default: 'prefer', hint: 'disable, prefer, require, verify-full' },
      { name: 'fetch_size', label: 'Rows per fetch', default: '100' },
    ],
    user: USER_PASSWORD,
    table: [
      { name: 'schema_name', label: 'Remote schema', default: 'public' },
      { name: 'table_name', label: 'Remote table', required: true },
    ],
    canImport: true,
    canBrowse: true,
  },
  {
    id: 'mysql',
    label: 'MySQL and MariaDB',
    extension: 'mysql_fdw',
    fdw: 'mysql_fdw',
    description: 'Tables in a MySQL or MariaDB database',
    server: [
      { name: 'host', label: 'Host', required: true },
      { name: 'port', label: 'Port', default: '3306' },
    ],
    user: [
      { name: 'username', label: 'User', required: true },
      { name: 'password', label: 'Password', secret: true },
    ],
    table: [
      { name: 'dbname', label: 'Remote database', required: true },
      { name: 'table_name', label: 'Remote table', required: true },
    ],
    canImport: true,
    canBrowse: false,
  },
  {
    id: 'sqlserver',
    label: 'Microsoft SQL Server',
    extension: 'tds_fdw',
    fdw: 'tds_fdw',
    description: 'Tables in Microsoft SQL Server or Azure SQL',
    server: [
      { name: 'servername', label: 'Host', required: true },
      { name: 'port', label: 'Port', default: '1433' },
      { name: 'database', label: 'Database', required: true },
    ],
    user: [
      { name: 'username', label: 'User', required: true },
      { name: 'password', label: 'Password', secret: true },
    ],
    table: [
      { name: 'schema_name', label: 'Remote schema', default: 'dbo' },
      { name: 'table_name', label: 'Remote table', required: true },
    ],
    canImport: true,
    canBrowse: false,
  },
  {
    id: 'oracle',
    label: 'Oracle',
    extension: 'oracle_fdw',
    fdw: 'oracle_fdw',
    description: 'Tables in an Oracle database',
    server: [{ name: 'dbserver', label: 'Connect string', required: true, hint: '//host:1521/service' }],
    user: USER_PASSWORD,
    table: [
      { name: 'schema', label: 'Remote schema', required: true },
      { name: 'table', label: 'Remote table', required: true },
    ],
    canImport: true,
    canBrowse: false,
  },
  {
    id: 'sqlite',
    label: 'SQLite',
    extension: 'sqlite_fdw',
    fdw: 'sqlite_fdw',
    description: 'Tables in an SQLite file on the database server',
    server: [{ name: 'database', label: 'File path on the database server', required: true }],
    user: [],
    table: [{ name: 'table', label: 'Remote table', required: true }],
    canImport: true,
    canBrowse: false,
  },
  {
    id: 'files',
    label: 'CSV and text files',
    extension: 'file_fdw',
    fdw: 'file_fdw',
    description: 'A CSV or text file on the database server, read as a table',
    server: [],
    user: [],
    table: [
      { name: 'filename', label: 'File path on the database server', required: true },
      { name: 'format', label: 'Format', default: 'csv', hint: 'csv or text' },
      { name: 'header', label: 'First line is a header', default: 'true' },
      { name: 'delimiter', label: 'Delimiter', default: ',' },
    ],
    canImport: false,
    canBrowse: false,
  },
];

const NAME = /^[a-z_][a-z0-9_]{0,62}$/;
/** Option names; Iceberg's take a dot (s3.endpoint). */
const OPTION = /^[a-z_][a-z0-9_]{0,62}(\.[a-z_][a-z0-9_]{0,30})?$/;
/** A column type: a name, optional modifiers and array brackets; nothing that could end the statement. */
const TYPE = /^[a-z][a-z0-9_ ]{0,60}(\(\s*\d+\s*(,\s*\d+\s*)?\))?(\[\])?$/i;
const SECRET_OPTIONS = new Set(['password', 'passfile', 'sslpassword', 'api_key', 'secret', 'token']);
const PROTECTED_SCHEMAS = new Set([
  'pg_catalog',
  'information_schema',
  'auth',
  'storage',
  'bauta',
  'realtime',
  'vault',
]);

const checkName = (what: string, v: unknown): string => {
  const s = String(v ?? '');
  if (!NAME.test(s)) throw new ApiError(400, `${what} must be lowercase letters, digits and underscores`);
  return s;
};
const checkSchema = (v: unknown): string => {
  const s = checkName('schema', v);
  if (PROTECTED_SCHEMAS.has(s) || s.startsWith('pg_')) throw new ApiError(400, `Foreign tables can't go in ${s}`);
  return s;
};

/** `OPTIONS (key 'value', ...)`, or nothing. Empty values are left out. */
function options(map: Record<string, unknown> | undefined): string {
  const parts: string[] = [];
  for (const [k, v] of Object.entries(map ?? {})) {
    if (v === undefined || v === null || v === '') continue;
    if (!OPTION.test(k)) throw new ApiError(400, `Invalid option name ${k}`);
    if (typeof v === 'object') throw new ApiError(400, `Option ${k} must be text`);
    parts.push(`${k} ${ql(String(v))}`);
  }
  return parts.length ? ` OPTIONS (${parts.join(', ')})` : '';
}

/** `ALTER ... OPTIONS (SET a 'x', ADD b 'y', DROP c)` for changed values. */
function alterOptions(current: Record<string, string>, next: Record<string, unknown>): string {
  const parts: string[] = [];
  for (const [k, v] of Object.entries(next)) {
    if (!OPTION.test(k)) throw new ApiError(400, `Invalid option name ${k}`);
    if (v === undefined) continue;
    if (v === null || v === '') {
      if (k in current) parts.push(`DROP ${k}`);
    } else parts.push(`${k in current ? 'SET' : 'ADD'} ${k} ${ql(String(v))}`);
  }
  return parts.length ? ` OPTIONS (${parts.join(', ')})` : '';
}

/** `key=value` option arrays from the catalog, as an object. */
const optionMap = (arr: string[] | null): Record<string, string> =>
  Object.fromEntries(
    (arr ?? []).map((o) => {
      const i = o.indexOf('=');
      return [o.slice(0, i), o.slice(i + 1)];
    }),
  );
const mask = (m: Record<string, string>) =>
  Object.fromEntries(Object.entries(m).map(([k, v]) => [k, SECRET_OPTIONS.has(k) ? '••••••' : v]));

export function wrapperRoutes(app: FastifyInstance, ctx: Ctx) {
  const { db } = ctx;
  const q = async (text: string, values: unknown[] = []) => (await db.query(text, values)).rows;
  const kindOf = (fdw: string) => ALL_KINDS().find((k) => k.fdw === fdw);

  /** The `wrappers` extension: whether it can be installed, and which version is. */
  async function wrappersExtension(c?: pg.PoolClient) {
    const run = (t: string) => (c ? c.query(t) : db.query(t));
    const r = (
      await run(`SELECT default_version, installed_version FROM pg_available_extensions WHERE name = 'wrappers'`)
    ).rows[0] as { default_version: string; installed_version: string | null } | undefined;
    return { available: !!r, version: r?.installed_version ?? null, default_version: r?.default_version ?? null };
  }

  /** A function that already exists (the extension made it), by name, as a qualified call target. */
  async function findFunction(c: pg.PoolClient, name: string, returns?: string) {
    const r = await c.query(
      `SELECT p.oid::regproc::text AS fn FROM pg_proc p
        WHERE p.proname = $1 AND ($2::text IS NULL OR p.prorettype = $2::regtype) ORDER BY p.oid LIMIT 1`,
      [name, returns ?? null],
    );
    return (r.rows[0]?.fn as string | undefined) ?? null;
  }

  /**
   * Make the FOREIGN DATA WRAPPER for one of Supabase Wrappers: install the extension when it is
   * there but not yet created, then point a wrapper at its handler and validator.
   */
  async function ensureHosted(c: pg.PoolClient, w: HostedWrapper) {
    if ((await c.query(`SELECT 1 FROM pg_foreign_data_wrapper WHERE fdwname = $1`, [w.fdw])).rowCount) return;
    let handler = await findFunction(c, w.handler, 'fdw_handler');
    if (!handler) {
      const ext = await wrappersExtension(c);
      if (!ext.available)
        throw new ApiError(
          400,
          `${w.label} needs the Supabase Wrappers extension (wrappers ${w.minVersion} or later) on the database server. Install its package for your PostgreSQL version, then try again.`,
          'extension_unavailable',
        );
      if (!ext.version) {
        await c.query(`CREATE SCHEMA IF NOT EXISTS extensions`);
        await c.query(`CREATE EXTENSION IF NOT EXISTS wrappers WITH SCHEMA extensions`);
      }
      const v = ext.version ?? ext.default_version ?? '0';
      if (!versionAtLeast(v, w.minVersion))
        throw new ApiError(
          400,
          `${w.label} needs wrappers ${w.minVersion} or later; the database has ${v}. Update the extension (ALTER EXTENSION wrappers UPDATE) first.`,
          'extension_too_old',
        );
      handler = await findFunction(c, w.handler, 'fdw_handler');
      if (!handler)
        throw new ApiError(400, `The wrappers extension has no ${w.handler}: update it`, 'extension_too_old');
    }
    const validator = await findFunction(c, w.validator);
    await c.query(
      `CREATE FOREIGN DATA WRAPPER ${qi(w.fdw)} HANDLER ${handler}${validator ? ` VALIDATOR ${validator}` : ''}`,
    );
  }

  /** Keep a secret in the vault, for a wrapper option that holds its id. */
  async function vaultSecret(c: pg.PoolClient, server: string, field: string, value: string, current?: string) {
    if (!(await c.query(`SELECT to_regclass('vault.secrets') IS NOT NULL AS ok`)).rows[0].ok)
      throw new ApiError(400, 'The vault is not set up (it needs the pgcrypto extension)', 'vault_unavailable');
    if (current && UUID.test(current)) {
      const r = await c.query(`SELECT 1 FROM vault.secrets WHERE id = $1`, [current]);
      if (r.rowCount) {
        await c.query(`SELECT vault.update_secret($1, $2)`, [current, value]);
        return current;
      }
    }
    const name = `wrapper:${server}:${field}`;
    await c.query(`DELETE FROM vault.secrets WHERE name = $1`, [name]);
    const r = await c.query(`SELECT vault.create_secret($1, $2, $3) AS id`, [
      value,
      name,
      `Used by the ${server} wrapper (${field})`,
    ]);
    return r.rows[0].id as string;
  }

  /** Run statements in one transaction; Postgres errors become 400s with their message. */
  async function tx<T>(fn: (c: pg.PoolClient) => Promise<T>): Promise<T> {
    const c = await db.pool.connect();
    try {
      await c.query('BEGIN');
      const r = await fn(c);
      await c.query('COMMIT');
      return r;
    } catch (e) {
      await c.query('ROLLBACK').catch(() => {});
      throw pgError(e);
    } finally {
      c.release();
    }
  }

  async function server(name: string) {
    const rows = await q(
      `SELECT s.srvname AS name, w.fdwname AS wrapper, s.srvoptions AS options, pg_get_userbyid(s.srvowner) AS owner,
              obj_description(s.oid, 'pg_foreign_server') AS comment
         FROM pg_foreign_server s JOIN pg_foreign_data_wrapper w ON w.oid = s.srvfdw WHERE s.srvname = $1`,
      [name],
    );
    if (!rows[0]) throw new ApiError(404, 'No such wrapper connection', 'wrapper_not_found');
    return rows[0] as {
      name: string;
      wrapper: string;
      options: string[] | null;
      owner: string;
      comment: string | null;
    };
  }

  async function mappings(name: string) {
    return (
      await q(`SELECT usename AS role, umoptions AS options FROM pg_user_mappings WHERE srvname = $1 ORDER BY 1`, [
        name,
      ])
    ).map((m) => ({ role: m.role, options: mask(optionMap(m.options)) }));
  }

  async function foreignTables(name?: string) {
    return q(
      `SELECT n.nspname AS schema, c.relname AS name, s.srvname AS server, ft.ftoptions AS options,
              (SELECT json_agg(json_build_object('name', a.attname, 'type', format_type(a.atttypid, a.atttypmod)) ORDER BY a.attnum)
                 FROM pg_attribute a WHERE a.attrelid = c.oid AND a.attnum > 0 AND NOT a.attisdropped) AS columns,
              coalesce((SELECT array_agg(DISTINCT g.grantee::text) FROM information_schema.role_table_grants g
                         WHERE g.table_schema = n.nspname AND g.table_name = c.relname
                           AND g.grantee IN ('anon', 'authenticated', 'service_role')), '{}'::text[]) AS api_roles
         FROM pg_foreign_table ft JOIN pg_class c ON c.oid = ft.ftrelid JOIN pg_namespace n ON n.oid = c.relnamespace
         JOIN pg_foreign_server s ON s.oid = ft.ftserver
        WHERE ($1::text IS NULL OR s.srvname = $1) ORDER BY 1, 2`,
      [name ?? null],
    ).then((rows) => rows.map((r) => ({ ...r, options: optionMap(r.options) })));
  }

  app.get('/admin/v1/wrappers', async (req) => {
    await requireService(ctx, req);
    const [ext, fdws, servers, tables, su] = await Promise.all([
      q(`SELECT name, installed_version IS NOT NULL AS installed FROM pg_available_extensions`),
      q(`SELECT fdwname FROM pg_foreign_data_wrapper`),
      q(
        `SELECT s.srvname AS name, w.fdwname AS wrapper, s.srvoptions AS options,
                obj_description(s.oid, 'pg_foreign_server') AS comment
           FROM pg_foreign_server s JOIN pg_foreign_data_wrapper w ON w.oid = s.srvfdw
          WHERE s.srvname NOT LIKE 'bauta\\_%' ORDER BY 1`,
      ),
      foreignTables(),
      q(`SELECT rolsuper FROM pg_roles WHERE rolname = current_user`),
    ]);
    const available = new Map(ext.map((e) => [e.name as string, e.installed as boolean]));
    const fdwNames = new Set(fdws.map((f) => f.fdwname as string));
    const known = new Set(ALL_KINDS().map((k) => k.fdw));
    const wext = await wrappersExtension();
    // The handlers exist when the extension was created in some other way (or by hand).
    const handlers = new Set(
      (
        await q(`SELECT proname FROM pg_proc WHERE proname = ANY($1) AND prorettype = 'fdw_handler'::regtype`, [
          [...new Set(HOSTED_WRAPPERS.map((w) => w.handler))],
        ])
      ).map((r) => r.proname as string),
    );
    return {
      superuser: su[0]?.rolsuper === true,
      supabase_wrappers: { ...wext, docs: 'https://github.com/supabase/wrappers' },
      kinds: [
        ...WRAPPER_KINDS.map((k) => ({
          ...k,
          available: available.has(k.extension),
          installed: fdwNames.has(k.fdw),
        })),
        ...HOSTED_KINDS.map(({ hosted: w, ...k }) => ({
          ...k,
          group: 'Supabase Wrappers',
          available: wext.available || handlers.has(w!.handler),
          installed: fdwNames.has(k.fdw),
          min_version: w!.minVersion,
          docs: w!.docs,
          objects: w!.objects.length,
        })),
        // Any other wrapper installed in the database (for example one of Supabase Wrappers'),
        // configured with free-form options.
        ...[...fdwNames]
          .filter((f) => !known.has(f))
          .sort()
          .map((f) => ({
            id: `other:${f}`,
            label: f,
            extension: null,
            fdw: f,
            description: 'An installed foreign data wrapper; set its options as its documentation describes',
            server: [],
            user: [],
            table: [],
            canImport: true,
            canBrowse: false,
            available: true,
            installed: true,
          })),
      ],
      servers: servers.map((s) => ({
        name: s.name,
        wrapper: s.wrapper,
        kind: kindOf(s.wrapper)?.id ?? `other:${s.wrapper}`,
        options: mask(optionMap(s.options)),
        comment: s.comment,
        tables: tables.filter((t) => t.server === s.name).length,
      })),
    };
  });

  app.post('/admin/v1/wrappers', async (req, reply) => {
    const c = await requireService(ctx, req);
    const b = (req.body ?? {}) as {
      kind?: string;
      name?: string;
      server_options?: Record<string, unknown>;
      user_options?: Record<string, unknown>;
      comment?: string;
    };
    const name = checkName('name', b.name);
    const kindId = String(b.kind ?? '');
    const kind = ALL_KINDS().find((k) => k.id === kindId);
    const fdw = kind?.fdw ?? (kindId.startsWith('other:') ? kindId.slice(6) : '');
    if (!fdw) throw new ApiError(400, `kind must be one of ${WRAPPER_KINDS.map((k) => k.id).join(', ')}`);
    if (!NAME.test(fdw)) throw new ApiError(400, 'Invalid wrapper');
    const so = { ...b.server_options };
    const uo = { ...b.user_options };
    for (const f of kind?.server ?? []) {
      if (so[f.name] === undefined && f.default) so[f.name] = f.default;
      if (f.required && !so[f.name]) throw new ApiError(400, `${f.label} is required`);
    }
    for (const f of kind?.user ?? []) if (f.required && !uo[f.name]) throw new ApiError(400, `${f.label} is required`);
    const hosted = kind?.hosted;
    if (hosted) Object.assign(so, wasmOptions(hosted));
    if (kind) {
      const allowed = new Set([
        ...kind.server.map((f) => f.name),
        ...Object.keys(wasmOptions(hosted ?? HOSTED_WRAPPERS[0])),
      ]);
      for (const k of Object.keys(so))
        if (!allowed.has(k) && !['updatable', 'use_remote_estimate', 'extensions', 'keep_connections'].includes(k))
          throw new ApiError(400, `Unknown option ${k} for ${kind.label}`);
    }
    await tx(async (cl) => {
      if (hosted) {
        await ensureHosted(cl, hosted);
        for (const f of hosted.server)
          if (f.vault && so[f.name]) so[f.name] = await vaultSecret(cl, name, f.name, String(so[f.name]));
      } else if (kind) {
        const has = (await cl.query(`SELECT 1 FROM pg_foreign_data_wrapper WHERE fdwname = $1`, [fdw])).rowCount;
        if (!has) {
          const avail = (await cl.query(`SELECT 1 FROM pg_available_extensions WHERE name = $1`, [kind.extension]))
            .rowCount;
          if (!avail)
            throw new ApiError(
              400,
              `The ${kind.extension} extension isn't installed on the database server; install its package first`,
              'extension_unavailable',
            );
          await cl.query(`CREATE EXTENSION IF NOT EXISTS ${qi(kind.extension)}`);
        }
      }
      await cl.query(`CREATE SERVER ${qi(name)} FOREIGN DATA WRAPPER ${qi(fdw)}${options(so)}`);
      if (b.comment) await cl.query(`COMMENT ON SERVER ${qi(name)} IS ${ql(String(b.comment).slice(0, 500))}`);
      // One mapping for every role: who may read the remote tables is then decided by ordinary
      // grants on the foreign tables (none for the API roles until you add them).
      if ((kind?.user.length ?? 1) > 0 || Object.keys(uo).length)
        await cl.query(`CREATE USER MAPPING FOR PUBLIC SERVER ${qi(name)}${options(uo)}`);
    });
    await audit(ctx, req, c, 'wrapper.create', name, { wrapper: fdw, options: mask(so as Record<string, string>) });
    return reply.code(201).send({ name, wrapper: fdw });
  });

  app.get('/admin/v1/wrappers/:server', async (req) => {
    await requireService(ctx, req);
    const s = await server((req.params as { server: string }).server);
    const kind = kindOf(s.wrapper);
    return {
      name: s.name,
      wrapper: s.wrapper,
      kind: kind?.id ?? `other:${s.wrapper}`,
      label: kind?.label ?? s.wrapper,
      owner: s.owner,
      comment: s.comment,
      options: mask(optionMap(s.options)),
      user_mappings: await mappings(s.name),
      tables: await foreignTables(s.name),
      can_import: kind?.canImport ?? true,
      can_browse: kind?.canBrowse ?? false,
      table_fields: kind?.table ?? [],
      // Supabase Wrappers: the service's tables to choose from, what to import, its docs.
      objects: kind?.hosted?.objects ?? [],
      import: kind?.hosted?.import ?? null,
      server_fields: kind?.hosted ? kind.server : [],
      docs: kind?.hosted?.docs ?? null,
    };
  });

  app.patch('/admin/v1/wrappers/:server', async (req) => {
    const c = await requireService(ctx, req);
    const s = await server((req.params as { server: string }).server);
    const b = (req.body ?? {}) as { server_options?: Record<string, unknown>; user_options?: Record<string, unknown> };
    const hosted = kindOf(s.wrapper)?.hosted;
    await tx(async (cl) => {
      const next = { ...b.server_options };
      const cur = optionMap(s.options);
      for (const f of hosted?.server ?? [])
        if (f.vault && typeof next[f.name] === 'string' && next[f.name])
          next[f.name] = await vaultSecret(cl, s.name, f.name, String(next[f.name]), cur[f.name]);
      const so = alterOptions(cur, next);
      if (so) await cl.query(`ALTER SERVER ${qi(s.name)}${so}`);
      if (b.user_options) {
        const cur = (
          await cl.query(`SELECT umoptions FROM pg_user_mappings WHERE srvname = $1 AND usename = 'public'`, [s.name])
        ).rows[0];
        if (!cur) await cl.query(`CREATE USER MAPPING FOR PUBLIC SERVER ${qi(s.name)}${options(b.user_options)}`);
        else {
          const uo = alterOptions(optionMap(cur.umoptions), b.user_options);
          if (uo) await cl.query(`ALTER USER MAPPING FOR PUBLIC SERVER ${qi(s.name)}${uo}`);
        }
      }
    });
    await audit(ctx, req, c, 'wrapper.update', s.name, {
      server_options: Object.keys(b.server_options ?? {}),
      user_options: Object.keys(b.user_options ?? {}),
    });
    return { ok: true };
  });

  app.delete('/admin/v1/wrappers/:server', async (req, reply) => {
    const c = await requireService(ctx, req);
    const s = await server((req.params as { server: string }).server);
    const tables = await foreignTables(s.name);
    const hosted = kindOf(s.wrapper)?.hosted;
    const ids = (hosted?.server ?? [])
      .filter((f) => f.vault)
      .map((f) => optionMap(s.options)[f.name])
      .filter((v) => v && UUID.test(v));
    await tx(async (cl) => {
      await cl.query(`DROP SERVER ${qi(s.name)} CASCADE`);
      // The secrets it kept in the vault go with it.
      if (ids.length && (await cl.query(`SELECT to_regclass('vault.secrets') IS NOT NULL AS ok`)).rows[0].ok)
        await cl.query(`DELETE FROM vault.secrets WHERE id = ANY($1::uuid[])`, [ids]);
    });
    await audit(ctx, req, c, 'wrapper.delete', s.name, {
      tables: tables.map((t) => `${t.schema}.${t.name}`),
    });
    return reply.code(204).send();
  });

  /**
   * A query that reaches the remote side, run in a transaction that is rolled back, so it leaves
   * nothing behind: postgres_fdw reads the remote catalog; other wrappers read a row of their first table.
   */
  async function probe<T>(s: { name: string; wrapper: string }, fn: (c: pg.PoolClient, t: string) => Promise<T>) {
    const c = await db.pool.connect();
    try {
      await c.query('BEGIN');
      await c.query(`SET LOCAL statement_timeout = '20s'`);
      const tmp = `bauta_probe_${Date.now().toString(36)}`;
      await c.query(`CREATE SCHEMA ${qi(tmp)}`);
      return await fn(c, tmp);
    } catch (e) {
      throw pgError(e, 502);
    } finally {
      await c.query('ROLLBACK').catch(() => {});
      c.release();
    }
  }

  app.post('/admin/v1/wrappers/:server/test', async (req) => {
    await requireService(ctx, req);
    const s = await server((req.params as { server: string }).server);
    const started = performance.now();
    if (s.wrapper === 'postgres_fdw') {
      const r = await probe(s, async (c, tmp) => {
        await c.query(
          `CREATE FOREIGN TABLE ${qi(tmp)}.s (name text, setting text) SERVER ${qi(s.name)}
             OPTIONS (schema_name 'pg_catalog', table_name 'pg_settings')`,
        );
        return (await c.query(`SELECT setting FROM ${qi(tmp)}.s WHERE name = 'server_version'`)).rows[0]?.setting;
      });
      return { ok: true, ms: Math.round(performance.now() - started), detail: `PostgreSQL ${r ?? ''}`.trim() };
    }
    const first = (await foreignTables(s.name))[0];
    if (!first) return { ok: null, detail: 'Add a table first: the connection is checked by reading from one' };
    await probe(s, (c) => c.query(`SELECT * FROM ${qi(first.schema)}.${qi(first.name)} LIMIT 1`));
    return { ok: true, ms: Math.round(performance.now() - started), detail: `Read ${first.schema}.${first.name}` };
  });

  /** The remote database's schemas and tables (postgres_fdw), to choose what to import. */
  app.get('/admin/v1/wrappers/:server/remote', async (req) => {
    await requireService(ctx, req);
    const s = await server((req.params as { server: string }).server);
    if (s.wrapper !== 'postgres_fdw') throw new ApiError(400, 'Browsing the remote side needs a PostgreSQL connection');
    const rows = await probe(s, async (c, tmp) => {
      await c.query(
        `CREATE FOREIGN TABLE ${qi(tmp)}.t (table_schema text, table_name text, table_type text) SERVER ${qi(s.name)}
           OPTIONS (schema_name 'information_schema', table_name 'tables')`,
      );
      return (
        await c.query(
          `SELECT table_schema AS schema, table_name AS name, table_type AS type FROM ${qi(tmp)}.t
            WHERE table_schema NOT IN ('pg_catalog', 'information_schema') AND table_schema NOT LIKE 'pg\\_%'
            ORDER BY 1, 2 LIMIT 2000`,
        )
      ).rows;
    });
    const local = await foreignTables(s.name);
    return rows.map((r) => ({
      ...r,
      type: r.type === 'BASE TABLE' ? 'table' : r.type === 'VIEW' ? 'view' : String(r.type).toLowerCase(),
      imported_as:
        local
          .filter(
            (t) => (t.options.schema_name ?? 'public') === r.schema && (t.options.table_name ?? t.name) === r.name,
          )
          .map((t) => `${t.schema}.${t.name}`)[0] ?? null,
    }));
  });

  app.post('/admin/v1/wrappers/:server/import', async (req) => {
    const c = await requireService(ctx, req);
    const s = await server((req.params as { server: string }).server);
    const b = (req.body ?? {}) as {
      remote_schema?: string;
      tables?: unknown;
      into_schema?: string;
      options?: Record<string, unknown>;
    };
    const remote = String(b.remote_schema ?? '');
    if (!remote || remote.length > 63 || /[\0]/.test(remote)) throw new ApiError(400, 'remote_schema is required');
    const into = checkSchema(b.into_schema);
    const tables = Array.isArray(b.tables) ? b.tables.map((t) => String(t)) : [];
    if (tables.some((t) => !t || t.length > 63)) throw new ApiError(400, 'Invalid table name');
    const before = new Set((await foreignTables(s.name)).map((t) => `${t.schema}.${t.name}`));
    await tx(async (cl) => {
      await cl.query(`CREATE SCHEMA IF NOT EXISTS ${qi(into)}`);
      await cl.query(
        `IMPORT FOREIGN SCHEMA ${qi(remote)}${tables.length ? ` LIMIT TO (${tables.map(qi).join(', ')})` : ''}
           FROM SERVER ${qi(s.name)} INTO ${qi(into)}${options(b.options)}`,
      );
    });
    const created = (await foreignTables(s.name)).filter((t) => !before.has(`${t.schema}.${t.name}`));
    await audit(ctx, req, c, 'wrapper.import', s.name, {
      remote_schema: remote,
      into_schema: into,
      tables: created.map((t) => t.name),
    });
    return { imported: created.map((t) => ({ schema: t.schema, name: t.name })) };
  });

  app.post('/admin/v1/wrappers/:server/tables', async (req, reply) => {
    const c = await requireService(ctx, req);
    const s = await server((req.params as { server: string }).server);
    const b = (req.body ?? {}) as {
      schema?: string;
      name?: string;
      columns?: { name?: string; type?: string }[];
      options?: Record<string, unknown>;
    };
    const schema = checkSchema(b.schema);
    const name = checkName('name', b.name);
    const cols = Array.isArray(b.columns) ? b.columns : [];
    if (!cols.length) throw new ApiError(400, 'Add at least one column');
    const colSql = cols.map((col) => {
      const n = checkName('column name', col.name);
      const t = String(col.type ?? '').trim();
      if (!TYPE.test(t)) throw new ApiError(400, `Invalid type for ${n}: ${t}`);
      return `${qi(n)} ${t}`;
    });
    const kind = kindOf(s.wrapper);
    const o = { ...b.options };
    for (const f of kind?.table ?? []) {
      if (o[f.name] === undefined && f.default) o[f.name] = f.default;
      if (f.required && !o[f.name]) throw new ApiError(400, `${f.label} is required`);
    }
    await tx(async (cl) => {
      await cl.query(`CREATE SCHEMA IF NOT EXISTS ${qi(schema)}`);
      await cl.query(
        `CREATE FOREIGN TABLE ${qi(schema)}.${qi(name)} (${colSql.join(', ')}) SERVER ${qi(s.name)}${options(o)}`,
      );
    });
    await audit(ctx, req, c, 'wrapper.table.create', `${schema}.${name}`, { server: s.name });
    return reply.code(201).send({ schema, name });
  });

  app.delete('/admin/v1/wrappers/:server/tables/:schema/:name', async (req, reply) => {
    const c = await requireService(ctx, req);
    const p = req.params as { server: string; schema: string; name: string };
    await server(p.server);
    const t = (await foreignTables(p.server)).find((x) => x.schema === p.schema && x.name === p.name);
    if (!t) throw new ApiError(404, 'No such foreign table');
    await tx((cl) => cl.query(`DROP FOREIGN TABLE ${qi(t.schema)}.${qi(t.name)}`));
    await audit(ctx, req, c, 'wrapper.table.delete', `${t.schema}.${t.name}`, { server: p.server });
    return reply.code(204).send();
  });

  /** The first rows of a foreign table, read through the wrapper. */
  app.get('/admin/v1/wrappers/:server/tables/:schema/:name/rows', async (req) => {
    await requireService(ctx, req);
    const p = req.params as { server: string; schema: string; name: string };
    const t = (await foreignTables(p.server)).find((x) => x.schema === p.schema && x.name === p.name);
    if (!t) throw new ApiError(404, 'No such foreign table');
    const limit = Math.min(Math.max(Number((req.query as { limit?: string }).limit) || 50, 1), 500);
    const c = await db.pool.connect();
    try {
      await c.query('BEGIN READ ONLY');
      await c.query(`SET LOCAL statement_timeout = '30s'`);
      const r = await c.query(`SELECT * FROM ${qi(t.schema)}.${qi(t.name)} LIMIT ${limit}`);
      return { columns: r.fields.map((f) => f.name), rows: r.rows };
    } catch (e) {
      throw pgError(e, 502);
    } finally {
      await c.query('ROLLBACK').catch(() => {});
      c.release();
    }
  });
}

/** A Postgres error as a 400 (or the given status) with its message, so the user sees what went wrong. */
function pgError(e: unknown, status = 400) {
  if (e instanceof ApiError) return e;
  const err = e as { message?: string; code?: string; detail?: string };
  // The remote side's own reason (wrong database, refused login) is in the detail.
  if (err.detail) err.message = `${err.message}: ${err.detail.split('\n')[0].slice(0, 300)}`;
  if (err.code === '42501')
    return new ApiError(403, `${err.message}. This needs a database superuser.`, 'insufficient_privilege');
  return new ApiError(status, err.message ?? 'Database error', err.code ? `pg_${err.code}` : undefined);
}
