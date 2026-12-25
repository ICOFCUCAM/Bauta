/**
 * Resource embedding: `select=id,title,author:users(name),comments(id,body,author:users(name))`.
 *
 * Relationships are discovered from foreign keys:
 *   - many-to-one  (this table references the other)  -> embedded as an object (or null)
 *   - one-to-many  (the other table references this)   -> embedded as an array
 *   - many-to-many (a junction table references both)  -> embedded as an array
 *
 * Embedded relations become correlated subqueries that run in the same
 * transaction and role as the request, so row-level security applies to every
 * embedded table exactly as it does to the top-level one.
 *
 * Embedded filters and modifiers use the embed's alias as a prefix:
 *   `comments.approved=eq.true&comments.order=created_at.desc&comments.limit=5`
 * and `!inner` (e.g. `author:users!inner(name)`) keeps only parent rows with a match.
 */
import { ident } from '../db/index.js';
import { ApiError, Params, col, limitClause, orderClause, splitTopLevel, whereConditions } from './query.js';
import type { ForeignKey, SchemaCache, Table } from './schema.js';

type Query = Record<string, string | string[]>;

export type SelectNode =
  | { kind: 'star' }
  | { kind: 'column'; spec: string; alias?: string; cast?: string; agg?: Aggregate }
  | { kind: 'embed'; alias?: string; relation: string; hint?: string; inner: boolean; children: SelectNode[] };

type Aggregate = 'count' | 'sum' | 'avg' | 'min' | 'max';
const IDENT = '[A-Za-z_][A-Za-z0-9_]*';
// column, alias:column, column::cast, and aggregates: column.sum(), alias:column.avg()::int, count()
const COLUMN_RE = new RegExp(
  `^(?:(${IDENT}):)?(${IDENT}(?:->>?[A-Za-z0-9_]+)*)(?:\\.(count|sum|avg|min|max)\\(\\))?(?:::(${IDENT}))?$`,
);
const COUNT_RE = new RegExp(`^(?:(${IDENT}):)?count\\(\\)(?:::(${IDENT}))?$`);
const EMBED_RE = new RegExp(`^(?:(${IDENT}):)?(${IDENT})((?:!${IDENT})*)\\((.*)\\)$`, 's');
const CASTS = new Set([
  'text',
  'int',
  'integer',
  'bigint',
  'numeric',
  'float8',
  'boolean',
  'json',
  'jsonb',
  'date',
  'timestamptz',
  'uuid',
]);
const MAX_DEPTH = 4;
const MAX_EMBEDS = 20;

export function parseSelect(select: string | undefined, depth = 0): SelectNode[] {
  if (depth > MAX_DEPTH) throw new ApiError(400, `Embedding is limited to ${MAX_DEPTH} levels`);
  const raw = (select ?? '*').trim() || '*';
  return splitTopLevel(raw)
    .map((s) => s.trim())
    .filter(Boolean)
    .map((item): SelectNode => {
      if (item === '*') return { kind: 'star' };
      const n = COUNT_RE.exec(item);
      if (n) {
        if (n[2] && !CASTS.has(n[2])) throw new ApiError(400, `Unsupported cast "::${n[2]}"`);
        return { kind: 'column', spec: '*', alias: n[1], cast: n[2], agg: 'count' };
      }
      const e = EMBED_RE.exec(item);
      if (e) {
        const [, alias, relation, mods, inside] = e;
        let hint: string | undefined;
        let inner = false;
        for (const m of mods.split('!').filter(Boolean)) {
          if (m === 'inner') inner = true;
          else if (m === 'left') inner = false;
          else hint = m;
        }
        return { kind: 'embed', alias, relation, hint, inner, children: parseSelect(inside, depth + 1) };
      }
      const c = COLUMN_RE.exec(item);
      if (!c) throw new ApiError(400, `Invalid select item "${item}"`);
      const [, alias, spec, agg, cast] = c;
      if (cast && !CASTS.has(cast)) throw new ApiError(400, `Unsupported cast "::${cast}"`);
      return { kind: 'column', spec, alias, cast, ...(agg ? { agg: agg as Aggregate } : {}) };
    });
}

interface Relationship {
  kind: 'to-one' | 'to-many' | 'many-to-many';
  target: Table;
  /** SQL condition correlating the target (alias `ca`) with the parent (alias `pa`). */
  join: (pa: string, ca: string, ja: string) => string;
  junction?: Table;
}

const eqCols = (a: string, aCols: string[], b: string, bCols: string[]) =>
  aCols.map((c, i) => `${a}.${ident(c)} = ${b}.${ident(bCols[i])}`).join(' AND ');

function findRelationship(
  schema: SchemaCache,
  parent: Table,
  node: Extract<SelectNode, { kind: 'embed' }>,
): Relationship {
  const target = schema.tables.get(node.relation);
  const fks = schema.foreignKeys;
  const matchesHint = (fk: ForeignKey) =>
    !node.hint || fk.name === node.hint || fk.columns.includes(node.hint) || fk.refColumns.includes(node.hint);

  const candidates: Relationship[] = [];
  if (target) {
    for (const fk of fks) {
      if (!matchesHint(fk)) continue;
      if (fk.table === parent.name && fk.refTable === target.name) {
        candidates.push({ kind: 'to-one', target, join: (pa, ca) => eqCols(ca, fk.refColumns, pa, fk.columns) });
      }
      if (fk.table === target.name && fk.refTable === parent.name) {
        candidates.push({ kind: 'to-many', target, join: (pa, ca) => eqCols(ca, fk.columns, pa, fk.refColumns) });
      }
    }
    if (candidates.length === 0) {
      // many-to-many through a junction table that references both sides
      for (const a of fks) {
        if (a.refTable !== parent.name || a.table === parent.name || a.table === target.name) continue;
        for (const b of fks) {
          if (b.table !== a.table || b.refTable !== target.name || b === a) continue;
          const junction = schema.tables.get(a.table)!;
          if (node.hint && node.hint !== junction.name) continue;
          candidates.push({
            kind: 'many-to-many',
            target,
            junction,
            join: (pa, ca, ja) =>
              `${eqCols(ja, a.columns, pa, a.refColumns)} AND ${eqCols(ja, b.columns, ca, b.refColumns)}`,
          });
        }
      }
    }
  } else {
    // Embedding by foreign-key column name, e.g. author_id(name) -> the referenced table as an object.
    for (const fk of fks) {
      if (fk.table === parent.name && fk.columns.length === 1 && fk.columns[0] === node.relation && matchesHint(fk)) {
        const t = schema.tables.get(fk.refTable)!;
        candidates.push({ kind: 'to-one', target: t, join: (pa, ca) => eqCols(ca, fk.refColumns, pa, fk.columns) });
      }
    }
  }

  if (candidates.length === 0) {
    throw new ApiError(
      400,
      `No relationship between "${parent.name}" and "${node.relation}" (add a foreign key, or check the name)`,
      'unknown_relationship',
    );
  }
  if (candidates.length > 1) {
    throw new ApiError(
      300,
      `Ambiguous relationship between "${parent.name}" and "${node.relation}"; disambiguate with "${node.relation}!<foreign_key_name>(...)"`,
      'ambiguous_relationship',
    );
  }
  return candidates[0];
}

interface BuildCtx {
  schema: SchemaCache;
  aggregates: boolean;
  p: Params;
  /** Query parameters grouped by embed path ('' = top level). */
  byPath: Map<string, Query>;
  usedPaths: Set<string>;
  counter: { n: number; embeds: number };
}

interface Level {
  /** Column/expression list for the SELECT (top level) */
  columns: string[];
  /** jsonb expression for a row (embedded levels) */
  json: string;
  /** Extra conditions on this level's rows from !inner embeds */
  innerConds: string[];
  /** With aggregates: the plain columns to group by. */
  group: string[];
  aggregate: boolean;
}

function buildLevel(ctx: BuildCtx, table: Table, alias: string, nodes: SelectNode[], path: string): Level {
  const columns: string[] = [];
  const pairs: string[] = [];
  const innerConds: string[] = [];
  const group: string[] = [];
  let aggregate = false;
  let star = false;
  for (const node of nodes) {
    if (node.kind === 'star') {
      star = true;
      columns.push(`${alias}.*`);
    } else if (node.kind === 'column' && node.agg) {
      if (!ctx.aggregates)
        throw new ApiError(400, 'Aggregate functions are disabled (API_AGGREGATES=false)', 'aggregates_disabled');
      if (path)
        throw new ApiError(
          400,
          'Aggregate functions are only supported on the top-level resource',
          'aggregate_in_embed',
        );
      aggregate = true;
      // The function name is from a fixed list; the column is checked against the schema.
      // Counts are bigint, which would come back as strings; float8 keeps them JSON numbers (exact to 2^53).
      const fn = `${node.agg}(${node.spec === '*' ? '*' : col(table, node.spec, alias)})`;
      let expr = node.agg === 'count' ? `${fn}::float8` : fn;
      if (node.cast) expr = `(${expr})::${node.cast}`;
      const name = node.alias ?? node.agg;
      columns.push(`${expr} AS ${ident(name)}`);
      pairs.push(`'${name}', ${expr}`);
    } else if (node.kind === 'column') {
      let expr = col(table, node.spec, alias);
      if (node.cast) expr = `(${expr})::${node.cast}`;
      // Default name of a JSON path is its last key, like PostgREST.
      const name = node.alias ?? node.spec.split(/->>?/).pop()!;
      columns.push(`${expr} AS ${ident(name)}`);
      pairs.push(`'${name}', ${expr}`);
      group.push(expr);
    } else {
      if (++ctx.counter.embeds > MAX_EMBEDS) throw new ApiError(400, `At most ${MAX_EMBEDS} embedded resources`);
      const name = node.alias ?? node.relation;
      const childPath = path ? `${path}.${name}` : name;
      const expr = embedExpr(ctx, table, alias, node, childPath);
      columns.push(`${expr.sql} AS ${ident(name)}`);
      pairs.push(`'${name}', ${expr.sql}`);
      if (node.inner) innerConds.push(expr.innerCond);
    }
  }
  // jsonb_build_object takes at most 100 arguments; chunk the pairs.
  const chunks: string[] = [];
  for (let i = 0; i < pairs.length; i += 50) chunks.push(`jsonb_build_object(${pairs.slice(i, i + 50).join(', ')})`);
  const base = star ? `to_jsonb(${alias})` : chunks.length ? '' : `'{}'::jsonb`;
  const json = [base, ...chunks].filter(Boolean).join(' || ');
  if (aggregate && star)
    throw new ApiError(400, 'select=* cannot be combined with aggregate functions', 'aggregate_with_star');
  if (aggregate && columns.length !== pairs.length)
    throw new ApiError(400, 'Aggregate functions cannot be combined with embedded resources', 'aggregate_with_embed');
  return { columns, json, innerConds, group, aggregate };
}

function embedExpr(
  ctx: BuildCtx,
  parent: Table,
  pa: string,
  node: Extract<SelectNode, { kind: 'embed' }>,
  path: string,
): { sql: string; innerCond: string } {
  const rel = findRelationship(ctx.schema, parent, node);
  const n = ++ctx.counter.n;
  const ca = `t${n}`;
  const ja = `j${n}`;
  const q = ctx.byPath.get(path) ?? {};
  ctx.usedPaths.add(path);

  const level = buildLevel(ctx, rel.target, ca, node.children, path);
  const conds = [rel.join(pa, ca, ja), ...whereConditions(rel.target, q, ctx.p, ca), ...level.innerConds];
  const target = `${ident(rel.target.schema)}.${ident(rel.target.name)}`;
  const from = rel.junction
    ? `${target} AS ${ca} JOIN ${ident(rel.junction.schema)}.${ident(rel.junction.name)} AS ${ja} ON true`
    : `${target} AS ${ca}`;
  const where = ` WHERE ${conds.join(' AND ')}`;

  if (rel.kind === 'to-one') {
    const sql = `(SELECT ${level.json} FROM ${from}${where} LIMIT 1)`;
    return { sql, innerCond: `${sql} IS NOT NULL` };
  }
  const order = orderClause(rel.target, single(q.order), ca);
  const limit = q.limit !== undefined || q.offset !== undefined ? limitClause(single(q.limit), single(q.offset)) : '';
  // Order/limit apply inside, then rows are aggregated in that order.
  const inner = `SELECT ${ca}.* FROM ${from}${where}${order}${limit}`;
  const sql = `coalesce((SELECT jsonb_agg(${level.json}) FROM (${inner}) AS ${ca}), '[]'::jsonb)`;
  return { sql, innerCond: `EXISTS (SELECT 1 FROM ${from}${where})` };
}

function single(v: string | string[] | undefined): string | undefined {
  return Array.isArray(v) ? v[v.length - 1] : v;
}

/** Split query parameters into the top level ('') and embed paths ('comments', 'comments.author'). */
function groupByPath(query: Query): Map<string, Query> {
  const byPath = new Map<string, Query>([['', {}]]);
  for (const [key, value] of Object.entries(query)) {
    let path = '';
    let name = key;
    if (key !== 'not.or' && key !== 'not.and' && key.includes('.')) {
      const parts = key.split('.');
      // Allow "comments.not.or"
      const tail = parts.length >= 3 && parts[parts.length - 2] === 'not' ? 2 : 1;
      path = parts.slice(0, parts.length - tail).join('.');
      name = parts.slice(parts.length - tail).join('.');
    }
    if (!byPath.has(path)) byPath.set(path, Object.create(null));
    byPath.get(path)![name] = value;
  }
  return byPath;
}

export interface ReadPlan {
  /** Columns for SELECT, referencing alias t0. */
  select: string;
  /** All conditions for the top level, including !inner embeds (no WHERE keyword). */
  conditions: string[];
  order: string;
  limit: string;
  /** ` GROUP BY ...` when the select has aggregate functions and plain columns. */
  group: string;
  topQuery: Query;
}

/** Query parameters that apply to the top-level relation (embed-prefixed ones removed). */
export function topLevelQuery(query: Query): Query {
  return groupByPath(query).get('')!;
}

/**
 * Plan a read of `table` (aliased t0) from request query parameters.
 * With `topFilters: false` (mutations), top-level filters are left to the
 * caller's WHERE clause and only the select list and embeds are built.
 */
export function planRead(
  schema: SchemaCache,
  table: Table,
  query: Query,
  p: Params,
  opts: { topFilters?: boolean; aggregates?: boolean } = {},
): ReadPlan {
  const byPath = groupByPath(query);
  const ctx: BuildCtx = {
    schema,
    aggregates: opts.aggregates ?? false,
    p,
    byPath,
    usedPaths: new Set(['']),
    counter: { n: 0, embeds: 0 },
  };
  const top = byPath.get('')!;
  const nodes = parseSelect(single(top.select));
  const level = buildLevel(ctx, table, 't0', nodes, '');
  for (const path of byPath.keys()) {
    if (!ctx.usedPaths.has(path)) {
      throw new ApiError(400, `"${path}" is not an embedded resource in select`, 'unknown_embed');
    }
  }
  return {
    select: level.columns.join(', '),
    conditions: [...(opts.topFilters === false ? [] : whereConditions(table, top, p, 't0')), ...level.innerConds],
    order: orderClause(table, single(top.order), 't0'),
    limit: limitClause(single(top.limit), single(top.offset)),
    group: level.aggregate && level.group.length ? ` GROUP BY ${level.group.join(', ')}` : '',
    topQuery: top,
  };
}
