import type pg from 'pg';
import type { Database } from '../db/index.js';
import type { Config } from '../config.js';
import { performanceAdvisor } from '../observability/health.js';
import { batch3Lints } from './lints.js';
import { batch9Lints, DB_UNREACHABLE, LIVE_CHECKS, LIVE_KINDS } from './health-lints.js';

/**
 * The database advisor (design 09): performance, schema, configuration and security findings, each
 * with an explanation and, where there is one, the SQL that fixes it.
 *
 * The autopilot runs it every hour on one server and remembers the findings, so Studio can show
 * what is new, what is still there, what got fixed, and what an administrator dismissed.
 */

export type Category = 'performance' | 'schema' | 'configuration' | 'security';

export interface Finding {
  /** Stable across runs: kind and object. */
  key: string;
  kind: string;
  category: Category;
  level: 'error' | 'warn' | 'info';
  title: string;
  detail?: string;
  sql?: string;
  object?: string;
}

const PLATFORM = `('auth', 'storage', 'realtime', 'bauta', 'sentinel', 'vault', 'pgmq', 'pgmq_public', 'pg_catalog', 'information_schema', 'extensions')`;
const USER_NS = `n.nspname NOT IN ${PLATFORM} AND n.nspname NOT LIKE 'pg\\_%'`;

const bytes = (n: number) =>
  n >= 1 << 30
    ? `${(n / (1 << 30)).toFixed(1)} GB`
    : n >= 1 << 20
      ? `${Math.round(n / (1 << 20))} MB`
      : `${Math.round(n / 1024)} kB`;

/** Every check, now. Each check is independent: one failing (permissions, version) skips only itself. */
export async function analyze(
  db: Database,
  opts: { poolMax?: number; cfg?: Config; live?: boolean } = {},
): Promise<Finding[]> {
  const out: Finding[] = [];
  const add = (f: Omit<Finding, 'key'> & { key?: string }) =>
    out.push({ ...f, key: f.key ?? `${f.kind}:${f.object ?? ''}` });
  const q = async <T = Record<string, unknown>>(sql: string, values: unknown[] = []) =>
    (await db.query(sql, values)).rows as T[];
  const check = async (name: string, fn: () => Promise<void>) => {
    try {
      await fn();
    } catch (e) {
      add({
        kind: 'check_failed',
        object: name,
        category: 'configuration',
        level: 'info',
        title: `The ${name} check could not run`,
        detail: (e as Error).message,
      });
    }
  };

  if (opts.live) {
    // Only the checks of what is happening now (error rates, realtime), for the one-minute pass.
    await batch9Lints(q, add, (name, fn) => (LIVE_CHECKS.has(name) ? check(name, fn) : Promise.resolve()), opts.cfg);
    return applyRules(q, out);
  }

  // ---------------------------------------------------------------------------- performance
  await check('performance', async () => {
    const perf = await performanceAdvisor(db);
    for (const i of perf.items)
      add({
        kind: i.kind,
        object: i.table ?? i.title,
        category: 'performance',
        level: i.level,
        title: i.title,
        detail: i.detail,
        sql: i.sql,
      });
  });

  await check('duplicate indexes', async () => {
    const rows = await q<{ tbl: string; keep: string; dup: string; bytes: string }>(
      `SELECT a.indrelid::regclass::text AS tbl, a.indexrelid::regclass::text AS keep, b.indexrelid::regclass::text AS dup,
              pg_relation_size(b.indexrelid) AS bytes
         FROM pg_index a JOIN pg_index b ON a.indrelid = b.indrelid AND a.indexrelid < b.indexrelid
          AND a.indkey::text = b.indkey::text AND a.indclass::text = b.indclass::text
          AND coalesce(pg_get_expr(a.indexprs, a.indrelid), '') = coalesce(pg_get_expr(b.indexprs, b.indrelid), '')
          AND coalesce(pg_get_expr(a.indpred, a.indrelid), '') = coalesce(pg_get_expr(b.indpred, b.indrelid), '')
         JOIN pg_class c ON c.oid = a.indrelid JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE ${USER_NS} AND NOT b.indisprimary AND NOT EXISTS (SELECT 1 FROM pg_constraint k WHERE k.conindid = b.indexrelid)`,
    );
    for (const r of rows)
      add({
        kind: 'duplicate_index',
        object: r.dup,
        category: 'performance',
        level: 'warn',
        title: `Index ${r.dup} duplicates ${r.keep} on ${r.tbl}`,
        detail: `Both index the same columns. The duplicate (${bytes(Number(r.bytes))}) slows every write and is never needed.`,
        sql: `DROP INDEX CONCURRENTLY ${r.dup};`,
      });
  });

  await check('invalid indexes', async () => {
    for (const r of await q<{ idx: string; tbl: string }>(
      `SELECT i.indexrelid::regclass::text AS idx, i.indrelid::regclass::text AS tbl FROM pg_index i
         JOIN pg_class c ON c.oid = i.indrelid JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE NOT i.indisvalid AND ${USER_NS}`,
    ))
      add({
        kind: 'invalid_index',
        object: r.idx,
        category: 'performance',
        level: 'warn',
        title: `Index ${r.idx} on ${r.tbl} is invalid`,
        detail:
          'A CREATE INDEX CONCURRENTLY failed and left it behind. It is not used for reads but is still updated on every write.',
        sql: `DROP INDEX CONCURRENTLY ${r.idx};`,
      });
  });

  await check('statistics', async () => {
    for (const r of await q<{ tbl: string; rows: string }>(
      `SELECT format('%I.%I', schemaname, relname) AS tbl, n_live_tup AS rows FROM pg_stat_user_tables
        WHERE schemaname NOT IN ${PLATFORM} AND last_analyze IS NULL AND last_autoanalyze IS NULL AND n_live_tup > 1000`,
    ))
      add({
        kind: 'never_analyzed',
        object: r.tbl,
        category: 'performance',
        level: 'warn',
        title: `${r.tbl} (${Number(r.rows).toLocaleString('en')} rows) has never been analyzed`,
        detail: 'Without statistics the planner guesses row counts and can choose slow plans.',
        sql: `ANALYZE ${r.tbl};`,
      });
  });

  await check('long transactions', async () => {
    for (const r of await q<{ pid: number; usename: string; state: string; secs: number; query: string }>(
      `SELECT pid, usename, state, extract(epoch FROM now() - xact_start)::int AS secs, left(query, 200) AS query
         FROM pg_stat_activity WHERE datname = current_database() AND xact_start < now() - interval '5 minutes'
          AND backend_type = 'client backend' AND pid <> pg_backend_pid()`,
    ))
      add({
        kind: 'long_transaction',
        object: String(r.pid),
        category: 'performance',
        level: 'warn',
        title: `Connection ${r.pid} (${r.usename}) has had a transaction open for ${Math.round(r.secs / 60)} min (${r.state})`,
        detail: `It holds back vacuum for every table and may hold locks. Last query: ${r.query}`,
        sql: `SELECT pg_terminate_backend(${Number(r.pid)});`,
      });
  });

  // ---------------------------------------------------------------------------- schema
  await check('primary keys', async () => {
    for (const r of await q<{ tbl: string }>(
      `SELECT format('%I.%I', n.nspname, c.relname) AS tbl FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE c.relkind IN ('r', 'p') AND NOT c.relispartition AND ${USER_NS}
          AND NOT EXISTS (SELECT 1 FROM pg_constraint k WHERE k.conrelid = c.oid AND k.contype = 'p')
          AND NOT EXISTS (SELECT 1 FROM pg_depend d WHERE d.objid = c.oid AND d.deptype = 'e')`,
    ))
      add({
        kind: 'no_primary_key',
        object: r.tbl,
        category: 'schema',
        level: 'warn',
        title: `${r.tbl} has no primary key`,
        detail:
          'Rows cannot be updated or deleted one by one through the API or the table editor, and logical replication of UPDATE/DELETE fails.',
        sql: `ALTER TABLE ${r.tbl} ADD COLUMN id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY;`,
      });
  });

  await check('column types', async () => {
    for (const r of await q<{ tbl: string; col: string; type: string }>(
      `SELECT format('%I.%I', n.nspname, c.relname) AS tbl, a.attname AS col, format_type(a.atttypid, a.atttypmod) AS type
         FROM pg_attribute a JOIN pg_class c ON c.oid = a.attrelid JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE c.relkind IN ('r', 'p') AND a.attnum > 0 AND NOT a.attisdropped AND ${USER_NS}
          AND a.atttypid IN ('json'::regtype, 'timestamp'::regtype)`,
    )) {
      const json = r.type === 'json';
      add({
        kind: json ? 'json_column' : 'timestamp_without_tz',
        object: `${r.tbl}.${r.col}`,
        category: 'schema',
        level: 'info',
        title: `${r.tbl}.${r.col} is ${r.type}`,
        detail: json
          ? 'jsonb is stored parsed: it is faster to query, can be indexed (GIN) and compared. json only keeps the original text.'
          : 'timestamp without time zone stores no zone, so the same instant reads differently on servers in different zones. timestamptz is almost always what is meant.',
        sql: json
          ? `ALTER TABLE ${r.tbl} ALTER COLUMN "${r.col.replace(/"/g, '""')}" TYPE jsonb USING "${r.col.replace(/"/g, '""')}"::jsonb;`
          : `ALTER TABLE ${r.tbl} ALTER COLUMN "${r.col.replace(/"/g, '""')}" TYPE timestamptz;`,
      });
    }
  });

  await check('sequences', async () => {
    for (const r of await q<{ seq: string; used: number; last: string; max: string }>(
      `SELECT format('%I.%I', schemaname, sequencename) AS seq, last_value AS last, max_value AS max,
              round(100.0 * last_value / max_value, 1)::float8 AS used
         FROM pg_sequences WHERE schemaname NOT IN ${PLATFORM} AND last_value IS NOT NULL AND last_value > max_value * 0.5`,
    ))
      add({
        kind: 'sequence_exhaustion',
        object: r.seq,
        category: 'schema',
        level: r.used > 75 ? 'warn' : 'info',
        title: `Sequence ${r.seq} has used ${r.used}% of its range (${r.last} of ${r.max})`,
        detail: 'When it runs out, inserts fail. Change the column and the sequence to bigint before then.',
        sql: `ALTER SEQUENCE ${r.seq} AS bigint;`,
      });
  });

  // ---------------------------------------------------------------------------- security
  await check('row level security', async () => {
    for (const r of await q<{ tbl: string; rls: boolean; policies: number; anon: boolean; auth: boolean }>(
      `SELECT format('%I.%I', n.nspname, c.relname) AS tbl, c.relrowsecurity AS rls,
              (SELECT count(*)::int FROM pg_policy p WHERE p.polrelid = c.oid) AS policies,
              has_table_privilege('anon', c.oid, 'SELECT') AS anon, has_table_privilege('authenticated', c.oid, 'SELECT') AS auth
         FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE c.relkind IN ('r', 'p') AND ${USER_NS}`,
    )) {
      if (!r.rls && (r.anon || r.auth))
        add({
          kind: 'rls_disabled',
          object: r.tbl,
          category: 'security',
          level: 'error',
          title: `Row level security is off on ${r.tbl}, which ${r.anon ? 'anyone with the public key' : 'every signed-in user'} can read`,
          detail:
            'Every row is visible through the API. Turn row level security on and add policies for who may see what.',
          sql: `ALTER TABLE ${r.tbl} ENABLE ROW LEVEL SECURITY;`,
        });
      if (r.rls && r.policies === 0 && (r.anon || r.auth))
        add({
          kind: 'rls_no_policies',
          object: r.tbl,
          category: 'security',
          level: 'info',
          title: `${r.tbl} has row level security on but no policies`,
          detail:
            'Nobody but the service role can read or write it through the API. Intentional for private tables; otherwise add a policy.',
        });
    }
  });

  await check('security definer functions', async () => {
    for (const r of await q<{ fn: string; anon: boolean }>(
      `SELECT format('%I.%I(%s)', n.nspname, p.proname, pg_get_function_identity_arguments(p.oid)) AS fn,
              has_function_privilege('anon', p.oid, 'EXECUTE') AS anon
         FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
        WHERE p.prosecdef AND ${USER_NS} AND NOT coalesce(p.proconfig::text LIKE '%search_path=%', false)
          AND NOT EXISTS (SELECT 1 FROM pg_depend d WHERE d.objid = p.oid AND d.deptype = 'e')`,
    ))
      add({
        kind: 'definer_search_path',
        object: r.fn,
        category: 'security',
        level: 'warn',
        title: `SECURITY DEFINER function ${r.fn} has no fixed search_path${r.anon ? ' and anyone can call it' : ''}`,
        detail:
          'A caller can create objects that shadow the ones it uses and make it run them with its owner’s rights.',
        sql: `ALTER FUNCTION ${r.fn} SET search_path = '';`,
      });
  });

  await check('role timeouts', async () => {
    const rows = await q<{ rolname: string; timeout: string | null }>(
      `SELECT r.rolname, (SELECT s FROM unnest(r.rolconfig) s WHERE s LIKE 'statement_timeout=%') AS timeout
         FROM pg_roles r WHERE r.rolname IN ('anon', 'authenticated')`,
    );
    for (const r of rows)
      if (!r.timeout)
        add({
          kind: 'role_statement_timeout',
          object: r.rolname,
          category: 'security',
          level: 'info',
          title: `The ${r.rolname} role has no statement_timeout of its own`,
          detail:
            'API requests already stop after 15 s; a role timeout also bounds queries run as this role in other ways (functions, direct connections).',
          sql: `ALTER ROLE ${r.rolname} SET statement_timeout = '15s';`,
        });
  });

  // ---------------------------------------------------------------------------- configuration
  await check('configuration', async () => {
    const s = Object.fromEntries(
      (
        await q<{ name: string; setting: string; unit: string | null }>(
          `SELECT name, setting, unit FROM pg_settings WHERE name IN ('max_connections', 'shared_buffers', 'autovacuum',
             'idle_in_transaction_session_timeout', 'track_io_timing', 'random_page_cost', 'work_mem', 'effective_cache_size')`,
        )
      ).map((r) => [r.name, r]),
    );
    const size = Number((await q<{ n: string }>(`SELECT pg_database_size(current_database()) AS n`))[0].n);
    if (s.autovacuum?.setting === 'off')
      add({
        kind: 'autovacuum_off',
        object: 'autovacuum',
        category: 'configuration',
        level: 'warn',
        title: 'Autovacuum is off',
        detail:
          'Dead rows pile up, tables and indexes bloat, statistics go stale, and transaction ID wraparound eventually stops writes.',
        sql: `ALTER SYSTEM SET autovacuum = on; SELECT pg_reload_conf();`,
      });
    if (s.idle_in_transaction_session_timeout?.setting === '0')
      add({
        kind: 'idle_in_transaction_timeout',
        object: 'idle_in_transaction_session_timeout',
        category: 'configuration',
        level: 'info',
        title: 'Sessions may stay idle in a transaction forever',
        detail: 'A client that opens a transaction and goes away holds locks and blocks vacuum until it is killed.',
        sql: `ALTER SYSTEM SET idle_in_transaction_session_timeout = '10min'; SELECT pg_reload_conf();`,
      });
    const sharedBuffers = Number(s.shared_buffers?.setting ?? 0) * 8192; // in 8 kB pages
    if (sharedBuffers && sharedBuffers <= 128 * 1024 * 1024 && size > 1024 * 1024 * 1024)
      add({
        kind: 'shared_buffers_small',
        object: 'shared_buffers',
        category: 'configuration',
        level: 'info',
        title: `shared_buffers is ${bytes(sharedBuffers)} for a ${bytes(size)} database`,
        detail:
          'The default suits small databases. About 25% of the server’s memory is the usual starting point (needs a restart).',
      });
    const maxConn = Number(s.max_connections?.setting ?? 0);
    const used = Number(
      (await q<{ n: string }>(`SELECT count(*) AS n FROM pg_stat_activity WHERE backend_type = 'client backend'`))[0].n,
    );
    if (maxConn && used > maxConn * 0.8)
      add({
        kind: 'connections_near_limit',
        object: 'max_connections',
        category: 'configuration',
        level: 'warn',
        title: `${used} of ${maxConn} connections are in use`,
        detail: `New connections are refused at the limit. Each BautaBase server uses up to ${opts.poolMax ?? 10} (DB_POOL_MAX); lower it, add a pooler, or raise max_connections.`,
      });
    if (s.track_io_timing?.setting === 'off')
      add({
        kind: 'track_io_timing',
        object: 'track_io_timing',
        category: 'configuration',
        level: 'info',
        title: 'I/O timing is not tracked',
        detail:
          'With track_io_timing on, Explain Analyze and pg_stat_statements show how much time goes to reading from disk. The overhead is small on modern systems.',
        sql: `ALTER SYSTEM SET track_io_timing = on; SELECT pg_reload_conf();`,
      });
  });

  // Security and performance lints (gap batch 3).
  await batch3Lints(q, add, check, USER_NS, opts.cfg);
  await batch9Lints(q, add, check, opts.cfg);
  return applyRules(q, out);
}

async function applyRules(
  q: <T = Record<string, unknown>>(sql: string, values?: unknown[]) => Promise<T[]>,
  out: Finding[],
): Promise<Finding[]> {
  // Rules an administrator turned off or gave another level (bauta.advisor_rules).
  let rules = new Map<string, { enabled: boolean; level: Finding['level'] | null }>();
  try {
    rules = new Map(
      (
        await q<{ kind: string; enabled: boolean; level: Finding['level'] | null }>(
          `SELECT kind, enabled, level FROM bauta.advisor_rules`,
        )
      ).map((x) => [x.kind, x]),
    );
  } catch {
    // Before the migration: every rule on, default levels.
  }
  const kept = out
    .filter((f) => rules.get(f.kind)?.enabled !== false)
    .map((f) => {
      const level = rules.get(f.kind)?.level;
      return level ? { ...f, level } : f;
    });
  const rank = { error: 0, warn: 1, info: 2 };
  return kept.sort((a, b) => rank[a.level] - rank[b.level] || a.category.localeCompare(b.category));
}

const LOCK = 727274;

/**
 * The autopilot: every hour, on one server (advisory lock), analyze, remember findings (new,
 * ongoing, resolved), and optionally ANALYZE tables whose statistics are missing.
 */
export class Advisor {
  private timer?: NodeJS.Timeout;
  constructor(
    private db: Database,
    private opts: {
      intervalMs: number;
      autoAnalyze: boolean;
      poolMax?: number;
      cfg?: Config;
      onNew?: (f: Finding[]) => void;
    },
  ) {}

  private liveTimer?: NodeJS.Timeout;
  /**
   * The database not answering, or refusing to store findings, seen by this server: kept here
   * because no finding can be written meanwhile. Issues shows it; it is stored when the database
   * is back (a database outage becomes a resolved finding).
   */
  private down?: { kind: string; since: Date; error: string; title?: string; detail?: string };
  /** Rules turned off, as last read from the database (for the outage, when it cannot be read). */
  private disabled = new Set<string>();

  /** Note that the database did not answer (from the live run, or a route that tried it). */
  noteUnreachable(e: unknown) {
    if (this.down?.kind !== DB_UNREACHABLE)
      this.down = { kind: DB_UNREACHABLE, since: new Date(), error: String((e as Error)?.message ?? e).slice(0, 300) };
  }

  /** The outage this server sees now, as a finding; undefined when none or the rule is off. */
  outage(): (Finding & { since: Date }) | undefined {
    const d = this.down;
    if (!d || this.disabled.has(d.kind)) return undefined;
    const unreachable = d.kind === DB_UNREACHABLE;
    return {
      key: `${d.kind}:database`,
      kind: d.kind,
      category: 'configuration',
      level: 'error',
      object: 'database',
      since: d.since,
      title: unreachable ? 'The database is not answering' : (d.title ?? 'The database does not take writes'),
      detail: unreachable
        ? `Since ${d.since.toISOString()}: ${d.error}. Every request that needs the database fails. Check that PostgreSQL is running and reachable from this server (DATABASE_URL). Readiness: /health/ready`
        : `${d.detail ?? ''} Findings cannot be stored until it takes writes: ${d.error}`.trim(),
    };
  }

  start() {
    if (this.opts.intervalMs <= 0) return;
    this.timer = setInterval(() => void this.run().catch(() => {}), this.opts.intervalMs);
    this.timer.unref();
    // Error rates and realtime health change by the minute: an outage between hourly runs must show.
    this.liveTimer = setInterval(() => void this.runLive().catch(() => {}), 60_000);
    this.liveTimer.unref();
  }

  stop() {
    clearInterval(this.timer);
    clearInterval(this.liveTimer);
  }

  /**
   * The live health rules only: opens findings for what is failing now and resolves those that
   * recovered, without touching the other findings. Undefined when another server holds the lock.
   */
  async runLive(): Promise<{ findings: number; new: number; resolved: number } | undefined> {
    let c: pg.PoolClient;
    let locked: boolean;
    try {
      c = await this.db.pool.connect();
    } catch (e) {
      this.noteUnreachable(e);
      throw e;
    }
    try {
      locked = (await c.query('SELECT pg_try_advisory_lock($1) AS ok', [LOCK])).rows[0].ok;
      this.disabled = new Set(
        (await c.query<{ kind: string }>(`SELECT kind FROM bauta.advisor_rules WHERE NOT enabled`)).rows.map(
          (r) => r.kind,
        ),
      );
    } catch (e) {
      c.release();
      this.noteUnreachable(e);
      throw e;
    }
    try {
      // The database answers again: an outage seen here is kept as a resolved finding.
      const was = this.down;
      if (was?.kind === DB_UNREACHABLE) {
        this.down = undefined;
        if (!this.disabled.has(DB_UNREACHABLE)) {
          const minutes = Math.max(1, Math.round((Date.now() - was.since.getTime()) / 60_000));
          const f: Finding = {
            key: `${DB_UNREACHABLE}:${was.since.toISOString()}`,
            kind: DB_UNREACHABLE,
            category: 'configuration',
            level: 'error',
            object: 'database',
            title: `The database did not answer for about ${minutes} minute${minutes === 1 ? '' : 's'}`,
            detail: `From ${was.since.toISOString()} until it answered again: ${was.error}. Database logs: #/observability/~logs?service=postgres`,
          };
          const r = await c.query(
            `INSERT INTO bauta.advisor_findings (key, kind, category, level, title, detail, object, first_seen, last_seen, resolved_at)
             SELECT $1, $2, $3, coalesce((SELECT level FROM bauta.advisor_rules WHERE kind = $2), $4), $5, $6, $7, $8, now(), now()
             ON CONFLICT (key) DO NOTHING`,
            [f.key, f.kind, f.category, f.level, f.title, f.detail, f.object, was.since],
          );
          if (r.rowCount) this.opts.onNew?.([f]);
        }
      }
      if (!locked) return undefined;
      try {
        const findings = (await analyze(this.db, { cfg: this.opts.cfg, live: true })).filter((f) =>
          LIVE_KINDS.includes(f.kind),
        );
        const before = new Set(
          (
            await c.query<{ key: string }>(
              `SELECT key FROM bauta.advisor_findings WHERE resolved_at IS NULL AND kind = ANY($1)`,
              [LIVE_KINDS],
            )
          ).rows.map((r) => r.key),
        );
        // READ WRITE: a database with default_transaction_read_only on still takes the finding saying so.
        try {
          await c.query('BEGIN READ WRITE');
          await c.query(`SELECT 1 FROM bauta.advisor_findings WHERE false FOR UPDATE`);
        } catch (e) {
          await c.query('ROLLBACK').catch(() => {});
          // A standby: nothing can be stored, so the finding is kept here for Issues.
          const f = findings.find((x) => x.kind === 'database_not_usable');
          if (f)
            this.down = {
              kind: f.kind,
              since: this.down?.since ?? new Date(),
              error: (e as Error).message,
              title: f.title,
              detail: f.detail,
            };
          throw e;
        }
        if (this.down?.kind === 'database_not_usable') this.down = undefined;
        const fresh: Finding[] = [];
        for (const f of findings) {
          await c.query(
            `INSERT INTO bauta.advisor_findings (key, kind, category, level, title, detail, sql, object)
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
             ON CONFLICT (key) DO UPDATE SET level = EXCLUDED.level, title = EXCLUDED.title, detail = EXCLUDED.detail,
               last_seen = now(),
               first_seen = CASE WHEN advisor_findings.resolved_at IS NOT NULL THEN now() ELSE advisor_findings.first_seen END,
               resolved_at = NULL`,
            [f.key, f.kind, f.category, f.level, f.title, f.detail ?? null, f.sql ?? null, f.object ?? null],
          );
          if (!before.has(f.key)) fresh.push(f);
        }
        const resolved =
          (
            await c.query(
              `UPDATE bauta.advisor_findings SET resolved_at = now()
                WHERE resolved_at IS NULL AND kind = ANY($1) AND NOT (key = ANY($2))`,
              [LIVE_KINDS, findings.map((f) => f.key)],
            )
          ).rowCount ?? 0;
        await c.query('COMMIT');
        if (fresh.length) this.opts.onNew?.(fresh);
        return { findings: findings.length, new: fresh.length, resolved };
      } catch (e) {
        await c.query('ROLLBACK').catch(() => {});
        throw e;
      } finally {
        await c.query('SELECT pg_advisory_unlock($1)', [LOCK]).catch(() => {});
      }
    } finally {
      c.release();
    }
  }

  /** One run. Returns undefined when another server holds the lock. */
  async run(): Promise<{ findings: number; new: number; resolved: number; analyzed: string[] } | undefined> {
    const c = await this.db.pool.connect();
    try {
      if (!(await c.query('SELECT pg_try_advisory_lock($1) AS ok', [LOCK])).rows[0].ok) return undefined;
      try {
        const started = performance.now();
        let findings = await analyze(this.db, { poolMax: this.opts.poolMax, cfg: this.opts.cfg });
        const analyzed: string[] = [];
        if (this.opts.autoAnalyze) {
          for (const f of findings.filter((x) => x.kind === 'never_analyzed')) {
            // The object is format('%I.%I'), so already quoted.
            await c.query(`ANALYZE ${f.object}`);
            analyzed.push(f.object!);
          }
          if (analyzed.length) findings = findings.filter((x) => x.kind !== 'never_analyzed');
        }
        const keys = findings.map((f) => f.key);
        const before = new Set(
          (await c.query<{ key: string }>(`SELECT key FROM bauta.advisor_findings WHERE resolved_at IS NULL`)).rows.map(
            (r) => r.key,
          ),
        );
        await c.query('BEGIN');
        const fresh: Finding[] = [];
        for (const f of findings) {
          const r = await c.query(
            `INSERT INTO bauta.advisor_findings (key, kind, category, level, title, detail, sql, object)
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
             ON CONFLICT (key) DO UPDATE SET level = EXCLUDED.level, title = EXCLUDED.title, detail = EXCLUDED.detail,
               sql = EXCLUDED.sql, last_seen = now(),
               first_seen = CASE WHEN advisor_findings.resolved_at IS NOT NULL THEN now() ELSE advisor_findings.first_seen END,
               resolved_at = NULL
             RETURNING (xmax = 0) AS inserted, first_seen = last_seen AS reopened`,
            [f.key, f.kind, f.category, f.level, f.title, f.detail ?? null, f.sql ?? null, f.object ?? null],
          );
          if (!before.has(f.key) && (r.rows[0].inserted || r.rows[0].reopened)) fresh.push(f);
        }
        const resolved =
          (
            await c.query(
              `UPDATE bauta.advisor_findings SET resolved_at = now() WHERE resolved_at IS NULL AND NOT (key = ANY($1))`,
              [keys],
            )
          ).rowCount ?? 0;
        await c.query(
          `INSERT INTO bauta.advisor_runs (findings, new, resolved, duration_ms, analyzed) VALUES ($1, $2, $3, $4, $5)`,
          [findings.length, fresh.length, resolved, Math.round(performance.now() - started), analyzed],
        );
        await c.query(`DELETE FROM bauta.advisor_runs WHERE at < now() - interval '90 days'`);
        await c.query('COMMIT');
        if (fresh.length) this.opts.onNew?.(fresh);
        return { findings: findings.length, new: fresh.length, resolved, analyzed };
      } catch (e) {
        await c.query('ROLLBACK').catch(() => {});
        throw e;
      } finally {
        await c.query('SELECT pg_advisory_unlock($1)', [LOCK]).catch(() => {});
      }
    } finally {
      c.release();
    }
  }
}
