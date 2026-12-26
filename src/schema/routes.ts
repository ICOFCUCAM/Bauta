import { branchSchema } from '../branches/scope.js';
import type pg from 'pg';
import type { FastifyInstance } from 'fastify';
import { audit, requireService, type Ctx } from '../context.js';
import { presentedChain, tlsStatus } from '../db/tls.js';
import { ApiError } from '../rest/query.js';
import { PLATFORM_SCHEMAS, qi, qname, ql, snapshot, type Snapshot } from './catalog.js';
import { apiImpact } from './api-impact.js';
import { ddlFor, type DdlOperation } from './ddl.js';
import { diff, overallRisk, toMigration } from './diff.js';
import { toDbml, toMarkdown, toMermaid } from './export.js';
import { checkStatements, previewLive, previewScratch, splitStatements, stripComments, toolPath } from './risk.js';

/**
 * Database tools (design 08): the schema as data (snapshot, diff, export), the change risk
 * engine (checks and previews), and what Studio's Database section shows: objects, sizes,
 * statistics, connections, query plans, comments, maintenance, and migration rollback.
 */

const SYS = PLATFORM_SCHEMAS.map((s) => `'${s}'`).join(', ');
const USER_SCHEMAS = `n.nspname NOT IN (${SYS}) AND n.nspname NOT LIKE 'pg\\_%'`;
const IDENT = /^[A-Za-z_][A-Za-z0-9_$]{0,62}$/;

const ident = (v: unknown, what: string) => {
  const s = String(v ?? '');
  if (!s || s.length > 63) throw new ApiError(400, `Invalid ${what}`);
  return s;
};

export function databaseRoutes(app: FastifyInstance, ctx: Ctx, advisor?: import('./advisor.js').Advisor) {
  const { db, cfg } = ctx;
  const q = async (sql: string, values: unknown[] = []) => (await db.query(sql, values)).rows;

  // ------------------------------------------------------------------ schema as data

  app.get('/admin/v1/database/snapshot', async (req) => {
    await requireService(ctx, req);
    return snapshot(db.pool);
  });

  app.get('/admin/v1/database/export', async (req, reply) => {
    await requireService(ctx, req);
    const format = String((req.query as { format?: string }).format ?? 'markdown');
    const s = await snapshot(db.pool);
    const send = (type: string, ext: string, body: string) =>
      reply.type(type).header('Content-Disposition', `attachment; filename="schema.${ext}"`).send(body);
    switch (format) {
      case 'mermaid':
        return send('text/plain; charset=utf-8', 'mmd', toMermaid(s));
      case 'dbml':
        return send('text/plain; charset=utf-8', 'dbml', toDbml(s));
      case 'json':
        return send('application/json', 'json', JSON.stringify(s, null, 2));
      case 'markdown':
        return send('text/markdown; charset=utf-8', 'md', toMarkdown(s));
      default:
        throw new ApiError(400, 'format must be markdown, mermaid, dbml or json');
    }
  });

  /**
   * Compare two schemas (snapshots, e.g. exported from another environment). `to` defaults to this
   * database; `from` to an empty schema. Returns the changes, their risk, and a migration (with a
   * down migration when every change can be undone).
   */
  app.post('/admin/v1/database/diff', async (req) => {
    await requireService(ctx, req);
    const b = (req.body ?? {}) as { from?: Snapshot; to?: Snapshot; title?: string };
    const valid = (s: unknown): s is Snapshot =>
      !!s && typeof s === 'object' && (s as Snapshot).version === 1 && Array.isArray((s as Snapshot).tables);
    if (b.from !== undefined && !valid(b.from)) throw new ApiError(400, 'from must be a schema snapshot (version 1)');
    if (b.to !== undefined && !valid(b.to)) throw new ApiError(400, 'to must be a schema snapshot (version 1)');
    const live = !b.from || !b.to ? await snapshot(db.pool) : undefined;
    const empty: Snapshot = {
      version: 1,
      server_version: 0,
      schemas: [],
      extensions: [],
      enums: [],
      sequences: [],
      tables: [],
      views: [],
      functions: [],
    };
    const from = b.from ?? (b.to ? live! : empty);
    const to = b.to ?? live!;
    const changes = diff(from, to);
    return {
      changes,
      risk: overallRisk(changes),
      api_impact: apiImpact(from, to, cfg.apiSchemas),
      migration: toMigration(changes, String(b.title ?? 'Schema changes').slice(0, 200)),
    };
  });

  /** Static checks of SQL (no database involved). */
  app.post('/admin/v1/database/check', async (req) => {
    await requireService(ctx, req);
    const sql = String(((req.body ?? {}) as { sql?: unknown }).sql ?? '');
    if (sql.length > 1_000_000) throw new ApiError(413, 'SQL too large');
    const statements = checkStatements(sql);
    return {
      statements,
      risk: statements.some((s) => s.risk === 'danger')
        ? 'danger'
        : statements.some((s) => s.risk === 'caution')
          ? 'caution'
          : 'safe',
    };
  });

  /**
   * Typed schema changes (M6.6): operations instead of SQL text, for the CLI, MCP clients and
   * platforms. Without apply, returns the SQL and its checks. With apply, the transactional
   * statements run in one transaction with a lock timeout, and concurrent index builds after it,
   * each on its own; the schema cache reloads.
   */
  app.post('/admin/v1/database/ddl', async (req) => {
    const admin = await requireService(ctx, req);
    const b = (req.body ?? {}) as { operations?: unknown; apply?: unknown; lock_timeout_ms?: unknown };
    if (!Array.isArray(b.operations) || !b.operations.length || b.operations.length > 100)
      throw new ApiError(400, 'operations must list 1 to 100 operations', 'invalid_ddl');
    const statements = (b.operations as DdlOperation[]).flatMap((o, i) => {
      try {
        return ddlFor(o);
      } catch (e) {
        if (e instanceof ApiError) throw new ApiError(400, `operations[${i}]: ${e.message}`, 'invalid_ddl');
        throw e;
      }
    });
    const sql = statements.map((x) => `${x.sql};`).join('\n');
    const checks = checkStatements(sql);
    const risk = checks.some((c) => c.risk === 'danger')
      ? 'danger'
      : checks.some((c) => c.risk === 'caution')
        ? 'caution'
        : 'safe';
    if (b.apply !== true) return { applied: false, sql, statements, checks, risk };
    const lockMs = b.lock_timeout_ms === undefined ? 5000 : Number(b.lock_timeout_ms);
    if (!Number.isInteger(lockMs) || lockMs < 100 || lockMs > 600_000)
      throw new ApiError(400, 'lock_timeout_ms must be 100 to 600000', 'invalid_ddl');
    await audit(ctx, req, admin, 'database.ddl', null, { sql: sql.slice(0, 4000), operations: b.operations.length });
    // In order, in segments: consecutive transactional statements share one transaction;
    // CONCURRENTLY can't run in a transaction, so each such statement runs on its own between them.
    const segments: { tx: boolean; items: typeof statements }[] = [];
    for (const x of statements) {
      const last = segments.at(-1);
      if (x.transactional && last?.tx) last.items.push(x);
      else segments.push({ tx: x.transactional, items: [x] });
    }
    let done = 0; // statements committed so far
    const fail = (e: unknown, stmt: string): never => {
      const err = e as { message: string; code?: string };
      const lock = err.code === '55P03';
      throw new ApiError(
        lock ? 409 : 400,
        `${err.message}${lock ? ` (waited ${lockMs} ms for a lock on: ${stmt.slice(0, 200)})` : ''}. ${
          done
            ? `The first ${done} of ${statements.length} statements were applied; the rest were not${
                /CONCURRENTLY/.test(stmt) && /^CREATE/.test(stmt)
                  ? ' (a failed concurrent build leaves an invalid index to drop)'
                  : ''
              }`
            : 'Nothing was changed'
        }`,
        lock ? 'lock_timeout' : 'ddl_failed',
      );
    };
    const c = await db.pool.connect();
    try {
      for (const seg of segments) {
        if (seg.tx) {
          await c.query('BEGIN');
          await c.query(`SELECT set_config('lock_timeout', $1, true)`, [`${lockMs}ms`]);
          for (const x of seg.items) {
            try {
              await c.query(x.sql);
            } catch (e) {
              await c.query('ROLLBACK').catch(() => {});
              fail(e, x.sql);
            }
          }
          await c.query('COMMIT');
        } else {
          const x = seg.items[0];
          try {
            await c.query(`SELECT set_config('lock_timeout', $1, false)`, [`${lockMs}ms`]);
            await c.query(`SET statement_timeout = 0`);
            await c.query(x.sql);
          } catch (e) {
            fail(e, x.sql);
          } finally {
            await c.query('RESET lock_timeout; RESET statement_timeout').catch(() => {});
          }
        }
        done += seg.items.length;
      }
    } finally {
      c.release();
      // Whatever was applied is visible to the API.
      if (done) await (branchSchema() ?? ctx.schema).load();
    }
    return { applied: true, sql, statements, checks, risk };
  });

  /**
   * Preview what SQL would change, without changing anything: on a scratch copy of the schema
   * (default), or on this database in a rolled-back transaction (mode: "live").
   */
  app.post('/admin/v1/database/preview', async (req) => {
    const admin = await requireService(ctx, req);
    const b = (req.body ?? {}) as {
      sql?: unknown;
      mode?: unknown;
      lock_timeout_ms?: unknown;
      statement_timeout_ms?: unknown;
    };
    const sql = String(b.sql ?? '');
    if (!sql.trim()) throw new ApiError(400, 'sql is required');
    if (sql.length > 1_000_000) throw new ApiError(413, 'SQL too large');
    const mode = b.mode === 'live' ? 'live' : 'scratch';
    await audit(ctx, req, admin, 'database.preview', null, { mode, sql: sql.slice(0, 2000) });
    if (mode === 'live')
      return previewLive(db.pool, sql, {
        lockTimeoutMs: Number(b.lock_timeout_ms) || undefined,
        statementTimeoutMs: Number(b.statement_timeout_ms) || undefined,
        apiSchemas: cfg.apiSchemas,
      });
    const bin = cfg.backups.pgBinDir;
    try {
      return await previewScratch(cfg.databaseUrl, sql, {
        pgDump: toolPath(bin, 'pg_dump'),
        psql: toolPath(bin, 'psql'),
        apiSchemas: cfg.apiSchemas,
      });
    } catch (e) {
      const msg = (e as Error).message;
      if (/permission denied to create database/i.test(msg))
        throw new ApiError(
          409,
          'Previews on a scratch copy need the CREATEDB privilege; preview live instead',
          'createdb_required',
        );
      if (/ENOENT|not found/i.test(msg))
        throw new ApiError(
          409,
          'pg_dump and psql are needed for previews on a scratch copy (PG_BIN_DIR)',
          'tools_missing',
        );
      throw e;
    }
  });

  // ------------------------------------------------------------------ objects

  /** Database connection encryption: this server's connection, the server setting, clients without TLS (design 12). */
  app.get('/admin/v1/database/tls', async (req) => {
    await requireService(ctx, req);
    return { ...(await tlsStatus(ctx.db, ctx.cfg.databaseUrl)), required: ctx.cfg.databaseRequireTls };
  });

  /**
   * The certificates the database presents (Project settings → Database → SSL): download them as
   * sslrootcert for clients connecting with sslmode=verify-full. ?format=pem sends the file.
   */
  app.get('/admin/v1/database/tls/certificate', async (req, reply) => {
    await requireService(ctx, req);
    let host = '';
    let port = 5432;
    try {
      const u = new URL(ctx.cfg.databaseUrl);
      host = decodeURIComponent(u.hostname);
      port = Number(u.port || 5432);
      if (u.searchParams.get('host')?.startsWith('/')) host = '';
    } catch {
      /* not a URL */
    }
    if (!host || host.startsWith('/'))
      throw new ApiError(
        409,
        'BautaBase reaches the database over a local socket, which has no certificate',
        'no_tls_endpoint',
      );
    const chain = await presentedChain(host.replace(/^\[|\]$/g, ''), port).catch((e: Error) => {
      throw new ApiError(502, `Couldn't read the database certificate: ${e.message}`, 'tls_probe_failed');
    });
    if (!chain) throw new ApiError(409, 'The database server does not offer TLS (ssl = off)', 'tls_off');
    if ((req.query as { format?: string }).format === 'pem')
      return reply
        .type('application/x-pem-file')
        .header('content-disposition', 'attachment; filename="database-ca.pem"')
        .send(chain.pem);
    return chain;
  });

  app.get('/admin/v1/database/schemas', async (req) => {
    await requireService(ctx, req);
    return q(
      `SELECT n.nspname AS name, pg_get_userbyid(n.nspowner) AS owner, obj_description(n.oid, 'pg_namespace') AS comment,
              (SELECT count(*)::int FROM pg_class c WHERE c.relnamespace = n.oid AND c.relkind IN ('r', 'p')) AS tables,
              n.nspname IN (${SYS}) AS platform
         FROM pg_namespace n WHERE n.nspname NOT LIKE 'pg\\_%' AND n.nspname <> 'information_schema' ORDER BY platform, n.nspname`,
    );
  });

  app.get('/admin/v1/database/functions', async (req) => {
    await requireService(ctx, req);
    return q(
      `SELECT n.nspname AS schema, p.proname AS name, pg_get_function_identity_arguments(p.oid) AS args,
              pg_get_function_arguments(p.oid) AS arguments,
              CASE p.prokind WHEN 'p' THEN 'procedure' WHEN 'a' THEN 'aggregate' WHEN 'w' THEN 'window' ELSE 'function' END AS kind,
              CASE WHEN p.prokind <> 'p' THEN pg_get_function_result(p.oid) END AS returns, l.lanname AS language,
              CASE p.provolatile WHEN 'i' THEN 'immutable' WHEN 's' THEN 'stable' ELSE 'volatile' END AS volatility,
              p.prosecdef AS security_definer, p.proconfig AS config, obj_description(p.oid, 'pg_proc') AS comment,
              CASE WHEN p.prokind IN ('f', 'p', 'w') THEN pg_get_functiondef(p.oid) END AS definition,
              (p.prosecdef AND NOT coalesce(p.proconfig::text LIKE '%search_path=%', false)) AS unsafe_search_path,
              has_function_privilege('anon', p.oid, 'EXECUTE') AS anon_can_execute
         FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace JOIN pg_language l ON l.oid = p.prolang
        WHERE ${USER_SCHEMAS} AND NOT EXISTS (SELECT 1 FROM pg_depend d WHERE d.objid = p.oid AND d.deptype = 'e')
        ORDER BY 1, 2, 3`,
    );
  });

  app.get('/admin/v1/database/triggers', async (req) => {
    await requireService(ctx, req);
    return q(
      `SELECT n.nspname AS schema, c.relname AS table, t.tgname AS name, pg_get_triggerdef(t.oid) AS definition,
              t.tgenabled <> 'D' AS enabled, fn.nspname || '.' || p.proname AS function,
              CASE WHEN t.tgtype & 2 = 2 THEN 'BEFORE' WHEN t.tgtype & 64 = 64 THEN 'INSTEAD OF' ELSE 'AFTER' END AS timing,
              array_remove(ARRAY[CASE WHEN t.tgtype & 4 = 4 THEN 'INSERT' END, CASE WHEN t.tgtype & 16 = 16 THEN 'UPDATE' END,
                                 CASE WHEN t.tgtype & 8 = 8 THEN 'DELETE' END, CASE WHEN t.tgtype & 32 = 32 THEN 'TRUNCATE' END], NULL) AS events,
              CASE WHEN t.tgtype & 1 = 1 THEN 'ROW' ELSE 'STATEMENT' END AS level,
              n.nspname IN (${SYS}) OR t.tgname LIKE 'bauta\\_%' AS platform
         FROM pg_trigger t JOIN pg_class c ON c.oid = t.tgrelid JOIN pg_namespace n ON n.oid = c.relnamespace
         JOIN pg_proc p ON p.oid = t.tgfoid JOIN pg_namespace fn ON fn.oid = p.pronamespace
        WHERE NOT t.tgisinternal AND n.nspname NOT LIKE 'pg\\_%' ORDER BY platform, 1, 2, 3`,
    );
  });

  app.get('/admin/v1/database/indexes', async (req) => {
    await requireService(ctx, req);
    return q(
      `SELECT n.nspname AS schema, t.relname AS table, ic.relname AS name, pg_get_indexdef(i.indexrelid) AS definition,
              i.indisunique AS unique, i.indisprimary AS primary, i.indisvalid AS valid,
              EXISTS (SELECT 1 FROM pg_constraint con WHERE con.conindid = i.indexrelid) AS constraint,
              pg_relation_size(i.indexrelid) AS bytes, coalesce(s.idx_scan, 0) AS scans, am.amname AS method
         FROM pg_index i JOIN pg_class ic ON ic.oid = i.indexrelid JOIN pg_class t ON t.oid = i.indrelid
         JOIN pg_namespace n ON n.oid = t.relnamespace JOIN pg_am am ON am.oid = ic.relam
         LEFT JOIN pg_stat_user_indexes s ON s.indexrelid = i.indexrelid
        WHERE ${USER_SCHEMAS} ORDER BY 1, 2, 3`,
    );
  });

  app.get('/admin/v1/database/views', async (req) => {
    await requireService(ctx, req);
    return q(
      `SELECT n.nspname AS schema, c.relname AS name, c.relkind = 'm' AS materialized, pg_get_viewdef(c.oid, true) AS definition,
              obj_description(c.oid, 'pg_class') AS comment, CASE WHEN c.relkind = 'm' THEN pg_total_relation_size(c.oid) END AS bytes,
              CASE WHEN c.relkind = 'm' THEN c.relispopulated END AS populated,
              coalesce((SELECT bool_or(o.option_value = 'true') FROM pg_options_to_table(c.reloptions) o WHERE o.option_name = 'security_invoker'), false) AS security_invoker
         FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE c.relkind IN ('v', 'm') AND ${USER_SCHEMAS} ORDER BY 1, 2`,
    );
  });

  app.get('/admin/v1/database/types', async (req) => {
    await requireService(ctx, req);
    return q(
      `SELECT n.nspname AS schema, t.typname AS name,
              CASE t.typtype WHEN 'e' THEN 'enum' WHEN 'd' THEN 'domain' WHEN 'c' THEN 'composite' WHEN 'r' THEN 'range' ELSE t.typtype::text END AS kind,
              CASE WHEN t.typtype = 'e' THEN (SELECT array_agg(e.enumlabel::text ORDER BY e.enumsortorder) FROM pg_enum e WHERE e.enumtypid = t.oid) END AS values,
              CASE WHEN t.typtype = 'd' THEN format_type(t.typbasetype, t.typtypmod) END AS base_type,
              CASE WHEN t.typtype = 'd' THEN (SELECT string_agg(pg_get_constraintdef(con.oid), ' ') FROM pg_constraint con WHERE con.contypid = t.oid) END AS constraint,
              CASE WHEN t.typtype = 'c' THEN (SELECT array_agg(a.attname || ' ' || format_type(a.atttypid, a.atttypmod) ORDER BY a.attnum) FROM pg_attribute a WHERE a.attrelid = t.typrelid AND a.attnum > 0) END AS attributes,
              obj_description(t.oid, 'pg_type') AS comment,
              (SELECT count(*)::int FROM pg_attribute a JOIN pg_class rc ON rc.oid = a.attrelid WHERE a.atttypid = t.oid AND rc.relkind IN ('r', 'p') AND NOT a.attisdropped) AS used_by_columns
         FROM pg_type t JOIN pg_namespace n ON n.oid = t.typnamespace
        WHERE ${USER_SCHEMAS} AND (t.typtype IN ('e', 'd', 'r') OR (t.typtype = 'c' AND (SELECT relkind FROM pg_class WHERE oid = t.typrelid) = 'c'))
          AND NOT EXISTS (SELECT 1 FROM pg_depend d WHERE d.objid = t.oid AND d.deptype = 'e')
        ORDER BY 1, 2`,
    );
  });

  /** Extensions: installed and available, with update and privilege information. */
  app.get('/admin/v1/database/extensions', async (req) => {
    await requireService(ctx, req);
    const superuser = (await q(`SELECT rolsuper FROM pg_roles WHERE rolname = current_user`))[0]?.rolsuper === true;
    const rows = await q(
      `SELECT a.name, a.default_version, a.installed_version, a.comment, n.nspname AS schema,
              (SELECT bool_and(v.superuser) FROM pg_available_extension_versions v WHERE v.name = a.name AND v.version = a.default_version) AS requires_superuser,
              (SELECT bool_or(v.trusted) FROM pg_available_extension_versions v WHERE v.name = a.name AND v.version = a.default_version) AS trusted,
              (SELECT bool_or(v.relocatable) FROM pg_available_extension_versions v WHERE v.name = a.name AND v.version = a.default_version) AS relocatable,
              (SELECT array_agg(v.requires::text) FILTER (WHERE v.requires IS NOT NULL) FROM pg_available_extension_versions v WHERE v.name = a.name AND v.version = a.default_version) AS requires
         FROM pg_available_extensions a LEFT JOIN pg_extension e ON e.extname = a.name LEFT JOIN pg_namespace n ON n.oid = e.extnamespace
        ORDER BY a.installed_version IS NULL, a.name`,
    );
    const server = Number((await q(`SELECT current_setting('server_version_num')::int AS v`))[0].v);
    const preload = String(
      (await q(`SELECT setting FROM pg_settings WHERE name = 'shared_preload_libraries'`))[0]?.setting ?? '',
    );
    return {
      server_version: server,
      superuser,
      // Libraries loaded at server start: some extensions (pg_stat_statements) only work when listed.
      shared_preload_libraries: preload
        .split(',')
        .map((x) => x.trim().replace(/^"|"$/g, ''))
        .filter(Boolean),
      extensions: rows.map((r) => ({
        ...r,
        update_available: r.installed_version !== null && r.installed_version !== r.default_version,
        // Who can install it here: trusted extensions need CREATE on the database; others a superuser.
        can_install:
          r.installed_version === null && (superuser || r.trusted === true || r.requires_superuser === false),
      })),
    };
  });

  app.get('/admin/v1/database/roles', async (req) => {
    await requireService(ctx, req);
    return q(
      `SELECT r.rolname AS name, r.rolcanlogin AS login, r.rolsuper AS superuser, r.rolcreatedb AS createdb,
              r.rolcreaterole AS createrole, r.rolbypassrls AS bypassrls, r.rolinherit AS inherit, r.rolreplication AS replication,
              r.rolconnlimit AS connection_limit, r.rolvaliduntil AS valid_until,
              (SELECT coalesce(array_agg(m.rolname::text ORDER BY m.rolname), '{}') FROM pg_auth_members am JOIN pg_roles m ON m.oid = am.roleid WHERE am.member = r.oid) AS member_of,
              (SELECT coalesce(array_agg(m.rolname::text ORDER BY m.rolname), '{}') FROM pg_auth_members am JOIN pg_roles m ON m.oid = am.member WHERE am.roleid = r.oid) AS members,
              r.rolname IN ('anon', 'authenticated', 'service_role') AS api_role
         FROM pg_roles r WHERE r.rolname NOT LIKE 'pg\\_%' ORDER BY api_role DESC, r.rolname`,
    );
  });

  /** A role's privileges on user tables, views, sequences and functions. */
  app.get('/admin/v1/database/roles/:name/privileges', async (req) => {
    await requireService(ctx, req);
    const role = ident((req.params as { name: string }).name, 'role');
    if (!(await q(`SELECT 1 FROM pg_roles WHERE rolname = $1`, [role])).length)
      throw new ApiError(404, 'Role not found', 'not_found');
    const [tables, schemas, functions] = await Promise.all([
      q(
        `SELECT n.nspname AS schema, c.relname AS name, CASE c.relkind WHEN 'v' THEN 'view' WHEN 'm' THEN 'materialized view' WHEN 'S' THEN 'sequence' ELSE 'table' END AS kind,
                ${['SELECT', 'INSERT', 'UPDATE', 'DELETE'].map((p) => `has_table_privilege($1, c.oid, '${p}') AS ${p.toLowerCase()}`).join(', ')},
                c.relrowsecurity AS rls
           FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
          WHERE c.relkind IN ('r', 'p', 'v', 'm') AND ${USER_SCHEMAS} ORDER BY 1, 2`,
        [role],
      ),
      q(
        `SELECT n.nspname AS schema, has_schema_privilege($1, n.oid, 'USAGE') AS usage, has_schema_privilege($1, n.oid, 'CREATE') AS create
           FROM pg_namespace n WHERE n.nspname NOT LIKE 'pg\\_%' AND n.nspname <> 'information_schema' ORDER BY 1`,
        [role],
      ),
      q(
        `SELECT n.nspname AS schema, p.proname AS name, pg_get_function_identity_arguments(p.oid) AS args
           FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
          WHERE ${USER_SCHEMAS} AND has_function_privilege($1, p.oid, 'EXECUTE') ORDER BY 1, 2`,
        [role],
      ),
    ]);
    return { role, schemas, tables, functions };
  });

  app.get('/admin/v1/database/publications', async (req) => {
    await requireService(ctx, req);
    return q(
      `SELECT p.pubname AS name, p.puballtables AS all_tables, p.pubinsert AS insert, p.pubupdate AS update,
              p.pubdelete AS delete, p.pubtruncate AS truncate, pg_get_userbyid(p.pubowner) AS owner,
              (SELECT coalesce(array_agg(pt.schemaname || '.' || pt.tablename ORDER BY 1), '{}') FROM pg_publication_tables pt WHERE pt.pubname = p.pubname) AS tables
         FROM pg_publication p ORDER BY 1`,
    );
  });

  /**
   * The SQL that creates a publication, for review before it runs (Studio's New publication). A
   * table name without a schema is in public. A name that matches no table is refused, never
   * dropped: an empty list would publish every table, which needs all_tables: true.
   */
  app.post('/admin/v1/database/publications/sql', async (req) => {
    await requireService(ctx, req);
    const b = (req.body ?? {}) as { name?: unknown; tables?: unknown; publish?: unknown; all_tables?: unknown };
    const name = ident(b.name, 'publication name');
    const raw = Array.isArray(b.tables) ? b.tables.map(String) : String(b.tables ?? '').split(',');
    const typed = [
      ...new Set(
        raw
          .map((x) => x.trim().replace(/"/g, ''))
          .filter(Boolean)
          .map((x) => (x.includes('.') ? x : `public.${x}`)),
      ),
    ];
    const all = b.all_tables === true;
    if (all && typed.length) throw new ApiError(400, 'Send tables or all_tables, not both', 'invalid_tables');
    if (!all && !typed.length)
      throw new ApiError(400, 'List the tables to publish, or send all_tables: true for every table', 'no_tables');
    const known = new Set(
      (
        await q(
          `SELECT n.nspname || '.' || c.relname AS t FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
            WHERE c.relkind IN ('r', 'p') AND n.nspname || '.' || c.relname = ANY($1::text[])`,
          [typed],
        )
      ).map((r) => String(r.t)),
    );
    const unknown = typed.filter((t) => !known.has(t));
    if (unknown.length) throw new ApiError(400, `No such table: ${unknown.join(', ')}`, 'unknown_table');
    const OPS = ['insert', 'update', 'delete', 'truncate'];
    const asked =
      b.publish === undefined || b.publish === null
        ? []
        : (Array.isArray(b.publish) ? b.publish.map(String) : String(b.publish).split(/[\s,]+/))
            .map((x) => x.trim().toLowerCase())
            .filter(Boolean);
    const bad = asked.filter((x) => !OPS.includes(x));
    if (bad.length) throw new ApiError(400, `publish takes insert, update, delete and truncate, not ${bad.join(', ')}`);
    const target = all
      ? 'FOR ALL TABLES'
      : `FOR TABLE ${typed
          .map((t) => {
            const i = t.indexOf('.');
            return qname(t.slice(0, i), t.slice(i + 1));
          })
          .join(', ')}`;
    const ops = OPS.filter((o) => asked.includes(o));
    return {
      sql: `CREATE PUBLICATION ${qi(name)} ${target}${ops.length ? ` WITH (publish = ${ql(ops.join(', '))})` : ''};`,
      tables: all ? null : typed,
    };
  });

  app.get('/admin/v1/database/sequences', async (req) => {
    await requireService(ctx, req);
    return q(
      `SELECT schemaname AS schema, sequencename AS name, data_type, start_value, increment_by, last_value, max_value, cycle
         FROM pg_sequences WHERE schemaname NOT IN (${SYS}) ORDER BY 1, 2`,
    );
  });

  // ------------------------------------------------------------------ sizes and statistics

  /** Where the space goes: each table's data, indexes and TOAST, largest first. */
  app.get('/admin/v1/database/storage', async (req) => {
    await requireService(ctx, req);
    const [tables, totals] = await Promise.all([
      q(
        `SELECT n.nspname AS schema, c.relname AS name, n.nspname IN (${SYS}) AS platform,
                pg_relation_size(c.oid) AS table_bytes, pg_indexes_size(c.oid) AS index_bytes,
                coalesce(pg_total_relation_size(c.reltoastrelid), 0) AS toast_bytes, pg_total_relation_size(c.oid) AS total_bytes,
                greatest(c.reltuples, 0)::bigint AS rows
           FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
          WHERE c.relkind IN ('r', 'p', 'm') AND n.nspname NOT LIKE 'pg\\_%' AND n.nspname <> 'information_schema'
          ORDER BY total_bytes DESC LIMIT 200`,
      ),
      q(
        `SELECT pg_database_size(current_database()) AS database_bytes,
                (SELECT coalesce(sum(pg_relation_size(c.oid)), 0) FROM pg_class c WHERE c.relkind IN ('r', 'p', 'm')) AS table_bytes,
                (SELECT coalesce(sum(pg_relation_size(c.oid)), 0) FROM pg_class c WHERE c.relkind = 'i') AS index_bytes,
                (SELECT coalesce(sum(pg_relation_size(c.oid)), 0) FROM pg_class c WHERE c.relkind = 't') AS toast_bytes`,
      ),
    ]);
    return { totals: totals[0], tables };
  });

  /** Vacuum and analyze times, dead rows, scans and index usage, per table. */
  app.get('/admin/v1/database/statistics', async (req) => {
    await requireService(ctx, req);
    return q(
      `SELECT s.schemaname AS schema, s.relname AS name, s.n_live_tup AS live_rows, s.n_dead_tup AS dead_rows,
              s.seq_scan, s.seq_tup_read, s.idx_scan, s.idx_tup_fetch, s.n_tup_ins AS inserts, s.n_tup_upd AS updates,
              s.n_tup_del AS deletes, s.n_tup_hot_upd AS hot_updates, s.last_vacuum, s.last_autovacuum, s.last_analyze,
              s.last_autoanalyze, s.vacuum_count + s.autovacuum_count AS vacuums, s.analyze_count + s.autoanalyze_count AS analyzes,
              round((100.0 * s.idx_scan / nullif(s.idx_scan + s.seq_scan, 0))::numeric, 1) AS index_use_percent,
              round((100.0 * io.heap_blks_hit / nullif(io.heap_blks_hit + io.heap_blks_read, 0))::numeric, 1) AS cache_hit_percent
         FROM pg_stat_user_tables s LEFT JOIN pg_statio_user_tables io ON io.relid = s.relid
        ORDER BY s.n_live_tup DESC LIMIT 200`,
    );
  });

  /** VACUUM or ANALYZE a table (outside a transaction, as PostgreSQL requires). */
  app.post('/admin/v1/database/maintenance', async (req) => {
    const admin = await requireService(ctx, req);
    const b = (req.body ?? {}) as { action?: unknown; schema?: unknown; table?: unknown };
    const action = String(b.action);
    if (!['vacuum', 'analyze', 'vacuum_analyze'].includes(action))
      throw new ApiError(400, 'action must be vacuum, analyze or vacuum_analyze');
    const schema = ident(b.schema ?? 'public', 'schema');
    const table = ident(b.table, 'table');
    const exists = await q(
      `SELECT 1 FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = $1 AND c.relname = $2 AND c.relkind IN ('r', 'p', 'm')`,
      [schema, table],
    );
    if (!exists.length) throw new ApiError(404, 'Table not found', 'not_found');
    const sql = `${action === 'vacuum_analyze' ? 'VACUUM (ANALYZE)' : action.toUpperCase()} ${qname(schema, table)}`;
    const started = performance.now();
    await db.query(sql);
    await audit(ctx, req, admin, `database.${action}`, `${schema}.${table}`);
    return { done: sql, duration_ms: Math.round(performance.now() - started) };
  });

  // ------------------------------------------------------------------ connections

  app.get('/admin/v1/database/connections', async (req) => {
    await requireService(ctx, req);
    return q(
      `SELECT a.pid, a.usename AS user, a.application_name AS application, a.client_addr::text AS client,
              coalesce(a.state, 'background') AS state, a.wait_event_type, a.wait_event, a.backend_type,
              a.backend_start, a.xact_start, a.query_start, a.state_change,
              round(extract(epoch FROM now() - a.query_start)::numeric, 2) AS query_seconds,
              round(extract(epoch FROM now() - a.xact_start)::numeric, 2) AS transaction_seconds,
              left(a.query, 2000) AS query, pg_blocking_pids(a.pid) AS blocked_by,
              a.pid = pg_backend_pid() AS this_connection
         FROM pg_stat_activity a WHERE a.datname = current_database()
        ORDER BY (a.state = 'active') DESC, a.query_start NULLS LAST`,
    );
  });

  /** Cancel a connection's query (cancel) or close the connection (terminate). */
  app.post('/admin/v1/database/connections/:pid/:action', async (req) => {
    const admin = await requireService(ctx, req);
    const { pid: raw, action } = req.params as { pid: string; action: string };
    const pid = Number(raw);
    if (!Number.isInteger(pid) || pid <= 0) throw new ApiError(400, 'Invalid pid');
    if (action !== 'cancel' && action !== 'terminate') throw new ApiError(404, 'Not found', 'not_found');
    const target = (
      await q(
        `SELECT pid, usename, backend_type, left(query, 300) AS query FROM pg_stat_activity WHERE pid = $1 AND datname = current_database()`,
        [pid],
      )
    )[0];
    if (!target) throw new ApiError(404, 'No such connection in this database', 'not_found');
    if (target.backend_type !== 'client backend')
      throw new ApiError(400, 'Only client connections can be cancelled', 'not_client');
    const ok = (
      await q(`SELECT ${action === 'cancel' ? 'pg_cancel_backend' : 'pg_terminate_backend'}($1) AS ok`, [pid])
    )[0].ok;
    await audit(ctx, req, admin, `database.connection.${action}`, String(pid), {
      user: target.usename,
      query: target.query,
    });
    return { pid, action, done: ok === true };
  });

  // ------------------------------------------------------------------ query plans

  /**
   * EXPLAIN a query, with insights. With analyze, the query really runs, inside a transaction
   * that is rolled back (so writes are undone), with a statement timeout.
   */
  app.post('/admin/v1/database/explain', async (req) => {
    const admin = await requireService(ctx, req);
    const b = (req.body ?? {}) as { query?: unknown; analyze?: unknown; role?: unknown; claims?: unknown };
    // As an API role (M6.6): the plan the query gets from the API, with that role's row level security.
    const role = b.role === undefined || b.role === null ? null : b.role;
    if (role !== null && role !== 'anon' && role !== 'authenticated')
      throw new ApiError(400, 'role must be anon or authenticated (or left out for the owner)');
    if (
      b.claims !== undefined &&
      (role === null || typeof b.claims !== 'object' || b.claims === null || Array.isArray(b.claims))
    )
      throw new ApiError(400, 'claims must be an object, and need a role');
    const claims = role ? { ...((b.claims as Record<string, unknown> | undefined) ?? {}), role } : null;
    const query = String(b.query ?? '')
      .trim()
      .replace(/;\s*$/, '');
    if (!query) throw new ApiError(400, 'query is required');
    if (splitStatements(query).length !== 1) throw new ApiError(400, 'Explain one statement at a time');
    if (
      /^\s*(EXPLAIN|BEGIN|COMMIT|ROLLBACK|VACUUM|CREATE|DROP|ALTER|GRANT|REVOKE|TRUNCATE)\b/i.test(stripComments(query))
    )
      throw new ApiError(400, 'Only queries (SELECT, INSERT, UPDATE, DELETE, VALUES...) can be explained');
    const analyze = b.analyze === true;
    const c = analyze ? await db.pool.connect() : await db.connectWithoutSecrets();
    try {
      await c.query(analyze ? 'BEGIN' : 'BEGIN READ ONLY');
      await c.query(`SET LOCAL statement_timeout = '30s'`);
      if (claims) {
        await c.query(`SELECT set_config('request.jwt.claims', $1, true)`, [JSON.stringify(claims)]);
        await c.query(`SET LOCAL ROLE ${role}`); // one of the two roles checked above
      }
      const opts = analyze ? 'ANALYZE, BUFFERS, VERBOSE, FORMAT JSON' : 'VERBOSE, FORMAT JSON';
      let r;
      try {
        // The extended protocol accepts exactly one statement, so a query the splitter misreads
        // (e.g. E'\'' ; COMMIT; ...) can't end the READ ONLY transaction and run more SQL.
        r = await c.query({ text: `EXPLAIN (${opts}) ${query}`, queryMode: 'extended' } as pg.QueryConfig);
      } catch (e) {
        const err = e as { message: string; position?: string };
        throw new ApiError(
          400,
          `${err.message}${err.position ? ` (at character ${err.position})` : ''}`,
          'explain_failed',
        );
      }
      const plan = (r.rows[0]['QUERY PLAN'] as unknown[])[0] as Record<string, unknown>;
      if (analyze)
        await audit(ctx, req, admin, 'database.explain_analyze', null, { query: query.slice(0, 2000), role });
      return { analyze, role: role ?? 'owner', plan, insights: planInsights(plan, analyze) };
    } finally {
      await c.query('ROLLBACK').catch(() => {});
      c.release();
    }
  });

  // ------------------------------------------------------------------ comments

  /** Describe a schema, table, view, column, function or type (COMMENT ON). */
  app.put('/admin/v1/database/comment', async (req) => {
    const admin = await requireService(ctx, req);
    const b = (req.body ?? {}) as {
      kind?: unknown;
      schema?: unknown;
      name?: unknown;
      column?: unknown;
      args?: unknown;
      comment?: unknown;
    };
    const kind = String(b.kind ?? '');
    const comment = b.comment === null || b.comment === '' ? null : String(b.comment ?? '');
    if (comment !== null && comment.length > 10_000) throw new ApiError(400, 'Comment too long');
    const schema = ident(b.schema ?? 'public', 'schema');
    let target: string;
    let exists: unknown[];
    switch (kind) {
      case 'schema':
        target = `SCHEMA ${qi(schema)}`;
        exists = await q(`SELECT 1 FROM pg_namespace WHERE nspname = $1`, [schema]);
        break;
      case 'table':
      case 'view':
      case 'materialized view':
      case 'column': {
        const name = ident(b.name, 'name');
        const rel = await q(
          `SELECT c.relkind FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = $1 AND c.relname = $2`,
          [schema, name],
        );
        if (!rel.length) throw new ApiError(404, `${schema}.${name} not found`, 'not_found');
        if (kind === 'column') {
          const col = ident(b.column, 'column');
          exists = await q(
            `SELECT 1 FROM pg_attribute a JOIN pg_class c ON c.oid = a.attrelid JOIN pg_namespace n ON n.oid = c.relnamespace
              WHERE n.nspname = $1 AND c.relname = $2 AND a.attname = $3 AND a.attnum > 0 AND NOT a.attisdropped`,
            [schema, name, col],
          );
          target = `COLUMN ${qname(schema, name)}.${qi(col)}`;
        } else {
          const relkind = (rel[0] as { relkind: string }).relkind;
          target = `${relkind === 'v' ? 'VIEW' : relkind === 'm' ? 'MATERIALIZED VIEW' : 'TABLE'} ${qname(schema, name)}`;
          exists = rel;
        }
        break;
      }
      case 'function': {
        const name = ident(b.name, 'name');
        const args = String(b.args ?? '');
        exists = await q(
          `SELECT p.prokind FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
            WHERE n.nspname = $1 AND p.proname = $2 AND pg_get_function_identity_arguments(p.oid) = $3`,
          [schema, name, args],
        );
        // The argument list is the one PostgreSQL printed, matched exactly above, so it is safe to reuse.
        target = `${(exists[0] as { prokind?: string } | undefined)?.prokind === 'p' ? 'PROCEDURE' : 'FUNCTION'} ${qname(schema, name)}(${args})`;
        break;
      }
      case 'type': {
        const name = ident(b.name, 'name');
        exists = await q(
          `SELECT 1 FROM pg_type t JOIN pg_namespace n ON n.oid = t.typnamespace WHERE n.nspname = $1 AND t.typname = $2`,
          [schema, name],
        );
        target = `TYPE ${qname(schema, name)}`;
        break;
      }
      default:
        throw new ApiError(400, 'kind must be schema, table, view, materialized view, column, function or type');
    }
    if (!exists.length) throw new ApiError(404, 'Object not found', 'not_found');
    if (PLATFORM_SCHEMAS.includes(schema))
      throw new ApiError(403, 'Platform schemas are managed by BautaBase', 'platform_schema');
    await db.query(`COMMENT ON ${target} IS ${comment === null ? 'NULL' : ql(comment)}`);
    await (branchSchema() ?? ctx.schema).load();
    await audit(ctx, req, admin, 'database.comment', target, { comment });
    return { target, comment };
  });

  // ------------------------------------------------------------------ advisor (design 09)

  /**
   * Findings from the autopilot's runs: open ones (new since the last day flagged), and those
   * resolved or dismissed in the last week. The first call runs the advisor if it never ran.
   */
  app.get('/admin/v1/database/advisor', async (req) => {
    await requireService(ctx, req);
    let last = (await q(`SELECT * FROM bauta.advisor_runs ORDER BY id DESC LIMIT 1`))[0];
    if (!last && advisor) {
      await advisor.run();
      last = (await q(`SELECT * FROM bauta.advisor_runs ORDER BY id DESC LIMIT 1`))[0];
    }
    const findings = await q(
      `SELECT key, kind, category, level, title, detail, sql, object, first_seen, last_seen, resolved_at, dismissed_at, dismissed_by,
              resolved_at IS NULL AND first_seen > now() - interval '24 hours' AS new
         FROM bauta.advisor_findings
        WHERE resolved_at IS NULL OR resolved_at > now() - interval '7 days'
        ORDER BY resolved_at IS NOT NULL, dismissed_at IS NOT NULL, level = 'info', category, title`,
    );
    const runs = await q(
      `SELECT at, findings, new, resolved, duration_ms, analyzed FROM bauta.advisor_runs ORDER BY id DESC LIMIT 30`,
    );
    return {
      last_run: last ?? null,
      interval_minutes: cfg.advisor.intervalMinutes,
      auto_analyze: cfg.advisor.autoAnalyze,
      findings,
      runs,
    };
  });

  app.post('/admin/v1/database/advisor/run', async (req) => {
    const admin = await requireService(ctx, req);
    if (!advisor) throw new ApiError(501, 'The advisor is not available', 'not_available');
    const r = await advisor.run();
    if (!r) throw new ApiError(409, 'The advisor is already running on another server', 'busy');
    await audit(ctx, req, admin, 'advisor.run', null, r);
    return r;
  });

  /** Dismiss a finding (it stays listed, marked), or restore it. */
  app.post('/admin/v1/database/advisor/:action', async (req) => {
    const admin = await requireService(ctx, req);
    const { action } = req.params as { action: string };
    if (action !== 'dismiss' && action !== 'restore') throw new ApiError(404, 'Not found', 'not_found');
    const key = String(((req.body ?? {}) as { key?: unknown }).key ?? '');
    const r = await q(
      `UPDATE bauta.advisor_findings SET dismissed_at = ${action === 'dismiss' ? 'now()' : 'NULL'}, dismissed_by = $2
        WHERE key = $1 RETURNING key`,
      [key, action === 'dismiss' ? String(admin.actor ?? admin.sub ?? admin.role) : null],
    );
    if (!r.length) throw new ApiError(404, 'No such finding', 'not_found');
    await audit(ctx, req, admin, `advisor.${action}`, key);
    return { key, dismissed: action === 'dismiss' };
  });

  // ------------------------------------------------------------------ migration rollback

  /**
   * Roll back the last applied app migration with its stored down migration: the down SQL runs in
   * one transaction with the migration's record removed, so either both happen or neither.
   */
  app.post('/admin/v1/migrations/rollback', async (req) => {
    const admin = await requireService(ctx, req);
    const b = (req.body ?? {}) as { name?: unknown; confirm?: unknown };
    const last = (
      await q(`SELECT name, down_sql FROM bauta.schema_migrations WHERE source = 'app' ORDER BY name DESC LIMIT 1`)
    )[0] as { name: string; down_sql: string | null } | undefined;
    if (!last) throw new ApiError(404, 'No app migration has been applied', 'not_found');
    if (b.name !== undefined && b.name !== last.name)
      throw new ApiError(
        409,
        `Only the last migration can be rolled back (${last.name}); roll back newer ones first`,
        'not_last',
      );
    if (b.confirm !== last.name)
      throw new ApiError(400, `Send confirm: "${last.name}" to roll it back`, 'confirm_required');
    if (!last.down_sql)
      throw new ApiError(
        409,
        `${last.name} has no down migration (add ${last.name.replace(/\.sql$/, '.down.sql')})`,
        'no_down',
      );
    const c = await db.pool.connect();
    const started = performance.now();
    try {
      await c.query('BEGIN');
      await c.query(last.down_sql);
      await c.query(`DELETE FROM bauta.schema_migrations WHERE source = 'app' AND name = $1`, [last.name]);
      await c.query('COMMIT');
    } catch (e) {
      await c.query('ROLLBACK').catch(() => {});
      throw new ApiError(
        422,
        `The down migration of ${last.name} failed and changed nothing: ${(e as Error).message}`,
        'rollback_failed',
      );
    } finally {
      c.release();
    }
    await (branchSchema() ?? ctx.schema).load();
    await audit(ctx, req, admin, 'migration.rollback', last.name);
    return { rolled_back: last.name, duration_ms: Math.round(performance.now() - started) };
  });
}

// ------------------------------------------------------------------ plan insights

interface PlanNode {
  'Node Type': string;
  'Relation Name'?: string;
  Schema?: string;
  Alias?: string;
  'Plan Rows'?: number;
  'Actual Rows'?: number;
  'Actual Loops'?: number;
  'Actual Total Time'?: number;
  'Total Cost'?: number;
  Filter?: string;
  'Rows Removed by Filter'?: number;
  'Sort Method'?: string;
  'Sort Space Type'?: string;
  'Hash Batches'?: number;
  Plans?: PlanNode[];
  [k: string]: unknown;
}

/** What stands out in a plan: slow nodes, full scans of big tables, misestimates, spills. */
export function planInsights(root: Record<string, unknown>, analyzed: boolean) {
  const out: { level: 'info' | 'warn'; node: string; message: string }[] = [];
  const top = root.Plan as PlanNode;
  const total = analyzed
    ? Number(root['Execution Time'] ?? top['Actual Total Time'] ?? 0)
    : Number(top['Total Cost'] ?? 0);
  const walk = (n: PlanNode) => {
    const label = `${n['Node Type']}${n['Relation Name'] ? ` on ${n.Schema ? `${n.Schema}.` : ''}${n['Relation Name']}` : ''}`;
    const rows = analyzed
      ? Number(n['Actual Rows'] ?? 0) * Number(n['Actual Loops'] ?? 1)
      : Number(n['Plan Rows'] ?? 0);
    if (n['Node Type'] === 'Seq Scan' && rows + Number(n['Rows Removed by Filter'] ?? 0) > 10_000)
      out.push({
        level: 'warn',
        node: label,
        message: n.Filter
          ? `Reads the whole table to keep ${rows.toLocaleString('en')} rows (filter ${n.Filter}): an index on the filtered columns would avoid it`
          : `Reads the whole table (${rows.toLocaleString('en')} rows)`,
      });
    if (analyzed && n['Plan Rows'] !== undefined && n['Actual Rows'] !== undefined) {
      const est = Math.max(1, Number(n['Plan Rows']));
      const act = Math.max(1, Number(n['Actual Rows']));
      if (est / act >= 10 || act / est >= 10)
        out.push({
          level: 'warn',
          node: label,
          message: `Estimated ${est.toLocaleString('en')} rows, got ${act.toLocaleString('en')}: statistics may be stale (ANALYZE the table)`,
        });
    }
    if (n['Sort Space Type'] === 'Disk')
      out.push({
        level: 'warn',
        node: label,
        message: `The sort spilled to disk (${n['Sort Method']}): raise work_mem or sort fewer rows`,
      });
    if (Number(n['Hash Batches'] ?? 1) > 1)
      out.push({
        level: 'warn',
        node: label,
        message: `The hash used ${n['Hash Batches']} batches (spilled to disk): raise work_mem`,
      });
    if (analyzed && n['Node Type'] === 'Nested Loop' && Number(n.Plans?.[1]?.['Actual Loops'] ?? 0) > 10_000)
      out.push({
        level: 'warn',
        node: label,
        message: `The inner side ran ${Number(n.Plans![1]['Actual Loops']).toLocaleString('en')} times`,
      });
    for (const c of n.Plans ?? []) walk(c);
  };
  walk(top);
  if (analyzed) {
    // The slowest node by its own time (its total minus its children's).
    let slowest: { label: string; self: number } | undefined;
    const self = (n: PlanNode) => {
      const t = Number(n['Actual Total Time'] ?? 0) * Number(n['Actual Loops'] ?? 1);
      const kids = (n.Plans ?? []).reduce(
        (s, c) => s + Number(c['Actual Total Time'] ?? 0) * Number(c['Actual Loops'] ?? 1),
        0,
      );
      const own = Math.max(0, t - kids);
      const label = `${n['Node Type']}${n['Relation Name'] ? ` on ${n['Relation Name']}` : ''}`;
      if (!slowest || own > slowest.self) slowest = { label, self: own };
      for (const c of n.Plans ?? []) self(c);
    };
    self(top);
    if (slowest && total > 0)
      out.unshift({
        level: 'info',
        node: slowest.label,
        message: `Most of the time (${Math.round((slowest.self / total) * 100)}%, ${slowest.self.toFixed(1)} ms) is spent here`,
      });
  }
  return out;
}

export { IDENT };
