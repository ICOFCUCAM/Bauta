import pg from 'pg';
import { ident } from '../db/index.js';
import type { Table } from './schema.js';

export class ApiError extends Error {
  constructor(
    public status: number,
    message: string,
    public code = 'bad_request',
  ) {
    super(message);
  }
}

const RESERVED = new Set(['select', 'order', 'limit', 'offset', 'or', 'and', 'on_conflict', 'columns']);
let MAX_LIMIT = 1000;
/** The most rows one request returns (API_MAX_ROWS); an explicit larger limit is capped to it. */
export function setMaxRows(n: number) {
  MAX_LIMIT = n;
}

const OPS: Record<string, string> = {
  eq: '=',
  neq: '<>',
  gt: '>',
  gte: '>=',
  lt: '<',
  lte: '<=',
};

export class Params {
  values: unknown[] = [];
  add(v: unknown): string {
    this.values.push(v);
    return `$${this.values.length}`;
  }
}

const COLUMN_SPEC = /^([A-Za-z_][A-Za-z0-9_]*)((?:->>?[A-Za-z0-9_]+)*)$/;

/**
 * Resolve a column reference to SQL. Supports JSON paths (`meta->a->>b`) and
 * an optional table alias. JSON keys are restricted to [A-Za-z0-9_], so they
 * are safe to inline as literals.
 */
export function col(table: Table, spec: string, qual?: string, allowPath = true): string {
  const m = COLUMN_SPEC.exec(spec);
  if (!m || (!allowPath && m[2])) throw new ApiError(400, `Invalid column "${spec}"`, 'unknown_column');
  const [, name, path] = m;
  if (!table.columns.has(name)) {
    throw new ApiError(400, `Unknown column "${name}" on "${table.name}"`, 'unknown_column');
  }
  let sql = (qual ? `${qual}.` : '') + ident(name);
  for (const [, op, key] of path.matchAll(/(->>?)([A-Za-z0-9_]+)/g)) {
    sql += op + (/^\d+$/.test(key) ? key : `'${key}'`);
  }
  return sql;
}

export function qualified(table: Table): string {
  return `${ident(table.schema)}.${ident(table.name)}`;
}

/** Parse "op.value" (optionally prefixed by "not.") into a SQL condition. */
function condition(table: Table, column: string, expr: string, p: Params, qual?: string): string {
  const c = col(table, column, qual);
  let negate = false;
  if (expr.startsWith('not.')) {
    negate = true;
    expr = expr.slice(4);
  }
  const dot = expr.indexOf('.');
  if (dot < 0) throw new ApiError(400, `Invalid filter "${column}=${expr}" (expected op.value)`);
  const op = expr.slice(0, dot);
  const raw = expr.slice(dot + 1);
  let sql: string;
  if (op in OPS) {
    sql = `${c} ${OPS[op]} ${p.add(raw)}`;
  } else if (op === 'like' || op === 'ilike') {
    sql = `${c}::text ${op === 'like' ? 'LIKE' : 'ILIKE'} ${p.add(raw.replace(/\*/g, '%'))}`;
  } else if (op === 'is') {
    const v = raw.toLowerCase();
    if (!['null', 'true', 'false', 'unknown'].includes(v))
      throw new ApiError(400, 'is. accepts null|true|false|unknown');
    sql = `${c} IS ${v.toUpperCase()}`;
  } else if (op === 'in') {
    const m = /^\((.*)\)$/.exec(raw);
    if (!m) throw new ApiError(400, 'in. expects a list like in.(1,2,3)');
    const items = m[1] === '' ? [] : splitTopLevel(m[1]).map(unquote);
    sql = `${c} = ANY(${p.add(items)})`;
  } else if (op === 'fts' || op === 'wfts') {
    const fn = op === 'fts' ? 'plainto_tsquery' : 'websearch_to_tsquery';
    sql = `to_tsvector(${c}::text) @@ ${fn}(${p.add(raw)})`;
  } else if (op === 'cs' || op === 'cd') {
    // array/jsonb containment; value given as {a,b} for arrays or JSON for jsonb
    sql = `${c} ${op === 'cs' ? '@>' : '<@'} ${p.add(raw)}`;
  } else {
    throw new ApiError(400, `Unknown operator "${op}"`);
  }
  return negate ? `NOT (${sql})` : sql;
}

function unquote(s: string): string {
  s = s.trim();
  if (s.length >= 2 && s.startsWith('"') && s.endsWith('"')) return s.slice(1, -1).replace(/\\"/g, '"');
  return s;
}

/** Split on commas that are not inside parentheses or double quotes. */
export function splitTopLevel(s: string): string[] {
  const out: string[] = [];
  let depth = 0,
    inQ = false,
    cur = '';
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (ch === '"' && s[i - 1] !== '\\') inQ = !inQ;
    if (!inQ && ch === '(') depth++;
    if (!inQ && ch === ')') depth--;
    if (!inQ && depth === 0 && ch === ',') {
      out.push(cur);
      cur = '';
    } else cur += ch;
  }
  out.push(cur);
  return out;
}

/** Logic tree: or=(a.eq.1,and(b.gt.2,c.is.null)) */
function logic(table: Table, joiner: 'OR' | 'AND', body: string, p: Params, qual?: string, depth = 0): string {
  if (depth > 5) throw new ApiError(400, 'Logic expression nested too deeply');
  const m = /^\((.*)\)$/.exec(body);
  if (!m) throw new ApiError(400, `Invalid ${joiner.toLowerCase()} expression`);
  const parts = splitTopLevel(m[1])
    .map((s) => s.trim())
    .filter(Boolean);
  const conds = parts.map((part) => {
    const nested = /^(not\.)?(or|and)(\(.*\))$/.exec(part);
    if (nested) {
      const inner = logic(table, nested[2] === 'or' ? 'OR' : 'AND', nested[3], p, qual, depth + 1);
      return nested[1] ? `NOT ${inner}` : inner;
    }
    const dot = part.indexOf('.');
    if (dot < 0) throw new ApiError(400, `Invalid condition "${part}"`);
    return condition(table, part.slice(0, dot), part.slice(dot + 1), p, qual);
  });
  if (conds.length === 0) throw new ApiError(400, 'Empty logic expression');
  return `(${conds.join(` ${joiner} `)})`;
}

export function whereClause(table: Table, query: Record<string, string | string[]>, p: Params, qual?: string): string {
  const conds = whereConditions(table, query, p, qual);
  return conds.length ? ` WHERE ${conds.join(' AND ')}` : '';
}

/** Filter conditions for one relation, without the WHERE keyword. */
export function whereConditions(
  table: Table,
  query: Record<string, string | string[]>,
  p: Params,
  qual?: string,
): string[] {
  const conds: string[] = [];
  for (const [key, value] of Object.entries(query)) {
    const values = Array.isArray(value) ? value : [value];
    for (const v of values) {
      if (key === 'or' || key === 'and') conds.push(logic(table, key === 'or' ? 'OR' : 'AND', v, p, qual));
      else if (key === 'not.or' || key === 'not.and')
        conds.push(`NOT ${logic(table, key === 'not.or' ? 'OR' : 'AND', v, p, qual)}`);
      else if (!RESERVED.has(key)) conds.push(condition(table, key, v, p, qual));
    }
  }
  return conds;
}

export function orderClause(table: Table, order?: string, qual?: string): string {
  if (!order) return '';
  const items = order.split(',').map((item) => {
    const [name, ...mods] = item.trim().split('.');
    let sql = col(table, name, qual);
    for (const m of mods) {
      if (m === 'asc') sql += ' ASC';
      else if (m === 'desc') sql += ' DESC';
      else if (m === 'nullsfirst') sql += ' NULLS FIRST';
      else if (m === 'nullslast') sql += ' NULLS LAST';
      else throw new ApiError(400, `Invalid order modifier "${m}"`);
    }
    return sql;
  });
  return ` ORDER BY ${items.join(', ')}`;
}

export function limitClause(limit?: string, offset?: string): string {
  let sql = '';
  const l = limit === undefined ? MAX_LIMIT : Number(limit);
  if (!Number.isInteger(l) || l < 0) throw new ApiError(400, 'limit must be a non-negative integer');
  sql += ` LIMIT ${Math.min(l, MAX_LIMIT)}`;
  if (offset !== undefined) {
    const o = Number(offset);
    if (!Number.isInteger(o) || o < 0) throw new ApiError(400, 'offset must be a non-negative integer');
    sql += ` OFFSET ${o}`;
  }
  return sql;
}

/** Build an INSERT for one or many rows; only known columns are accepted. */
export function insertSql(
  table: Table,
  rows: Record<string, unknown>[],
  p: Params,
  opts: { upsert?: boolean; onConflict?: string; ignoreDuplicates?: boolean; returning?: string },
): string {
  if (rows.length === 0) throw new ApiError(400, 'No rows to insert');
  const columns = [...new Set(rows.flatMap((r) => Object.keys(r)))];
  columns.forEach((c) => col(table, c, undefined, false));
  const tuples = rows.map(
    (r) => `(${columns.map((c) => (c in r ? `${p.add(toParam(table, c, r[c]))}` : 'DEFAULT')).join(', ')})`,
  );
  let sql = columns.length
    ? `INSERT INTO ${qualified(table)} (${columns.map(ident).join(', ')}) VALUES ${tuples.join(', ')}`
    : `INSERT INTO ${qualified(table)} DEFAULT VALUES`;
  if (opts.upsert) {
    const target = opts.onConflict
      ? opts.onConflict.split(',').map((c) => col(table, c.trim(), undefined, false))
      : table.primaryKey.map(ident);
    if (target.length === 0) throw new ApiError(400, 'Upsert needs a primary key or on_conflict columns');
    if (opts.ignoreDuplicates) sql += ` ON CONFLICT (${target.join(', ')}) DO NOTHING`;
    else {
      const updates = columns
        .filter((c) => !target.includes(ident(c)))
        .map((c) => `${ident(c)} = EXCLUDED.${ident(c)}`);
      sql += updates.length
        ? ` ON CONFLICT (${target.join(', ')}) DO UPDATE SET ${updates.join(', ')}`
        : ` ON CONFLICT (${target.join(', ')}) DO NOTHING`;
    }
  }
  return opts.returning ? `${sql} RETURNING ${opts.returning}` : sql;
}

export function updateSet(table: Table, patch: Record<string, unknown>, p: Params): string {
  const keys = Object.keys(patch);
  if (keys.length === 0) throw new ApiError(400, 'Empty update body');
  return keys.map((k) => `${col(table, k, undefined, false)} = ${p.add(toParam(table, k, patch[k]))}`).join(', ');
}

/** JSON objects/arrays go to Postgres as JSON text so jsonb/json/array columns work. */
function toParam(table: Table, column: string, v: unknown): unknown {
  // node-postgres serializes JS arrays as Postgres array literals.
  if (Array.isArray(v) && table.columns.get(column)?.type.endsWith('[]')) return v;
  if (v !== null && typeof v === 'object' && !(v instanceof Date)) return JSON.stringify(v);
  return v;
}

/**
 * How the REST API (and the change feed) returns numbers: bigint and numeric as JSON numbers, as
 * PostgREST does, so Supabase apps comparing ids or amounts behave the same (design 10). Values
 * beyond what a JSON number holds exactly stay strings rather than silently losing digits.
 */
const toNumber = (v: string) => {
  const n = Number(v);
  if (!Number.isFinite(n)) return v;
  // Integers only when exact (beyond 2^53 they stay strings); decimals as a JSON parser reads them.
  if (/^-?\d+$/.test(v)) return Number.isSafeInteger(n) ? n : v;
  return n;
};
const arrayOf = (parse: (v: string) => unknown) => (v: string) =>
  ((pg.types.getTypeParser as (oid: number) => (v: string) => unknown)(1009)(v) as (string | null)[] | null)?.map(
    (x) => (x === null ? null : parse(x)),
  );
export const API_TYPES = {
  getTypeParser(oid: number, format?: 'text' | 'binary') {
    if (oid === 20 || oid === 1700) return toNumber; // int8, numeric
    if (oid === 1016 || oid === 1231) return arrayOf(toNumber); // int8[], numeric[]
    // date stays the calendar date PostgreSQL stored ('2026-11-27'), as in PostgREST. Parsing it into a
    // JavaScript Date would add a time and, on servers not running in UTC, could move it to another day.
    if (oid === 1082) return (v: string) => v;
    if (oid === 1182) return arrayOf((x) => x); // date[]
    return pg.types.getTypeParser(oid, format as 'text');
  },
} as unknown as pg.CustomTypesConfig;
