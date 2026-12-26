import type pg from 'pg';
import type { Database } from '../db/index.js';

/**
 * Workload index advisor (transformation plan, phase C1).
 *
 * For each statement of the workload (pg_stat_statements, or one query given by hand) BautaBase asks the
 * planner for its plan, finds full scans of tables that filter on columns, and proposes an index on
 * those columns (equality first, then ranges). The expected gain is measured, not guessed: the
 * index is created inside a transaction that is rolled back, the planner is asked again, and the
 * two costs are compared. Tables too big to try safely are proposed without a measured gain.
 */

export type IndexSuggestion = {
  schema: string;
  table: string;
  columns: string[];
  /** Statements helped, with their share of database time when it is known. */
  queries: {
    query: string;
    calls?: number;
    total_ms?: number;
    share_percent?: number;
    cost_before?: number;
    cost_after?: number;
  }[];
  rows: number;
  bytes: number;
  /** Planner cost reduction for the statements, in percent; null when not measured. */
  gain_percent: number | null;
  measured: boolean;
  /** How the gain was measured: a hypothetical index (hypopg), or a trial index built and rolled back. */
  method?: 'hypothetical' | 'trial';
  reason?: string;
  sql: string;
  migration: string;
};

/** The largest table on which a trial index is built (it locks writes to the table while it builds). */
export const MEASURE_MAX_BYTES = 256 * 1024 * 1024;
const MIN_ROWS = 1000;

type PlanNode = {
  'Node Type': string;
  'Relation Name'?: string;
  Schema?: string;
  Alias?: string;
  Filter?: string;
  'Total Cost': number;
  Plans?: PlanNode[];
};

/** Column references in a scan filter: `(status = 'x')`, `(created_at > $1)`, `(a.user_id = 42)`. */
export function filterColumns(filter: string, columns: Set<string>) {
  const eq: string[] = [];
  const range: string[] = [];
  const re =
    /(?:^|[\s(])(?:"?\w+"?\.)?("?)([a-z_][\w$]*)\1(?:\)?::[\w ]+)?\s*(=|<>|!=|<=|>=|<|>|~~\*?|IS NULL|IS NOT NULL|= ANY)/gi;
  for (const m of filter.matchAll(re)) {
    const col = m[2];
    if (!columns.has(col)) continue;
    const op = m[3].toUpperCase();
    if (op === '<>' || op === '!=' || op.startsWith('~~') || op === 'IS NOT NULL') continue; // an index rarely helps
    if (op === '=' || op === '= ANY' || op === 'IS NULL') {
      if (!eq.includes(col)) eq.push(col);
    } else if (!range.includes(col)) range.push(col);
  }
  // Equality columns lead; one range column can follow (an index can use only one range).
  return [...eq, ...range.filter((c) => !eq.includes(c)).slice(0, 1)].slice(0, 3);
}

function* walk(n: PlanNode): Generator<PlanNode> {
  yield n;
  for (const c of n.Plans ?? []) yield* walk(c);
}

const ident = (s: string) => `"${s.replace(/"/g, '""')}"`;
const indexName = (table: string, cols: string[]) => `${table}_${cols.join('_')}_idx`.slice(0, 63);

/**
 * The plan of a statement. One with parameters ($1, $2...) is planned generically, as for any value:
 * EXPLAIN (GENERIC_PLAN) from PostgreSQL 16, and before that a prepared statement with a forced generic
 * plan, run with NULLs (a generic plan doesn't depend on the values).
 */
async function plan(c: pg.PoolClient, sql: string, generic: boolean, version: number) {
  if (generic && version < 160000) {
    const params = Math.max(...[...sql.matchAll(/\$(\d+)/g)].map((m) => Number(m[1])));
    await c.query(`SET LOCAL plan_cache_mode = force_generic_plan`);
    await c.query(`PREPARE bauta_index_advisor AS ${sql}`);
    try {
      const r = await c.query(
        `EXPLAIN (FORMAT JSON) EXECUTE bauta_index_advisor(${Array(params).fill('NULL').join(', ')})`,
      );
      return (r.rows[0]['QUERY PLAN'] as { Plan: PlanNode }[])[0].Plan;
    } finally {
      await c.query(`DEALLOCATE bauta_index_advisor`).catch(() => {});
    }
  }
  const r = await c.query(`EXPLAIN (FORMAT JSON${generic ? ', GENERIC_PLAN' : ''}) ${sql}`);
  return (r.rows[0]['QUERY PLAN'] as { Plan: PlanNode }[])[0].Plan;
}

/** Statements that only read: the advisor never plans anything else. */
const readOnly = (sql: string) =>
  /^\s*(select|with)\b/i.test(sql) && !/\b(insert|update|delete|merge|into)\b/i.test(sql.replace(/'[^']*'/g, ''));

export async function indexAdvisor(
  db: Database,
  opts: {
    query?: string;
    measureMaxBytes?: number;
    /**
     * hypothetical: plan with hypopg's hypothetical indexes (nothing is built); trial: build each index in
     * a rolled-back transaction (locks writes to the table meanwhile), only when someone asks for it;
     * none: suggest without measuring.
     */
    measure?: 'hypothetical' | 'trial' | 'none';
  } = {},
): Promise<{
  suggestions: IndexSuggestion[];
  source: string;
  analysed: number;
  measure: 'hypothetical' | 'trial' | 'none';
  skipped: { query: string; reason: string }[];
}> {
  const maxBytes = opts.measureMaxBytes ?? MEASURE_MAX_BYTES;
  const measure = opts.measure ?? 'trial';
  const version = Number((await db.query(`SELECT current_setting('server_version_num')::int AS v`)).rows[0].v);
  let workload: { query: string; calls?: number; total_ms?: number }[];
  let source: string;
  let totalMs = 0;
  if (opts.query) {
    workload = [{ query: opts.query }];
    source = 'query';
  } else {
    const rows = await db
      .query(
        `SELECT query, calls::int, round(total_exec_time::numeric)::float8 AS total_ms,
                sum(total_exec_time) OVER ()::float8 AS all_ms
           FROM pg_stat_statements
          WHERE dbid = (SELECT oid FROM pg_database WHERE datname = current_database()) AND calls > 1
          ORDER BY total_exec_time DESC LIMIT 50`,
      )
      .then((r) => r.rows)
      .catch(() => null);
    if (rows === null)
      return {
        suggestions: [],
        source: 'none',
        analysed: 0,
        measure,
        skipped: [
          {
            query: '',
            reason: 'pg_stat_statements is not installed: the workload is unknown. Analyse a query by hand instead.',
          },
        ],
      };
    totalMs = rows[0]?.all_ms ?? 0;
    workload = rows.map((r) => ({ query: r.query, calls: r.calls, total_ms: r.total_ms }));
    source = 'pg_stat_statements';
  }

  const byKey = new Map<string, IndexSuggestion & { plans: { sql: string; generic: boolean }[] }>();
  const skipped: { query: string; reason: string }[] = [];
  let analysed = 0;
  await db.rolledBack(async (c) => {
    await c.query(`SET LOCAL statement_timeout = '10s'`);
    // Existing indexes: their leading columns, per table.
    const existing = (
      await c.query<{ rel: string; cols: string[] }>(
        `SELECT i.indrelid::regclass::text AS rel,
                array(SELECT a.attname FROM unnest(i.indkey) WITH ORDINALITY k(n, o)
                        JOIN pg_attribute a ON a.attrelid = i.indrelid AND a.attnum = k.n ORDER BY k.o)::text[] AS cols
           FROM pg_index i WHERE i.indisvalid`,
      )
    ).rows;
    const columnsOf = new Map<string, Set<string>>();
    for (const w of workload) {
      const sql = w.query.trim().replace(/;\s*$/, '');
      if (!readOnly(sql)) {
        if (opts.query) skipped.push({ query: sql.slice(0, 300), reason: 'Only SELECT statements are analysed' });
        continue;
      }
      const generic = /\$\d/.test(sql);
      let root: PlanNode;
      try {
        await c.query('SAVEPOINT p');
        root = await plan(c, sql, generic, version);
        await c.query('RELEASE SAVEPOINT p');
      } catch (e) {
        await c.query('ROLLBACK TO SAVEPOINT p');
        skipped.push({ query: sql.slice(0, 300), reason: (e as Error).message });
        continue;
      }
      analysed++;
      for (const n of walk(root)) {
        if (n['Node Type'] !== 'Seq Scan' || !n.Filter || !n['Relation Name']) continue;
        const schema = n.Schema ?? 'public';
        const table = n['Relation Name'];
        if (['pg_catalog', 'information_schema'].includes(schema)) continue;
        const key = `${schema}.${table}`;
        if (!columnsOf.has(key))
          columnsOf.set(
            key,
            new Set(
              (
                await c.query<{ attname: string }>(
                  `SELECT attname FROM pg_attribute WHERE attrelid = $1::regclass AND attnum > 0 AND NOT attisdropped`,
                  [`${ident(schema)}.${ident(table)}`],
                )
              ).rows.map((r) => r.attname),
            ),
          );
        const cols = filterColumns(n.Filter, columnsOf.get(key)!);
        if (!cols.length) continue;
        const rel = `${schema === 'public' ? '' : schema + '.'}${table}`;
        if (existing.some((e) => (e.rel === rel || e.rel === key) && e.cols[0] === cols[0])) continue;
        const id = `${key}(${cols.join(',')})`;
        const s =
          byKey.get(id) ??
          ({
            schema,
            table,
            columns: cols,
            queries: [],
            rows: 0,
            bytes: 0,
            gain_percent: null,
            measured: false,
            sql: `CREATE INDEX CONCURRENTLY IF NOT EXISTS ${ident(indexName(table, cols))} ON ${ident(schema)}.${ident(table)} (${cols.map(ident).join(', ')});`,
            migration: `CREATE INDEX IF NOT EXISTS ${ident(indexName(table, cols))} ON ${ident(schema)}.${ident(table)} (${cols.map(ident).join(', ')});`,
            plans: [],
          } as IndexSuggestion & { plans: { sql: string; generic: boolean }[] });
        if (!s.plans.some((p) => p.sql === sql)) {
          s.plans.push({ sql, generic });
          s.queries.push({
            query: sql.slice(0, 500),
            ...(w.calls !== undefined ? { calls: w.calls, total_ms: w.total_ms } : {}),
            ...(totalMs && w.total_ms !== undefined
              ? { share_percent: Math.round((1000 * w.total_ms) / totalMs) / 10 }
              : {}),
            cost_before: root['Total Cost'],
          });
        }
        byKey.set(id, s);
      }
    }
    // Measure: build each index in the transaction, plan again, compare, undo.
    for (const s of byKey.values()) {
      const size = (
        await c.query<{ rows: number; bytes: number }>(
          `SELECT greatest(reltuples, 0)::float8 AS rows, pg_total_relation_size(oid)::float8 AS bytes FROM pg_class WHERE oid = $1::regclass`,
          [`${ident(s.schema)}.${ident(s.table)}`],
        )
      ).rows[0];
      s.rows = Math.round(size.rows);
      s.bytes = size.bytes;
      if (s.rows < MIN_ROWS && !opts.query) {
        s.reason = 'small table';
        continue;
      }
      if (measure === 'none') {
        s.reason =
          'Not measured: hypopg is not installed, so measuring builds a trial index. Measure with trial indexes to see the gain.';
        continue;
      }
      if (measure === 'hypothetical') {
        try {
          await c.query('SAVEPOINT m');
          await c.query(`SELECT hypopg_create_index($1)`, [
            `CREATE INDEX ON ${ident(s.schema)}.${ident(s.table)} (${s.columns.map(ident).join(', ')})`,
          ]);
          let before = 0;
          let after = 0;
          for (const [i, p] of s.plans.entries()) {
            const cost = (await plan(c, p.sql, p.generic, version))['Total Cost'];
            s.queries[i].cost_after = cost;
            before += s.queries[i].cost_before ?? 0;
            after += cost;
          }
          s.gain_percent = before > 0 ? Math.max(0, Math.round((1000 * (before - after)) / before) / 10) : 0;
          s.measured = true;
          s.method = 'hypothetical';
          await c.query(`SELECT hypopg_reset()`);
          await c.query('RELEASE SAVEPOINT m');
        } catch (e) {
          await c.query('ROLLBACK TO SAVEPOINT m');
          await c.query(`SELECT hypopg_reset()`).catch(() => {});
          s.reason = `Not measured: ${(e as Error).message}`;
        }
        continue;
      }
      if (s.bytes > maxBytes) {
        s.reason = `Not measured: the table is larger than ${Math.round(maxBytes / 1048576)} MB, too big to build a trial index safely`;
        continue;
      }
      try {
        await c.query('SAVEPOINT m');
        await c.query(`SET LOCAL lock_timeout = '2s'`);
        await c.query(s.migration);
        let before = 0;
        let after = 0;
        for (const [i, p] of s.plans.entries()) {
          const cost = (await plan(c, p.sql, p.generic, version))['Total Cost'];
          s.queries[i].cost_after = cost;
          before += s.queries[i].cost_before ?? 0;
          after += cost;
        }
        s.gain_percent = before > 0 ? Math.max(0, Math.round((1000 * (before - after)) / before) / 10) : 0;
        s.measured = true;
        s.method = 'trial';
        await c.query('ROLLBACK TO SAVEPOINT m');
      } catch (e) {
        await c.query('ROLLBACK TO SAVEPOINT m');
        s.reason = `Not measured: ${(e as Error).message}`;
      }
    }
  });
  const suggestions = [...byKey.values()]
    .filter((s) => s.reason !== 'small table' && (!s.measured || (s.gain_percent ?? 0) >= 10))
    .map(({ plans: _plans, ...s }) => s)
    .sort(
      (a, b) =>
        b.queries.reduce((t, q) => t + (q.share_percent ?? 0), 0) -
          a.queries.reduce((t, q) => t + (q.share_percent ?? 0), 0) || (b.gain_percent ?? 0) - (a.gain_percent ?? 0),
    );
  return { suggestions, source, analysed, measure, skipped };
}
