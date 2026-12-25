import type pg from 'pg';
import { ApiError } from '../rest/query.js';

/**
 * Branch data masking (M6.7). A branch made with data gets a copy of main's app tables; these
 * rules replace the values of chosen columns in that copy before the branch can be used, so
 * personal data stays on main. A rule that cannot be applied fails the branch (which is then
 * dropped): an unmasked copy is never left behind.
 */

export type MaskStrategy = 'null' | 'redact' | 'email' | 'phone' | 'hash' | 'zero';
export const STRATEGIES: Record<MaskStrategy, string> = {
  null: 'Set to null (the column must accept null)',
  redact: "Replace text with '[redacted]' and JSON with {}",
  email: 'A stable fake address, user_<hash>@example.invalid: distinct values stay distinct',
  phone: 'A stable fake number, +1555 and seven digits',
  hash: 'The MD5 of the value: distinct values stay distinct. Short or guessable values (a phone number, a country) can be found by hashing candidates: use null or redact for those',
  zero: 'Numbers become 0',
};

export interface MaskRule {
  schema: string;
  table: string;
  column: string;
  strategy: MaskStrategy;
}

/** Schemas whose data is never copied into a branch, so they need no masking. */
export const NOT_COPIED = ['auth', 'storage', 'realtime', 'bauta', 'sentinel'];

/** main's Database, a pool or a client. */
type Queryable = { query(text: string, params?: unknown[]): Promise<{ rows: any[] }> };

const ident = (s: string) => `"${s.replace(/"/g, '""')}"`;

/** typcategory S (string) or one of the JSON types, N (numeric). */
function fits(strategy: MaskStrategy, c: { category: string; type: string; nullable: boolean }) {
  const json = c.type === 'json' || c.type === 'jsonb';
  switch (strategy) {
    case 'null':
      return c.nullable ? null : 'the column does not accept null';
    case 'redact':
      return c.category === 'S' || json ? null : 'redact needs a text or JSON column';
    case 'email':
    case 'phone':
    case 'hash':
      return c.category === 'S' ? null : `${strategy} needs a text column`;
    case 'zero':
      return c.category === 'N' ? null : 'zero needs a numeric column';
  }
}

function expression(strategy: MaskStrategy, column: string, type: string) {
  const c = ident(column);
  switch (strategy) {
    case 'null':
      return 'NULL';
    case 'redact':
      return type === 'json' || type === 'jsonb'
        ? `CASE WHEN ${c} IS NULL THEN NULL ELSE '{}'::${type} END`
        : `CASE WHEN ${c} IS NULL THEN NULL ELSE '[redacted]' END`;
    case 'email':
      return `CASE WHEN ${c} IS NULL THEN NULL ELSE 'user_' || substr(md5(${c}::text), 1, 12) || '@example.invalid' END`;
    case 'phone':
      return `CASE WHEN ${c} IS NULL THEN NULL ELSE '+1555' || lpad((('x' || substr(md5(${c}::text), 1, 7))::bit(28)::int % 10000000)::text, 7, '0') END`;
    case 'hash':
      return `CASE WHEN ${c} IS NULL THEN NULL ELSE md5(${c}::text) END`;
    case 'zero':
      return `CASE WHEN ${c} IS NULL THEN NULL ELSE 0 END`;
  }
}

interface ColumnInfo {
  schema: string;
  table: string;
  column: string;
  type: string;
  category: string;
  nullable: boolean;
}

/** The columns of ordinary and partitioned tables outside the platform schemas. */
async function columns(db: Queryable): Promise<ColumnInfo[]> {
  return (
    await db.query(
      `SELECT n.nspname AS schema, c.relname AS "table", a.attname AS "column",
              format_type(a.atttypid, NULL) AS type, t.typcategory AS category, NOT a.attnotnull AS nullable
         FROM pg_attribute a
         JOIN pg_class c ON c.oid = a.attrelid AND c.relkind IN ('r', 'p')
         JOIN pg_namespace n ON n.oid = c.relnamespace
         JOIN pg_type t ON t.oid = a.atttypid
        WHERE a.attnum > 0 AND NOT a.attisdropped AND a.attgenerated = ''
          AND n.nspname <> ALL($1) AND n.nspname NOT LIKE 'pg\\_%' AND n.nspname <> 'information_schema'
          AND NOT EXISTS (SELECT 1 FROM pg_depend d WHERE d.objid = n.oid AND d.deptype = 'e')
        ORDER BY 1, 2, a.attnum`,
      [NOT_COPIED],
    )
  ).rows as ColumnInfo[];
}

export async function listMasks(db: Queryable): Promise<MaskRule[]> {
  return (
    await db.query(
      `SELECT schema_name AS schema, table_name AS "table", column_name AS "column", strategy
         FROM bauta.branch_masks ORDER BY 1, 2, 3`,
    )
  ).rows as MaskRule[];
}

const PERSONAL =
  /(e-?mail|phone|mobile|first_?name|last_?name|full_?name|surname|address|street|post_?code|zip|ssn|national_?id|passport|birth|dob|iban|card_?number|password|passwd|token|secret|ip_?addr)/i;

/** Columns whose names suggest personal data or secrets and that have no rule yet, with a strategy. */
export async function suggestions(db: Queryable) {
  const have = new Set((await listMasks(db)).map((r) => `${r.schema}.${r.table}.${r.column}`));
  return (await columns(db))
    .filter((c) => PERSONAL.test(c.column) && !have.has(`${c.schema}.${c.table}.${c.column}`))
    .map((c) => {
      const pick: MaskStrategy[] = /mail/i.test(c.column)
        ? ['email', 'hash', 'redact', 'null']
        : /phone|mobile/i.test(c.column)
          ? ['phone', 'redact', 'null']
          : /password|passwd|token|secret/i.test(c.column)
            ? ['hash', 'null', 'redact']
            : ['redact', 'null', 'hash', 'zero'];
      const strategy = pick.find((s) => fits(s, c) === null);
      return strategy ? { schema: c.schema, table: c.table, column: c.column, type: c.type, strategy } : null;
    })
    .filter((x) => x !== null);
}

/** Replace every rule (checked against main's columns). */
export async function setMasks(db: pg.Pool, rules: unknown, by: string): Promise<MaskRule[]> {
  if (!Array.isArray(rules) || rules.length > 500) throw new ApiError(400, 'rules: a list of at most 500');
  const known = new Map((await columns(db)).map((c) => [`${c.schema}.${c.table}.${c.column}`, c]));
  const seen = new Set<string>();
  const clean: MaskRule[] = rules.map((r, i) => {
    const o = (r ?? {}) as Record<string, unknown>;
    const schema = typeof o.schema === 'string' ? o.schema : 'public';
    if (typeof o.table !== 'string' || typeof o.column !== 'string')
      throw new ApiError(400, `rules[${i}]: table and column are required`);
    if (typeof o.strategy !== 'string' || !(o.strategy in STRATEGIES))
      throw new ApiError(400, `rules[${i}]: strategy is one of ${Object.keys(STRATEGIES).join(', ')}`);
    const key = `${schema}.${o.table}.${o.column}`;
    if (NOT_COPIED.includes(schema))
      throw new ApiError(400, `rules[${i}]: ${schema} is never copied into branches, so it needs no masking`);
    const c = known.get(key);
    if (!c) throw new ApiError(400, `rules[${i}]: there is no column ${key} in a table`);
    const why = fits(o.strategy as MaskStrategy, c);
    if (why) throw new ApiError(400, `rules[${i}]: ${key}: ${why}`);
    if (seen.has(key)) throw new ApiError(400, `rules[${i}]: ${key} is listed twice`);
    seen.add(key);
    return { schema, table: o.table, column: o.column, strategy: o.strategy as MaskStrategy };
  });
  const c = await db.connect();
  try {
    await c.query('BEGIN');
    await c.query('DELETE FROM bauta.branch_masks');
    for (const r of clean)
      await c.query(
        `INSERT INTO bauta.branch_masks (schema_name, table_name, column_name, strategy, created_by) VALUES ($1, $2, $3, $4, $5)`,
        [r.schema, r.table, r.column, r.strategy, by],
      );
    await c.query('COMMIT');
  } catch (e) {
    await c.query('ROLLBACK').catch(() => {});
    throw e;
  } finally {
    c.release();
  }
  return clean;
}

export interface Masked {
  table: string;
  columns: { column: string; strategy: MaskStrategy }[];
  rows: number;
}

/**
 * Apply the rules to a branch's fresh copy, in one transaction, with the tables' own triggers off
 * (masking is not an app write). A rule for a column the copy does not have is skipped: the column
 * holds no data. Any other failure throws, naming the column.
 */
export async function applyMasks(branch: pg.Client, rules: MaskRule[]): Promise<Masked[]> {
  if (!rules.length) return [];
  const here = new Map((await columns(branch)).map((c) => [`${c.schema}.${c.table}.${c.column}`, c]));
  const byTable = new Map<string, { schema: string; table: string; cols: (MaskRule & { type: string })[] }>();
  for (const r of rules) {
    const c = here.get(`${r.schema}.${r.table}.${r.column}`);
    if (!c) continue;
    const why = fits(r.strategy, c);
    if (why) throw new Error(`Masking ${r.schema}.${r.table}.${r.column} failed: ${why}`);
    const k = `${r.schema}.${r.table}`;
    if (!byTable.has(k)) byTable.set(k, { schema: r.schema, table: r.table, cols: [] });
    byTable.get(k)!.cols.push({ ...r, type: c.type });
  }
  const done: Masked[] = [];
  await branch.query('BEGIN');
  try {
    for (const [k, t] of byTable) {
      const rel = `${ident(t.schema)}.${ident(t.table)}`;
      await branch.query(`ALTER TABLE ${rel} DISABLE TRIGGER USER`);
      let rows: number;
      try {
        rows =
          (
            await branch.query(
              `UPDATE ${rel} SET ${t.cols.map((c) => `${ident(c.column)} = ${expression(c.strategy, c.column, c.type)}`).join(', ')}`,
            )
          ).rowCount ?? 0;
      } catch (e) {
        throw new Error(`Masking ${k} (${t.cols.map((c) => c.column).join(', ')}) failed: ${(e as Error).message}`);
      }
      await branch.query(`ALTER TABLE ${rel} ENABLE TRIGGER USER`);
      done.push({ table: k, columns: t.cols.map((c) => ({ column: c.column, strategy: c.strategy })), rows });
    }
    await branch.query('COMMIT');
  } catch (e) {
    await branch.query('ROLLBACK').catch(() => {});
    throw e;
  }
  return done;
}
