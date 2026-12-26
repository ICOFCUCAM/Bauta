import { createHash, createHmac, pbkdf2Sync, randomBytes } from 'node:crypto';
import { chmod, rename, rm, writeFile } from 'node:fs/promises';
import type { FastifyInstance } from 'fastify';
import pg from 'pg';
import { audit, requireService, type Ctx } from '../context.js';
import { tlsStatus } from '../db/tls.js';
import { nextRun, parseCron } from '../functions/cron.js';
import { topStatements, type StatementSort } from '../observability/analytics.js';
import { ApiError } from '../rest/query.js';
import { claimKind, idempotencyKey, retryDelay, retryFields } from '../functions/retry.js';
import { PLATFORM_SCHEMAS, qi, ql } from './catalog.js';

/**
 * Database depth (gap batch 4): every RLS policy in one place, event triggers, column privileges,
 * replication, large objects, database settings (timeouts and memory, per database or per role),
 * query performance, role passwords and SQL cron jobs with a run history.
 */

const SYS = PLATFORM_SCHEMAS.map((s) => `'${s}'`).join(', ');
const API_ROLES = ['anon', 'authenticated', 'service_role'];

/**
 * Settings an administrator may change for the database (ALTER DATABASE ... SET) or for one role
 * (ALTER ROLE ... IN DATABASE ... SET). They take effect on new connections.
 */
export const DB_SETTINGS = [
  'statement_timeout',
  'lock_timeout',
  'idle_in_transaction_session_timeout',
  'idle_session_timeout',
  'work_mem',
  'maintenance_work_mem',
  'temp_file_limit',
  'effective_cache_size',
  'random_page_cost',
  'default_statistics_target',
  'jit',
  'TimeZone',
  'DateStyle',
  'default_transaction_isolation',
  'search_path',
  'log_min_duration_statement',
  'log_statement',
  'pgrst.db_aggregates_enabled',
] as const;
const SETTING_SET = new Set<string>(DB_SETTINGS);
/** Settings PostgreSQL reports for information only: they need a server restart or superuser. */
const SERVER_INFO = [
  'server_version',
  'max_connections',
  'shared_buffers',
  'ssl',
  'wal_level',
  'max_wal_senders',
  'max_replication_slots',
  'shared_preload_libraries',
  'superuser_reserved_connections',
  'autovacuum',
];

/** A SCRAM-SHA-256 verifier, so a new password never reaches the server (or its logs) in clear text. */
export function scramVerifier(password: string, salt = randomBytes(16), iterations = 4096) {
  const salted = pbkdf2Sync(password, salt, iterations, 32, 'sha256');
  const clientKey = createHmac('sha256', salted).update('Client Key').digest();
  const storedKey = createHash('sha256').update(clientKey).digest();
  const serverKey = createHmac('sha256', salted).update('Server Key').digest();
  return `SCRAM-SHA-256$${iterations}:${salt.toString('base64')}$${storedKey.toString('base64')}:${serverKey.toString('base64')}`;
}

// ------------------------------------------------------------------ SQL cron

export interface CronJob {
  id: string;
  name: string;
  schedule: string;
  command: string;
  timeout_sec: number;
  max_retries?: number;
  retry_backoff_sec?: number;
  /** Set when claimed: which attempt of which occurrence (M2.7). */
  attempt?: number;
  occurrence?: Date;
}

/**
 * Runs SQL cron jobs. Like the function scheduler, any number of servers can run one: due jobs
 * are claimed with FOR UPDATE SKIP LOCKED and moved to their next time in the same transaction.
 */
export class SqlCron {
  private timer?: NodeJS.Timeout;
  private running = false;
  private inflight = new Set<Promise<unknown>>();

  constructor(private ctx: Ctx) {}

  start(intervalMs = 15_000) {
    this.timer = setInterval(() => void this.tick(), intervalMs);
    this.timer.unref();
  }

  async stop() {
    if (this.timer) clearInterval(this.timer);
    await Promise.allSettled([...this.inflight]);
  }

  /** Claim and start every due job; resolves when they have finished. Returns how many ran. */
  async tick(): Promise<number> {
    if (this.running) return 0;
    this.running = true;
    try {
      const due = await this.claim();
      const runs = due.map((j) => {
        const p = this.run(j, (j.attempt ?? 1) > 1 ? 'retry' : 'schedule').finally(() => this.inflight.delete(p));
        this.inflight.add(p);
        return p;
      });
      await Promise.allSettled(runs);
      return due.length;
    } catch (e) {
      this.ctx.log.warn({ err: e }, 'SQL cron tick failed');
      return 0;
    } finally {
      this.running = false;
    }
  }

  private async claim(): Promise<CronJob[]> {
    const c = await this.ctx.db.pool.connect();
    try {
      await c.query('BEGIN');
      const { rows } = await c.query<
        CronJob & { next_run_at: Date; retry_at: Date | null; retry_attempt: number; occurrence_at: Date | null }
      >(
        `SELECT id, name, schedule, command, timeout_sec, max_retries, retry_backoff_sec,
                next_run_at, retry_at, retry_attempt, occurrence_at
           FROM bauta.cron_jobs
          WHERE enabled AND (next_run_at <= now() OR retry_at <= now())
          ORDER BY least(next_run_at, coalesce(retry_at, next_run_at)) LIMIT 20 FOR UPDATE SKIP LOCKED`,
      );
      const now = (await c.query<{ t: Date }>(`SELECT now() AS t`)).rows[0].t;
      const claimed: CronJob[] = [];
      for (const j of rows) {
        const k = claimKind({ ...j, now });
        const job: CronJob = {
          id: j.id,
          name: j.name,
          schedule: j.schedule,
          command: j.command,
          timeout_sec: j.timeout_sec,
          max_retries: j.max_retries,
          retry_backoff_sec: j.retry_backoff_sec,
          attempt: k.attempt,
          occurrence: k.occurrence,
        };
        if (k.kind === 'retry') {
          await c.query(`UPDATE bauta.cron_jobs SET retry_at = NULL WHERE id = $1`, [j.id]);
          claimed.push(job);
          continue;
        }
        let next: Date | null = null;
        try {
          next = nextRun(parseCron(j.schedule), now);
        } catch {
          // Validated on write; only an edit by hand in SQL gets here. Switch the job off.
        }
        // A new occurrence replaces a retry of the previous one that is still waiting.
        await c.query(
          `UPDATE bauta.cron_jobs SET next_run_at = $2, enabled = $3, occurrence_at = $4, retry_at = NULL, retry_attempt = 0
            WHERE id = $1`,
          [j.id, next, next !== null, k.occurrence],
        );
        if (next !== null) claimed.push(job);
      }
      await c.query('COMMIT');
      return claimed;
    } catch (e) {
      await c.query('ROLLBACK').catch(() => {});
      throw e;
    } finally {
      c.release();
    }
  }

  /** Run a job's SQL in one transaction with its timeout, and record the run. */
  async run(j: CronJob, trigger: 'schedule' | 'manual' | 'retry') {
    const { db } = this.ctx;
    const attempt = trigger === 'manual' ? 1 : (j.attempt ?? 1);
    const occurrence = trigger === 'manual' ? null : (j.occurrence ?? null);
    const runId = (
      await db.query<{ id: string }>(
        `INSERT INTO bauta.cron_runs (job_id, status, trigger, attempt, occurrence_at)
         VALUES ($1, 'running', $2, $3, $4) RETURNING id`,
        [j.id, trigger, attempt, occurrence],
      )
    ).rows[0].id;
    const started = performance.now();
    let status: 'succeeded' | 'failed' = 'succeeded';
    let message: string | null = null;
    let rows: number | null = null;
    const c = await db.pool.connect();
    try {
      await c.query('BEGIN');
      await c.query(`SET LOCAL statement_timeout = ${Math.round(j.timeout_sec * 1000)}`);
      await c.query(`SET LOCAL application_name = ${ql(`bauta cron: ${j.name}`.slice(0, 63))}`);
      // The job's SQL can read these to skip work an earlier attempt already did (M2.7):
      // current_setting('bauta.cron_attempt') and current_setting('bauta.cron_idempotency_key').
      await c.query(
        `SELECT set_config('bauta.cron_attempt', $1, true), set_config('bauta.cron_idempotency_key', $2, true)`,
        [String(attempt), occurrence ? idempotencyKey(j.id, occurrence) : `${j.id}:manual:${runId}`],
      );
      const r = (await c.query(j.command)) as unknown as { rowCount: number | null; command: string } | any[];
      const last = Array.isArray(r) ? r[r.length - 1] : r;
      rows = last?.rowCount ?? null;
      message = last?.command ? `${last.command}${rows !== null ? ` ${rows}` : ''}` : null;
      await c.query('COMMIT');
    } catch (e) {
      await c.query('ROLLBACK').catch(() => {});
      status = 'failed';
      message = (e as Error).message.slice(0, 2000);
    } finally {
      c.release();
    }
    const duration = Math.round(performance.now() - started);
    await db.query(
      `UPDATE bauta.cron_runs SET status = $2, finished_at = now(), rows = $3, message = $4, duration_ms = $5 WHERE id = $1`,
      [runId, status, rows, message, duration],
    );
    await db.query(`UPDATE bauta.cron_jobs SET last_run_at = now(), last_status = $2 WHERE id = $1`, [j.id, status]);
    // Keep the newest 200 runs of each job.
    await db
      .query(
        `DELETE FROM bauta.cron_runs WHERE job_id = $1 AND id < (
           SELECT min(id) FROM (SELECT id FROM bauta.cron_runs WHERE job_id = $1 ORDER BY id DESC LIMIT 200) k)`,
        [j.id],
      )
      .catch(() => {});
    // A failed attempt is tried again (max_retries), unless a newer occurrence has started since.
    const delay =
      status === 'failed' && occurrence
        ? retryDelay({ max_retries: j.max_retries ?? 0, retry_backoff_sec: j.retry_backoff_sec ?? 30 }, attempt)
        : null;
    if (delay !== null)
      await db
        .query(
          `UPDATE bauta.cron_jobs SET retry_at = now() + make_interval(secs => $2), retry_attempt = $3
            WHERE id = $1 AND occurrence_at = $4 AND enabled`,
          [j.id, delay, attempt + 1, occurrence],
        )
        .catch(() => {});
    if (status === 'failed')
      this.ctx.log.warn(
        { job: j.name, error: message, attempt, retry_in_sec: delay },
        delay !== null ? 'SQL cron job failed; it will be tried again' : 'SQL cron job failed',
      );
    return { id: runId, status, rows, message, duration_ms: duration };
  }
}

// ------------------------------------------------------------------ routes

export function databaseDepthRoutes(app: FastifyInstance, ctx: Ctx, cron: SqlCron) {
  const { db } = ctx;
  const q = async (sql: string, values: unknown[] = []) => (await db.query(sql, values)).rows;

  /** Every RLS policy, in every schema, with the table's RLS state; tables without policies too. */
  app.get('/admin/v1/database/policies', async (req) => {
    await requireService(ctx, req);
    const { schema, q: search } = req.query as { schema?: string; q?: string };
    const like = search ? `%${search.toLowerCase()}%` : null;
    const [policies, tables, roles] = await Promise.all([
      q(
        `SELECT p.schemaname AS schema, p.tablename AS table, p.policyname AS name, p.permissive = 'PERMISSIVE' AS permissive,
                p.roles::text[] AS roles, p.cmd AS command, p.qual AS using, p.with_check, p.schemaname IN (${SYS}) AS platform
           FROM pg_policies p
          WHERE ($1::text IS NULL OR p.schemaname = $1)
            AND ($2::text IS NULL OR lower(p.tablename) LIKE $2 OR lower(p.policyname) LIKE $2
                 OR lower(coalesce(p.qual, '')) LIKE $2 OR lower(coalesce(p.with_check, '')) LIKE $2)
          ORDER BY platform, 1, 2, 3`,
        [schema || null, like],
      ),
      q(
        `SELECT n.nspname AS schema, c.relname AS name, c.relrowsecurity AS rls, c.relforcerowsecurity AS force_rls,
                n.nspname IN (${SYS}) AS platform,
                (SELECT count(*)::int FROM pg_policy pol WHERE pol.polrelid = c.oid) AS policies,
                has_table_privilege('anon', c.oid, 'SELECT') AS anon_select,
                has_table_privilege('authenticated', c.oid, 'SELECT') AS authenticated_select
           FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
          WHERE c.relkind IN ('r', 'p') AND n.nspname NOT LIKE 'pg\\_%' AND n.nspname <> 'information_schema'
            AND n.nspname NOT IN ('bauta', 'sentinel')
            AND ($1::text IS NULL OR n.nspname = $1) AND ($2::text IS NULL OR lower(c.relname) LIKE $2)
          ORDER BY platform, 1, 2`,
        [schema || null, like],
      ),
      q(`SELECT rolname AS name FROM pg_roles WHERE rolname NOT LIKE 'pg\\_%' ORDER BY rolname`),
    ]);
    return { policies, tables, roles: ['public', ...roles.map((r) => r.name as string)] };
  });

  app.get('/admin/v1/database/event-triggers', async (req) => {
    await requireService(ctx, req);
    const [triggers, functions] = await Promise.all([
      q(
        `SELECT e.evtname AS name, e.evtevent AS event, e.evtfoid::regprocedure::text AS function,
                CASE e.evtenabled WHEN 'O' THEN 'enabled' WHEN 'D' THEN 'disabled' WHEN 'R' THEN 'replica' ELSE 'always' END AS state,
                coalesce(e.evttags, '{}') AS tags, pg_get_userbyid(e.evtowner) AS owner,
                obj_description(e.oid, 'pg_event_trigger') AS comment
           FROM pg_event_trigger e ORDER BY 1`,
      ),
      q(
        `SELECT n.nspname AS schema, p.proname AS name FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
          WHERE p.prorettype = 'event_trigger'::regtype AND n.nspname NOT LIKE 'pg\\_%' ORDER BY 1, 2`,
      ),
    ]);
    const superuser = (await q(`SELECT rolsuper FROM pg_roles WHERE rolname = current_user`))[0]?.rolsuper === true;
    return { triggers, functions, can_create: superuser };
  });

  /** Which API roles may read, insert or update each column of a table. */
  app.get('/admin/v1/database/column-privileges', async (req) => {
    await requireService(ctx, req);
    const { schema = 'public', table, role } = req.query as { schema?: string; table?: string; role?: string };
    if (!table) throw new ApiError(400, 'table is required');
    const rel = (
      await q(
        `SELECT c.oid FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
          WHERE n.nspname = $1 AND c.relname = $2 AND c.relkind IN ('r', 'p', 'v', 'm', 'f')`,
        [schema, table],
      )
    )[0];
    if (!rel) throw new ApiError(404, 'Table not found', 'not_found');
    const roles = [...API_ROLES];
    if (role && !roles.includes(role)) {
      if (!(await q(`SELECT 1 FROM pg_roles WHERE rolname = $1`, [role])).length)
        throw new ApiError(404, 'Role not found', 'not_found');
      roles.push(role);
    }
    const columns = await q(
      `SELECT a.attname AS name, format_type(a.atttypid, a.atttypmod) AS type,
              jsonb_object_agg(r.rolname, jsonb_build_object(
                'select', has_column_privilege(r.rolname, a.attrelid, a.attnum, 'SELECT'),
                'insert', has_column_privilege(r.rolname, a.attrelid, a.attnum, 'INSERT'),
                'update', has_column_privilege(r.rolname, a.attrelid, a.attnum, 'UPDATE'),
                'column_grant', EXISTS (SELECT 1 FROM aclexplode(a.attacl) x WHERE x.grantee = r.oid))) AS roles
         FROM pg_attribute a CROSS JOIN pg_roles r
        WHERE a.attrelid = $1 AND a.attnum > 0 AND NOT a.attisdropped AND r.rolname = ANY($2)
        GROUP BY a.attnum, a.attname, a.atttypid, a.atttypmod ORDER BY a.attnum`,
      [rel.oid, roles],
    );
    const tableGrants = await q(
      `SELECT r.rolname AS role, ${['SELECT', 'INSERT', 'UPDATE']
        .map((p) => `has_table_privilege(r.rolname, $1::oid, '${p}') AS ${p.toLowerCase()}`)
        .join(', ')} FROM pg_roles r WHERE r.rolname = ANY($2) ORDER BY 1`,
      [rel.oid, roles],
    );
    return { schema, table, roles, table_privileges: tableGrants, columns };
  });

  app.get('/admin/v1/database/replication', async (req) => {
    await requireService(ctx, req);
    const safe = async (sql: string) => q(sql).catch(() => [] as Record<string, unknown>[]);
    const [slots, senders, subscriptions, settings, publications] = await Promise.all([
      safe(
        `SELECT slot_name AS name, plugin, slot_type AS type, database, active, active_pid, temporary,
                wal_status, safe_wal_size, pg_wal_lsn_diff(pg_current_wal_lsn(), restart_lsn)::bigint AS retained_bytes,
                pg_wal_lsn_diff(pg_current_wal_lsn(), confirmed_flush_lsn)::bigint AS lag_bytes
           FROM pg_replication_slots ORDER BY 1`,
      ),
      safe(
        `SELECT pid, usename AS user, application_name AS application, client_addr::text AS client, state, sync_state,
                pg_wal_lsn_diff(sent_lsn, replay_lsn)::bigint AS replay_lag_bytes,
                extract(epoch FROM replay_lag)::numeric(10, 3) AS replay_lag_seconds
           FROM pg_stat_replication ORDER BY 1`,
      ),
      safe(`SELECT subname AS name, subenabled AS enabled FROM pg_subscription ORDER BY 1`),
      safe(
        `SELECT name, setting FROM pg_settings WHERE name IN ('wal_level', 'max_replication_slots', 'max_wal_senders', 'max_slot_wal_keep_size')`,
      ),
      safe(`SELECT count(*)::int AS n FROM pg_publication`),
    ]);
    const s = Object.fromEntries(settings.map((r) => [r.name, r.setting]));
    return {
      wal_level: s.wal_level ?? null,
      logical: s.wal_level === 'logical',
      max_replication_slots: Number(s.max_replication_slots ?? 0),
      max_wal_senders: Number(s.max_wal_senders ?? 0),
      max_slot_wal_keep_size: s.max_slot_wal_keep_size ?? null,
      publications: publications[0]?.n ?? 0,
      slots,
      senders,
      subscriptions,
    };
  });

  app.get('/admin/v1/database/large-objects', async (req) => {
    await requireService(ctx, req);
    const [summary, owners, objects] = await Promise.all([
      q(
        `SELECT (SELECT count(*)::int FROM pg_largeobject_metadata) AS count,
                pg_total_relation_size('pg_catalog.pg_largeobject') AS bytes`,
      ),
      q(
        `SELECT pg_get_userbyid(lomowner) AS owner, count(*)::int AS count FROM pg_largeobject_metadata GROUP BY 1 ORDER BY 2 DESC`,
      ),
      q(
        `SELECT m.oid::bigint AS oid, pg_get_userbyid(m.lomowner) AS owner, obj_description(m.oid, 'pg_largeobject') AS comment
           FROM pg_largeobject_metadata m ORDER BY m.oid DESC LIMIT 200`,
      ),
    ]);
    return { ...summary[0], owners, objects };
  });

  // ------------------------------------------------------------------ settings

  app.get('/admin/v1/database/settings', async (req) => {
    await requireService(ctx, req);
    const [settings, overrides, server, tls, roles] = await Promise.all([
      q(
        `SELECT name, setting, unit, vartype AS type, short_desc AS description, min_val AS min, max_val AS max,
                enumvals AS options, context
           FROM pg_settings WHERE name = ANY($1) ORDER BY array_position($1, name)`,
        [[...DB_SETTINGS]],
      ),
      q(
        `SELECT coalesce(r.rolname, '') AS role, s.setconfig AS config, s.setdatabase = 0 AS everywhere
           FROM pg_db_role_setting s LEFT JOIN pg_roles r ON r.oid = s.setrole
          WHERE s.setdatabase = (SELECT oid FROM pg_database WHERE datname = current_database()) OR (s.setdatabase = 0 AND s.setrole <> 0)`,
      ),
      q(`SELECT name, setting, unit FROM pg_settings WHERE name = ANY($1)`, [SERVER_INFO]),
      tlsStatus(db, ctx.cfg.databaseUrl).catch(() => null),
      q(`SELECT rolname AS name FROM pg_roles WHERE rolname NOT LIKE 'pg\\_%' ORDER BY rolname`),
    ]);
    // "name=value" entries of the database's and each role's own settings.
    const parse = (cfg: string[] | null) =>
      Object.fromEntries((cfg ?? []).map((e) => [e.slice(0, e.indexOf('=')), e.slice(e.indexOf('=') + 1)]));
    const database = parse((overrides.find((o) => o.role === '')?.config as string[]) ?? null);
    const byRole = overrides
      .filter((o) => o.role)
      // scope 'all': set with ALTER ROLE … SET (every database), else for this database only.
      .map((o) => ({
        role: o.role as string,
        scope: o.everywhere ? ('all' as const) : ('database' as const),
        settings: parse(o.config as string[]),
      }));
    const me = (
      await q(`SELECT current_user AS u, (SELECT rolsuper FROM pg_roles WHERE rolname = current_user) AS su`)
    )[0];
    const pool = db.pool as unknown as { totalCount: number; idleCount: number; waitingCount: number };
    return {
      database: (await q(`SELECT current_database() AS d`))[0].d,
      user: me.u,
      superuser: me.su === true,
      settings: settings.map((s) => ({ ...s, configured: database[s.name as string] ?? null })),
      roles: byRole,
      role_names: roles.map((r) => r.name),
      server: Object.fromEntries(server.map((s) => [s.name, s.unit ? `${s.setting} ${s.unit}` : s.setting])),
      pool: { max: ctx.cfg.dbPoolMax, open: pool.totalCount, idle: pool.idleCount, waiting: pool.waitingCount },
      auth_pool: ctx.db.poolStats().auth,
      tls: tls ? { ...tls, required: ctx.cfg.databaseRequireTls } : null,
      network_allowlist: ctx.cfg.networkAllowlist,
    };
  });

  /** Set (or with value null, reset) a setting for the database or for one role in it. */
  app.put('/admin/v1/database/settings', async (req) => {
    const admin = await requireService(ctx, req);
    const b = (req.body ?? {}) as { name?: unknown; value?: unknown; role?: unknown; scope?: unknown };
    const name = String(b.name ?? '');
    const resetting = b.value === null || b.value === undefined;
    // Any setting already set can be reset (the list shows them all); only known ones can be set.
    // ("all" is not a setting: RESET all would clear every one.)
    const resettable =
      resetting && name.toLowerCase() !== 'all' && /^[a-z_][a-z0-9_]*(\.[a-z_][a-z0-9_]*)?$/i.test(name);
    if (!SETTING_SET.has(name) && !resettable)
      throw new ApiError(400, `Settings that can be changed here: ${DB_SETTINGS.join(', ')}`, 'unknown_setting');
    const role = b.role === undefined || b.role === null || b.role === '' ? null : String(b.role);
    const everywhere = b.scope === 'all';
    if (everywhere && !role) throw new ApiError(400, "scope 'all' is for a role's own settings");
    if (role && !(await q(`SELECT 1 FROM pg_roles WHERE rolname = $1`, [role])).length)
      throw new ApiError(404, 'Role not found', 'not_found');
    const value = b.value === null || b.value === undefined ? null : String(b.value).trim();
    if (value !== null && (!value || value.length > 1000 || /[\0\n]/.test(value)))
      throw new ApiError(400, 'value must be a single line');
    const dbName = (await q(`SELECT current_database() AS d`))[0].d as string;
    const target = role
      ? everywhere
        ? `ROLE ${qi(role)}`
        : `ROLE ${qi(role)} IN DATABASE ${qi(dbName)}`
      : `DATABASE ${qi(dbName)}`;
    const setting = name.includes('.') ? qi(name) : name;
    const sql = value === null ? `ALTER ${target} RESET ${setting}` : `ALTER ${target} SET ${setting} = ${ql(value)}`;
    // Check the value first: SET LOCAL in a rolled-back transaction gives PostgreSQL's own message.
    if (value !== null && !name.includes('.')) {
      const c = await db.pool.connect();
      try {
        await c.query('BEGIN');
        await c.query(`SET LOCAL ${setting} = ${ql(value)}`);
      } catch (e) {
        throw new ApiError(400, (e as Error).message, 'invalid_value');
      } finally {
        await c.query('ROLLBACK').catch(() => {});
        c.release();
      }
    }
    try {
      await db.query(sql);
    } catch (e) {
      throw new ApiError(422, (e as Error).message, 'setting_failed');
    }
    await audit(ctx, req, admin, 'database.setting', role ? `${role}.${name}` : name, { value });
    return { done: sql, applies_to: 'new connections' };
  });

  // ------------------------------------------------------------------ query performance

  app.get('/admin/v1/database/query-performance', async (req) => {
    await requireService(ctx, req);
    const { sort = 'total', limit = '50' } = req.query as { sort?: string; limit?: string };
    if (!['total', 'mean', 'calls', 'rows', 'max'].includes(sort))
      throw new ApiError(400, 'sort must be total, mean, calls, rows or max');
    const [statements, hit, preload, extension, indexes] = await Promise.all([
      topStatements(db, Math.min(Math.max(Number(limit) || 50, 1), 500), sort as StatementSort),
      q(
        `SELECT round((100.0 * sum(idx_blks_hit) / nullif(sum(idx_blks_hit) + sum(idx_blks_read), 0))::numeric, 2) AS index_hit_rate,
                (SELECT round((100.0 * sum(heap_blks_hit) / nullif(sum(heap_blks_hit) + sum(heap_blks_read), 0))::numeric, 2)
                   FROM pg_statio_user_tables) AS table_hit_rate
           FROM pg_statio_user_indexes`,
      ),
      q(`SELECT setting FROM pg_settings WHERE name = 'shared_preload_libraries'`),
      q(
        `SELECT (SELECT extversion FROM pg_extension WHERE extname = 'pg_stat_statements') AS installed,
                EXISTS (SELECT 1 FROM pg_available_extensions WHERE name = 'pg_stat_statements') AS available`,
      ),
      q(
        `SELECT s.schemaname AS schema, s.relname AS table, s.indexrelname AS index, s.idx_scan AS scans,
                pg_relation_size(s.indexrelid) AS bytes,
                round((100.0 * io.idx_blks_hit / nullif(io.idx_blks_hit + io.idx_blks_read, 0))::numeric, 1) AS hit_rate
           FROM pg_stat_user_indexes s JOIN pg_statio_user_indexes io ON io.indexrelid = s.indexrelid
          WHERE s.schemaname NOT IN (${SYS})
          ORDER BY s.idx_scan ASC, pg_relation_size(s.indexrelid) DESC LIMIT 50`,
      ),
    ]);
    return {
      sort,
      pg_stat_statements: {
        installed: extension[0].installed ?? null,
        available: extension[0].available === true,
        preloaded: String(preload[0]?.setting ?? '')
          .split(',')
          .map((x) => x.trim())
          .includes('pg_stat_statements'),
      },
      statements: statements.rows,
      index_hit_rate: hit[0].index_hit_rate === null ? null : Number(hit[0].index_hit_rate),
      table_hit_rate: hit[0].table_hit_rate === null ? null : Number(hit[0].table_hit_rate),
      indexes,
    };
  });

  app.post('/admin/v1/database/query-performance/reset', async (req) => {
    const admin = await requireService(ctx, req);
    if (!(await q(`SELECT 1 FROM pg_extension WHERE extname = 'pg_stat_statements'`)).length)
      throw new ApiError(409, 'pg_stat_statements is not installed', 'not_installed');
    try {
      await db.query(`SELECT pg_stat_statements_reset()`);
    } catch (e) {
      throw new ApiError(422, (e as Error).message, 'reset_failed');
    }
    await audit(ctx, req, admin, 'database.statistics_reset', 'pg_stat_statements');
    return { reset: true };
  });

  // ------------------------------------------------------------------ role passwords

  /**
   * Give a login role a new password (generated unless one is sent), shown once. It is sent to
   * PostgreSQL as a SCRAM verifier, never in clear text. BautaBase's own role is refused: its password
   * lives in DATABASE_URL, which has to change with it.
   */
  app.post('/admin/v1/database/roles/:name/password', async (req) => {
    const admin = await requireService(ctx, req);
    const role = String((req.params as { name: string }).name);
    const r = (
      await q(`SELECT rolcanlogin, rolname = current_user AS own FROM pg_roles WHERE rolname = $1`, [role])
    )[0];
    if (!r) throw new ApiError(404, 'Role not found', 'not_found');
    if (r.own)
      throw new ApiError(
        409,
        `${role} is the role BautaBase connects as: change its password together with DATABASE_URL (ALTER ROLE, then update the environment and restart)`,
        'own_connection',
      );
    if (!r.rolcanlogin) throw new ApiError(400, `${role} cannot log in, so it has no password`, 'not_login');
    const sent = (req.body as { password?: unknown } | undefined)?.password;
    let password: string;
    if (sent === undefined || sent === null || sent === '') password = randomBytes(24).toString('base64url');
    else {
      password = String(sent);
      if (!/^[\x21-\x7e]{16,128}$/.test(password))
        throw new ApiError(400, 'A password must be 16 to 128 printable ASCII characters, without spaces');
    }
    try {
      await db.query(`ALTER ROLE ${qi(role)} PASSWORD ${ql(scramVerifier(password))}`);
    } catch (e) {
      throw new ApiError(422, (e as Error).message, 'password_failed');
    }
    await audit(ctx, req, admin, 'database.role.password', role, { generated: sent === undefined || sent === '' });
    return { role, password };
  });

  /**
   * Rotate the password BautaBase itself connects with (Project settings → Database, gap batch 9).
   * It is kept in DATABASE_PASSWORD_FILE, which replaces the password in DATABASE_URL at start-up;
   * without that file the new password would be lost at the next restart, so rotation is refused.
   * Order: write the new file aside, change the role, prove a new connection works (else change
   * the role back), then move the file into place and use the new password for new connections.
   */
  app.post('/admin/v1/database/password', async (req) => {
    const admin = await requireService(ctx, req);
    const body = (req.body ?? {}) as { password?: unknown; confirm?: unknown };
    if (body.confirm !== 'rotate')
      throw new ApiError(400, 'Apps and tools that use this password must be updated: send confirm "rotate"');
    const file = ctx.cfg.databasePasswordFile;
    if (!file)
      throw new ApiError(
        409,
        'Set DATABASE_PASSWORD_FILE to a file on a persistent volume first: the rotated password is kept there, so it survives restarts',
        'password_file_unset',
      );
    let password: string;
    if (body.password === undefined || body.password === null || body.password === '')
      password = randomBytes(24).toString('base64url');
    else {
      password = String(body.password);
      if (!/^[\x21-\x7e]{16,128}$/.test(password))
        throw new ApiError(400, 'A password must be 16 to 128 printable ASCII characters, without spaces');
    }
    const oldUrl = ctx.cfg.databaseUrl;
    const u = new URL(oldUrl);
    const role = decodeURIComponent(u.username) || 'postgres';
    const oldPassword = decodeURIComponent(u.password);
    u.password = encodeURIComponent(password);
    const newUrl = u.toString();
    const tmp = `${file}.${randomBytes(4).toString('hex')}.tmp`;
    try {
      await writeFile(tmp, `${password}\n`, { mode: 0o600 });
    } catch (e) {
      throw new ApiError(
        409,
        `DATABASE_PASSWORD_FILE can't be written: ${(e as Error).message}`,
        'password_file_unwritable',
      );
    }
    const setPassword = (pw: string) => db.query(`ALTER ROLE CURRENT_USER PASSWORD ${ql(scramVerifier(pw))}`);
    try {
      await setPassword(password);
    } catch (e) {
      await rm(tmp, { force: true });
      throw new ApiError(422, (e as Error).message, 'password_failed');
    }
    const probe = new pg.Client({ connectionString: newUrl, connectionTimeoutMillis: 5000 });
    try {
      await probe.connect();
      await probe.query('SELECT 1');
    } catch (e) {
      // Put the old password back while our open connections still work.
      if (oldPassword) await setPassword(oldPassword).catch(() => {});
      await rm(tmp, { force: true });
      throw new ApiError(
        502,
        `The new password was changed back: a new connection with it failed (${(e as Error).message})`,
        'password_check_failed',
      );
    } finally {
      await probe.end().catch(() => {});
    }
    await rename(tmp, file);
    await chmod(file, 0o600).catch(() => {});
    ctx.cfg.databaseUrl = newUrl;
    db.setConnectionString(newUrl);
    // WAL streaming uses the same role unless PITR_REPLICATION_URL names another.
    if (ctx.cfg.backups.pitr.replicationUrl === oldUrl) ctx.cfg.backups.pitr.replicationUrl = newUrl;
    await audit(ctx, req, admin, 'database.password.rotate', role, {
      generated: body.password === undefined || body.password === null || body.password === '',
    });
    return {
      role,
      password,
      // Other servers, backups and replication read the file when they start: restart them.
      restart_recommended: true,
    };
  });

  // ------------------------------------------------------------------ SQL cron

  const validateJob = (b: Record<string, unknown>, partial: boolean) => {
    const out: Record<string, unknown> = {};
    if (!partial || b.name !== undefined) {
      const name = String(b.name ?? '').trim();
      if (!name || name.length > 100) throw new ApiError(400, 'name is required (up to 100 characters)');
      out.name = name;
    }
    if (!partial || b.schedule !== undefined) {
      const schedule = String(b.schedule ?? '').trim();
      try {
        parseCron(schedule);
      } catch (e) {
        throw new ApiError(400, `schedule: ${(e as Error).message}`, 'invalid_schedule');
      }
      out.schedule = schedule;
    }
    if (!partial || b.command !== undefined) {
      const command = String(b.command ?? '').trim();
      if (!command || command.length > 100_000) throw new ApiError(400, 'command (the SQL to run) is required');
      out.command = command;
    }
    if (b.timeout_sec !== undefined) {
      const t = Number(b.timeout_sec);
      if (!Number.isInteger(t) || t < 1 || t > 3600) throw new ApiError(400, 'timeout_sec must be 1 to 3600');
      out.timeout_sec = t;
    }
    if (b.enabled !== undefined) out.enabled = b.enabled === true;
    retryFields(b, out);
    return out;
  };
  const JOB_COLUMNS = `j.id, j.name, j.schedule, j.command, j.timeout_sec, j.enabled, j.next_run_at, j.last_run_at, j.last_status,
    j.max_retries, j.retry_backoff_sec, j.retry_at, j.retry_attempt,
    j.created_at, j.created_by, j.updated_at,
    (SELECT row_to_json(r) FROM (SELECT id, started_at, finished_at, status, trigger, rows, message, duration_ms, attempt
       FROM bauta.cron_runs WHERE job_id = j.id ORDER BY id DESC LIMIT 1) r) AS last_run,
    (SELECT count(*)::int FROM bauta.cron_runs WHERE job_id = j.id AND status = 'failed' AND started_at > now() - interval '1 day') AS failures_24h`;
  const getJob = async (id: string) => {
    if (!/^[0-9a-f-]{36}$/i.test(id)) throw new ApiError(404, 'Job not found', 'not_found');
    const j = (await q(`SELECT ${JOB_COLUMNS} FROM bauta.cron_jobs j WHERE id = $1`, [id]))[0];
    if (!j) throw new ApiError(404, 'Job not found', 'not_found');
    return j;
  };
  const next = (schedule: string) => nextRun(parseCron(schedule), new Date());

  app.get('/admin/v1/database/cron', async (req) => {
    await requireService(ctx, req);
    return {
      scheduler: ctx.cfg.sqlCronEnabled,
      jobs: await q(`SELECT ${JOB_COLUMNS} FROM bauta.cron_jobs j ORDER BY j.name`),
    };
  });

  app.post('/admin/v1/database/cron', async (req, reply) => {
    const admin = await requireService(ctx, req);
    const v = validateJob((req.body ?? {}) as Record<string, unknown>, false);
    const by = req.adminActor?.label ?? String(admin.actor ?? admin.sub ?? admin.role);
    let id: string;
    try {
      id = (
        await q(
          `INSERT INTO bauta.cron_jobs (name, schedule, command, timeout_sec, enabled, next_run_at, created_by, max_retries, retry_backoff_sec)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9) RETURNING id`,
          [
            v.name,
            v.schedule,
            v.command,
            v.timeout_sec ?? 60,
            v.enabled ?? true,
            next(v.schedule as string),
            by,
            v.max_retries ?? 0,
            v.retry_backoff_sec ?? 30,
          ],
        )
      )[0].id as string;
    } catch (e) {
      if ((e as { code?: string }).code === '23505')
        throw new ApiError(409, `A job named ${String(v.name)} already exists`, 'conflict');
      throw e;
    }
    await audit(ctx, req, admin, 'database.cron.create', String(v.name), { schedule: v.schedule });
    reply.code(201);
    return getJob(id);
  });

  app.patch('/admin/v1/database/cron/:id', async (req) => {
    const admin = await requireService(ctx, req);
    const { id } = req.params as { id: string };
    const cur = await getJob(id);
    const v = validateJob((req.body ?? {}) as Record<string, unknown>, true);
    if (!Object.keys(v).length) throw new ApiError(400, 'Nothing to change');
    const schedule = (v.schedule as string | undefined) ?? (cur.schedule as string);
    const sets = Object.keys(v).map((k, i) => `${k} = $${i + 2}`);
    try {
      await q(
        `UPDATE bauta.cron_jobs SET ${sets.join(', ')}, next_run_at = $${sets.length + 2}, updated_at = now() WHERE id = $1`,
        [id, ...Object.values(v), next(schedule)],
      );
    } catch (e) {
      if ((e as { code?: string }).code === '23505') throw new ApiError(409, 'A job with that name exists', 'conflict');
      throw e;
    }
    await audit(ctx, req, admin, 'database.cron.update', String(cur.name), { fields: Object.keys(v) });
    return getJob(id);
  });

  app.delete('/admin/v1/database/cron/:id', async (req, reply) => {
    const admin = await requireService(ctx, req);
    const { id } = req.params as { id: string };
    const cur = await getJob(id);
    await q(`DELETE FROM bauta.cron_jobs WHERE id = $1`, [id]);
    await audit(ctx, req, admin, 'database.cron.delete', String(cur.name));
    reply.code(204);
  });

  app.post('/admin/v1/database/cron/:id/run', async (req) => {
    const admin = await requireService(ctx, req);
    const j = await getJob((req.params as { id: string }).id);
    await audit(ctx, req, admin, 'database.cron.run', String(j.name));
    return cron.run(j as unknown as CronJob, 'manual');
  });

  app.get('/admin/v1/database/cron/:id/runs', async (req) => {
    await requireService(ctx, req);
    const j = await getJob((req.params as { id: string }).id);
    const { status } = req.query as { status?: string };
    return {
      job: j,
      runs: await q(
        `SELECT id, started_at, finished_at, status, trigger, rows, message, duration_ms, attempt, occurrence_at FROM bauta.cron_runs
          WHERE job_id = $1 AND ($2::text IS NULL OR status = $2) ORDER BY id DESC LIMIT 200`,
        [j.id, status || null],
      ),
    };
  });
}
