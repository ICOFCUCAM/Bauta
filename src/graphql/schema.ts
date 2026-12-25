import {
  GraphQLBoolean,
  GraphQLEnumType,
  GraphQLError,
  GraphQLFloat,
  GraphQLID,
  GraphQLInputObjectType,
  GraphQLInt,
  GraphQLList,
  GraphQLNonNull,
  GraphQLObjectType,
  GraphQLScalarType,
  GraphQLSchema,
  GraphQLString,
  GraphQLUnionType,
  Kind,
  type GraphQLFieldConfigMap,
  type GraphQLInputFieldConfigMap,
  type GraphQLInputType,
  type GraphQLOutputType,
  type GraphQLResolveInfo,
  type SelectionSetNode,
  type ValidationContext,
  type ASTVisitor,
} from 'graphql';
import type pg from 'pg';
import { ident } from '../db/index.js';
import { insertSql, Params, qualified, updateSet } from '../rest/query.js';
import type { ForeignKey, SchemaCache, Table } from '../rest/schema.js';

/**
 * The GraphQL API (design 10), generated from the exposed schema and shaped like pg_graphql (the
 * GraphQL API Supabase uses), so Supabase apps' queries work unchanged:
 *
 *   query { todosCollection(filter: { done: { eq: false } }, orderBy: [{ id: DescNullsLast }], first: 10) {
 *             totalCount edges { cursor node { id title owner { email } } } pageInfo { hasNextPage endCursor } } }
 *   mutation { insertIntotodosCollection(objects: [{ title: "x" }]) { affectedCount records { id } } }
 *
 * Every field resolves to SQL built from identifiers checked against the schema cache, and the
 * whole request runs in one transaction as the caller's role, so row level security applies to
 * every table it touches. A mutation that fails (or affects more rows than atMost) rolls back.
 */

export interface GqlContext {
  client: pg.PoolClient;
  /** Batches to-one lookups: key -> pending row. */
  batches: Map<string, Batch>;
  /** Batches to-many relations (M6.5): one query per relation and arguments, not per parent row. */
  manyBatches?: Map<string, ManyBatch>;
}

interface ManyBatch {
  keys: Map<string, unknown>;
  rows?: Promise<Map<string, Record<string, unknown>[]>>;
  counts?: Promise<Map<string, number>>;
}

interface Batch {
  table: Table;
  column: string;
  keys: Set<string>;
  result?: Promise<Map<string, Record<string, unknown>>>;
}

const MAX_ROWS = 1000;
const DEFAULT_ROWS = 30;
const MAX_DEPTH = 12;

// ------------------------------------------------------------------ scalars

const passthrough = (name: string, description: string) =>
  new GraphQLScalarType({
    name,
    description,
    serialize: (v) =>
      v instanceof Date ? v.toISOString() : typeof v === 'object' && v !== null ? JSON.stringify(v) : String(v),
    parseValue: (v) => v,
    parseLiteral: (ast) =>
      ast.kind === Kind.STRING || ast.kind === Kind.INT || ast.kind === Kind.FLOAT ? ast.value : null,
  });
const BigInt = passthrough('BigInt', 'A 64-bit integer, as a string (JSON numbers lose precision past 2^53)');
const BigFloat = passthrough('BigFloat', 'An arbitrary-precision decimal (numeric), as a string');
const UUID = passthrough('UUID', 'A UUID');
const DateScalar = passthrough('Date', 'A date (YYYY-MM-DD)');
const Datetime = passthrough('Datetime', 'A timestamp, ISO 8601');
const Time = passthrough('Time', 'A time of day');
const JSONScalar = passthrough('JSON', 'A JSON value, serialised as a string');
const Opaque = passthrough('Opaque', 'A value of a type GraphQL has no scalar for, as its text form');
const Cursor = passthrough('Cursor', 'An opaque pagination cursor');

const enc = (n: number) => Buffer.from(`o:${n}`).toString('base64url');
const dec = (c: unknown) => {
  const m = /^o:(\d+)$/.exec(Buffer.from(String(c), 'base64url').toString());
  if (!m) throw new GraphQLError('Invalid cursor');
  return Number(m[1]);
};

const NAME = /^[_A-Za-z][_0-9A-Za-z]*$/;
const valid = (n: string) => NAME.test(n) && !n.startsWith('__');

type Kindish =
  | 'int'
  | 'bigint'
  | 'float'
  | 'numeric'
  | 'text'
  | 'bool'
  | 'uuid'
  | 'date'
  | 'datetime'
  | 'time'
  | 'json'
  | 'enum'
  | 'other';

function kindOf(type: string, enums: Map<string, string[]>): { kind: Kindish; array: boolean; enumName?: string } {
  const array = type.endsWith('[]');
  const base = type.replace(/\[\]$/, '').replace(/^"|"$/g, '');
  const bare = base.replace(/^\w+\./, '');
  if (enums.has(bare)) return { kind: 'enum', array, enumName: bare };
  if (/^(smallint|integer)$/.test(base)) return { kind: 'int', array };
  if (base === 'bigint') return { kind: 'bigint', array };
  if (/^(real|double precision)$/.test(base)) return { kind: 'float', array };
  if (/^numeric/.test(base)) return { kind: 'numeric', array };
  if (/^(text|character varying|character|citext|name)/.test(base)) return { kind: 'text', array };
  if (base === 'boolean') return { kind: 'bool', array };
  if (base === 'uuid') return { kind: 'uuid', array };
  if (base === 'date') return { kind: 'date', array };
  if (/^timestamp/.test(base)) return { kind: 'datetime', array };
  if (/^time/.test(base)) return { kind: 'time', array };
  if (/^jsonb?$/.test(base)) return { kind: 'json', array };
  return { kind: 'other', array };
}

/** How a column is selected, so values come back in a JSON-safe form. */
function selectExpr(alias: string | null, col: string, type: string, enums: Map<string, string[]>) {
  const k = kindOf(type, enums);
  const ref = `${alias ? `${alias}.` : ''}${ident(col)}`;
  const as = ` AS ${ident(col)}`;
  if (k.array) return `${ref}${as}`;
  if (k.kind === 'bigint' || k.kind === 'numeric' || k.kind === 'json') return `${ref}::text${as}`;
  if (k.kind === 'date' || k.kind === 'datetime' || k.kind === 'time') return `to_json(${ref}) #>> '{}'${as}`;
  if (k.kind === 'other') return `${ref}::text${as}`;
  return `${ref}${as}`;
}

const selectList = (t: Table, alias: string | null, enums: Map<string, string[]>) =>
  [...t.columns.values()].map((c) => selectExpr(alias, c.name, c.type, enums)).join(', ');

// ------------------------------------------------------------------ the schema

export function buildGraphqlSchema(cache: SchemaCache): GraphQLSchema {
  const enums = cache.enums;
  const tables = [...cache.tables.values()].filter((t) => valid(t.name) && t.columns.size > 0);
  const byName = new Map(tables.map((t) => [t.name, t]));
  const fks = cache.foreignKeys.filter((f) => byName.has(f.table) && byName.has(f.refTable));

  const gqlEnums = new Map<string, GraphQLEnumType>();
  for (const [name, labels] of enums)
    if (valid(name) && labels.every(valid))
      gqlEnums.set(
        name,
        new GraphQLEnumType({ name, values: Object.fromEntries(labels.map((l) => [l, { value: l }])) }),
      );

  const scalarFor = (type: string): GraphQLOutputType & GraphQLInputType => {
    const k = kindOf(type, enums);
    const base: GraphQLOutputType & GraphQLInputType =
      k.kind === 'enum'
        ? (gqlEnums.get(k.enumName!) ?? GraphQLString)
        : {
            int: GraphQLInt,
            bigint: BigInt,
            float: GraphQLFloat,
            numeric: BigFloat,
            text: GraphQLString,
            bool: GraphQLBoolean,
            uuid: UUID,
            date: DateScalar,
            datetime: Datetime,
            time: Time,
            json: JSONScalar,
            enum: GraphQLString,
            other: Opaque,
          }[k.kind];
    return k.array ? new GraphQLList(base) : base;
  };

  // Comparison filters, one input type per scalar.
  const filterTypes = new Map<string, GraphQLInputObjectType>();
  const FilterIs = new GraphQLEnumType({
    name: 'FilterIs',
    values: { NULL: { value: 'NULL' }, NOT_NULL: { value: 'NOT_NULL' } },
  });
  const filterFor = (type: string): GraphQLInputObjectType | undefined => {
    const k = kindOf(type, enums);
    if (k.array || k.kind === 'json' || k.kind === 'other') return undefined;
    const scalar = scalarFor(type);
    const name = `${(scalar as { name: string }).name}Filter`;
    if (!filterTypes.has(name)) {
      const fields: GraphQLInputFieldConfigMap = {
        eq: { type: scalar },
        neq: { type: scalar },
        in: { type: new GraphQLList(new GraphQLNonNull(scalar)) },
        is: { type: FilterIs },
      };
      if (k.kind !== 'bool' && k.kind !== 'enum' && k.kind !== 'uuid')
        Object.assign(fields, {
          gt: { type: scalar },
          gte: { type: scalar },
          lt: { type: scalar },
          lte: { type: scalar },
        });
      if (k.kind === 'text')
        Object.assign(fields, { like: { type: scalar }, ilike: { type: scalar }, startsWith: { type: scalar } });
      filterTypes.set(
        name,
        new GraphQLInputObjectType({ name, description: `Compare a ${(scalar as { name: string }).name}`, fields }),
      );
    }
    return filterTypes.get(name);
  };

  const OrderByDirection = new GraphQLEnumType({
    name: 'OrderByDirection',
    values: {
      AscNullsFirst: { value: 'ASC NULLS FIRST' },
      AscNullsLast: { value: 'ASC NULLS LAST' },
      DescNullsFirst: { value: 'DESC NULLS FIRST' },
      DescNullsLast: { value: 'DESC NULLS LAST' },
    },
  });
  const PageInfo = new GraphQLObjectType({
    name: 'PageInfo',
    fields: {
      hasNextPage: { type: new GraphQLNonNull(GraphQLBoolean) },
      hasPreviousPage: { type: new GraphQLNonNull(GraphQLBoolean) },
      startCursor: { type: GraphQLString },
      endCursor: { type: GraphQLString },
    },
  });

  // Relationship field names, decided once so they never collide with columns or each other.
  const toOne = new Map<string, { field: string; fk: ForeignKey }[]>();
  const toMany = new Map<string, { field: string; fk: ForeignKey }[]>();
  for (const t of tables) {
    const used = new Set([...t.columns.keys(), 'nodeId', '__typename']);
    const ones = fks
      .filter((f) => f.table === t.name)
      .map((fk) => {
        let field = fk.refTable;
        if (used.has(field) || !valid(field)) field = `${fk.refTable}_by_${fk.columns.join('_')}`;
        used.add(field);
        return { field, fk };
      });
    const manys = fks
      .filter((f) => f.refTable === t.name)
      .map((fk) => {
        let field = `${fk.table}Collection`;
        if (used.has(field)) field = `${fk.table}_by_${fk.columns.join('_')}Collection`;
        used.add(field);
        return { field, fk };
      });
    toOne.set(
      t.name,
      ones.filter((x) => valid(x.field)),
    );
    toMany.set(
      t.name,
      manys.filter((x) => valid(x.field)),
    );
  }

  const nodeTypes = new Map<string, GraphQLObjectType>();
  const filterInputs = new Map<string, GraphQLInputObjectType>();
  const orderInputs = new Map<string, GraphQLInputObjectType>();
  const connections = new Map<string, GraphQLObjectType>();

  const filterInput = (t: Table): GraphQLInputObjectType => {
    if (!filterInputs.has(t.name)) {
      const self: GraphQLInputObjectType = new GraphQLInputObjectType({
        name: `${t.name}Filter`,
        fields: () => {
          const f: GraphQLInputFieldConfigMap = {};
          for (const c of t.columns.values()) {
            const ft = valid(c.name) ? filterFor(c.type) : undefined;
            if (ft) f[c.name] = { type: ft };
          }
          f.and = { type: new GraphQLList(new GraphQLNonNull(self)) };
          f.or = { type: new GraphQLList(new GraphQLNonNull(self)) };
          f.not = { type: self };
          return f;
        },
      });
      filterInputs.set(t.name, self);
    }
    return filterInputs.get(t.name)!;
  };

  const orderInput = (t: Table): GraphQLInputObjectType => {
    if (!orderInputs.has(t.name))
      orderInputs.set(
        t.name,
        new GraphQLInputObjectType({
          name: `${t.name}OrderBy`,
          fields: () =>
            Object.fromEntries(
              [...t.columns.values()]
                .filter((c) => valid(c.name) && !kindOf(c.type, enums).array && kindOf(c.type, enums).kind !== 'json')
                .map((c) => [c.name, { type: OrderByDirection }]),
            ),
        }),
      );
    return orderInputs.get(t.name)!;
  };

  const collectionArgs = (t: Table) => ({
    first: { type: GraphQLInt, description: `How many rows (default ${DEFAULT_ROWS}, at most ${MAX_ROWS})` },
    after: { type: Cursor },
    offset: { type: GraphQLInt },
    filter: { type: filterInput(t) },
    orderBy: { type: new GraphQLList(new GraphQLNonNull(orderInput(t))) },
  });

  const nodeType = (t: Table): GraphQLObjectType => {
    if (!nodeTypes.has(t.name))
      nodeTypes.set(
        t.name,
        new GraphQLObjectType({
          name: t.name,
          fields: () => {
            const f: GraphQLFieldConfigMap<Record<string, unknown>, GqlContext> = {};
            if (t.primaryKey.length)
              f.nodeId = {
                type: new GraphQLNonNull(GraphQLID),
                description: 'A global id for this row (for node(nodeId:))',
                resolve: (row) =>
                  Buffer.from(JSON.stringify([t.schema, t.name, ...t.primaryKey.map((k) => row[k])])).toString(
                    'base64url',
                  ),
              };
            for (const c of t.columns.values()) {
              if (!valid(c.name)) continue;
              const type = scalarFor(c.type);
              f[c.name] = { type: c.nullable ? type : new GraphQLNonNull(type) };
            }
            for (const { field, fk } of toOne.get(t.name) ?? []) {
              const ref = byName.get(fk.refTable)!;
              // Always nullable, even for a NOT NULL foreign key: row-level security can hide the
              // referenced row from this caller, and one hidden parent must not fail the whole query.
              f[field] = {
                type: nodeType(ref),
                resolve: (row, _a, ctx) => lookupOne(ctx, ref, fk, row),
              };
            }
            for (const { field, fk } of toMany.get(t.name) ?? []) {
              const child = byName.get(fk.table)!;
              f[field] = {
                type: connection(child),
                args: collectionArgs(child),
                resolve: (row, args, ctx, info) => {
                  if (fk.columns.length === 1) return readMany(ctx, child, fk, row, args, info);
                  const p = new Params();
                  const join = fk.columns.map((col, i) => `t0.${ident(col)} = ${p.add(row[fk.refColumns[i]])}`);
                  return readCollection(ctx, child, args, info, p, join);
                },
              };
            }
            return f;
          },
        }),
      );
    return nodeTypes.get(t.name)!;
  };

  const connection = (t: Table): GraphQLObjectType => {
    if (!connections.has(t.name)) {
      const Edge = new GraphQLObjectType({
        name: `${t.name}Edge`,
        fields: () => ({
          cursor: { type: new GraphQLNonNull(GraphQLString) },
          node: { type: new GraphQLNonNull(nodeType(t)) },
        }),
      });
      connections.set(
        t.name,
        new GraphQLObjectType({
          name: `${t.name}Connection`,
          fields: () => ({
            edges: { type: new GraphQLNonNull(new GraphQLList(new GraphQLNonNull(Edge))) },
            pageInfo: { type: new GraphQLNonNull(PageInfo) },
            totalCount: {
              type: GraphQLInt,
              resolve: (conn: { total?: () => Promise<number> }) => conn.total?.(),
            },
          }),
        }),
      );
    }
    return connections.get(t.name)!;
  };

  // ------------------------------------------------------------------ SQL

  function where(t: Table, filter: Record<string, unknown> | undefined, p: Params, alias = 't0', depth = 0): string[] {
    if (!filter) return [];
    if (depth > 8) throw new GraphQLError('Filter nested too deeply');
    const out: string[] = [];
    for (const [key, value] of Object.entries(filter)) {
      if (value === undefined || value === null) continue;
      if (key === 'and' || key === 'or') {
        const parts = (value as Record<string, unknown>[])
          .map((v) => where(t, v, p, alias, depth + 1))
          .map((c) => (c.length ? `(${c.join(' AND ')})` : 'true'));
        if (parts.length) out.push(`(${parts.join(key === 'and' ? ' AND ' : ' OR ')})`);
        continue;
      }
      if (key === 'not') {
        const c = where(t, value as Record<string, unknown>, p, alias, depth + 1);
        if (c.length) out.push(`NOT (${c.join(' AND ')})`);
        continue;
      }
      if (!t.columns.has(key)) throw new GraphQLError(`Unknown column ${key}`);
      const col = `${alias}.${ident(key)}`;
      for (const [op, v] of Object.entries(value as Record<string, unknown>)) {
        if (v === undefined) continue;
        switch (op) {
          case 'eq':
          case 'neq':
          case 'gt':
          case 'gte':
          case 'lt':
          case 'lte': {
            const sym = { eq: '=', neq: '<>', gt: '>', gte: '>=', lt: '<', lte: '<=' }[op];
            out.push(
              v === null ? (op === 'eq' ? `${col} IS NULL` : `${col} IS NOT NULL`) : `${col} ${sym} ${p.add(v)}`,
            );
            break;
          }
          case 'in':
            out.push(`${col} = ANY(${p.add(v)})`);
            break;
          case 'is':
            out.push(`${col} IS ${v === 'NULL' ? '' : 'NOT '}NULL`);
            break;
          case 'like':
          case 'ilike':
            out.push(`${col} ${op === 'like' ? 'LIKE' : 'ILIKE'} ${p.add(v)}`);
            break;
          case 'startsWith':
            out.push(`${col} LIKE ${p.add(`${String(v).replace(/[\\%_]/g, (m) => `\\${m}`)}%`)}`);
            break;
          default:
            throw new GraphQLError(`Unknown filter ${op}`);
        }
      }
    }
    return out;
  }

  function orderBy(t: Table, order: Record<string, string>[] | undefined): string {
    const parts: string[] = [];
    for (const o of order ?? [])
      for (const [col, dir] of Object.entries(o)) {
        if (!t.columns.has(col)) throw new GraphQLError(`Unknown column ${col}`);
        parts.push(`t0.${ident(col)} ${dir}`); // dir is one of the enum's four fixed values
      }
    // A stable order, so pages don't overlap.
    for (const k of t.primaryKey)
      if (!parts.some((x) => x.startsWith(`t0.${ident(k)} `))) parts.push(`t0.${ident(k)} ASC`);
    return parts.length ? ` ORDER BY ${parts.join(', ')}` : '';
  }

  const wants = (info: GraphQLResolveInfo, name: string) => info.fieldNodes.some((n) => hasField(n.selectionSet, name));

  async function readCollection(
    ctx: GqlContext,
    t: Table,
    args: {
      first?: number | null;
      after?: string | null;
      offset?: number | null;
      filter?: Record<string, unknown>;
      orderBy?: Record<string, string>[];
    },
    info: GraphQLResolveInfo,
    p = new Params(),
    extra: string[] = [],
  ) {
    const first = args.first ?? DEFAULT_ROWS;
    if (first < 0 || first > MAX_ROWS) throw new GraphQLError(`first must be from 0 to ${MAX_ROWS}`);
    const offset = args.after ? dec(args.after) + 1 : (args.offset ?? 0);
    if (offset < 0) throw new GraphQLError('offset must not be negative');
    const conds = [...extra, ...where(t, args.filter, p)];
    const w = conds.length ? ` WHERE ${conds.join(' AND ')}` : '';
    const sql = `SELECT ${selectList(t, 't0', enums)} FROM ${qualified(t)} AS t0${w}${orderBy(t, args.orderBy)} LIMIT ${first + 1} OFFSET ${offset}`;
    const rows = (await ctx.client.query(sql, p.values)).rows as Record<string, unknown>[];
    const page = rows.slice(0, first);
    const countSql = `SELECT count(*)::int AS n FROM ${qualified(t)} AS t0${w}`;
    return {
      edges: page.map((node, i) => ({ cursor: enc(offset + i), node })),
      pageInfo: {
        hasNextPage: rows.length > first,
        hasPreviousPage: offset > 0,
        startCursor: page.length ? enc(offset) : null,
        endCursor: page.length ? enc(offset + page.length - 1) : null,
      },
      total: wants(info, 'totalCount')
        ? async () => (await ctx.client.query(countSql, p.values)).rows[0].n as number
        : undefined,
    };
  }

  /**
   * A to-many relation over a single-column foreign key, batched (M6.5): the parents that ask for
   * it with the same arguments in one tick share one query, which pages each parent's rows with
   * row_number() over the same order and filters as readCollection; totalCount is one grouped count.
   */
  async function readMany(
    ctx: GqlContext,
    t: Table,
    fk: ForeignKey,
    parent: Record<string, unknown>,
    args: Parameters<typeof readCollection>[2],
    info: GraphQLResolveInfo,
  ) {
    const first = args.first ?? DEFAULT_ROWS;
    if (first < 0 || first > MAX_ROWS) throw new GraphQLError(`first must be from 0 to ${MAX_ROWS}`);
    const offset = args.after ? dec(args.after) + 1 : (args.offset ?? 0);
    if (offset < 0) throw new GraphQLError('offset must not be negative');
    const value = parent[fk.refColumns[0]];
    const empty = {
      edges: [],
      pageInfo: { hasNextPage: false, hasPreviousPage: offset > 0, startCursor: null, endCursor: null },
    };
    if (value === null || value === undefined) return { ...empty, total: async () => 0 };
    const col = fk.columns[0];
    const type = t.columns.get(col)?.type;
    if (!type) throw new GraphQLError(`Unknown column ${col}`);
    ctx.manyBatches ??= new Map();
    const bkey = JSON.stringify([t.schema, t.name, col, first, offset, args.filter ?? null, args.orderBy ?? null]);
    let b = ctx.manyBatches.get(bkey);
    if (!b || b.rows) {
      b = { keys: new Map() };
      ctx.manyBatches.set(bkey, b);
    }
    const key = String(value);
    b.keys.set(key, value);
    const batch = b;
    // Collect the parents resolved in this tick, then load their rows in one query.
    await new Promise((r) => setImmediate(r));
    const scope = (p: Params) => {
      // The column's own type (from the catalog), so an index on it can be used.
      const conds = [
        `t0.${ident(col)} = ANY(${p.add([...batch.keys.values()])}::${type}[])`,
        ...where(t, args.filter, p),
      ];
      return ` WHERE ${conds.join(' AND ')}`;
    };
    batch.rows ??= (async () => {
      const p = new Params();
      const w = scope(p);
      const sql = `SELECT * FROM (
          SELECT ${selectList(t, 't0', enums)}, t0.${ident(col)}::text AS "__key",
                 row_number() OVER (PARTITION BY t0.${ident(col)}${orderBy(t, args.orderBy)}) - 1 AS "__rn"
            FROM ${qualified(t)} AS t0${w}) AS ranked
        WHERE "__rn" >= ${offset} AND "__rn" < ${offset + first + 1}
        ORDER BY "__key", "__rn"`;
      const out = new Map<string, Record<string, unknown>[]>();
      for (const r of (await ctx.client.query(sql, p.values)).rows as Record<string, unknown>[]) {
        const k = r.__key as string;
        if (!out.has(k)) out.set(k, []);
        out.get(k)!.push(r);
      }
      return out;
    })();
    const rows = (await batch.rows).get(key) ?? [];
    const page = rows.slice(0, first);
    return {
      edges: page.map((node, i) => ({ cursor: enc(offset + i), node })),
      pageInfo: {
        hasNextPage: rows.length > first,
        hasPreviousPage: offset > 0,
        startCursor: page.length ? enc(offset) : null,
        endCursor: page.length ? enc(offset + page.length - 1) : null,
      },
      total: wants(info, 'totalCount')
        ? async () => {
            batch.counts ??= (async () => {
              const p = new Params();
              const r = await ctx.client.query(
                `SELECT t0.${ident(col)}::text AS k, count(*)::int AS n FROM ${qualified(t)} AS t0${scope(p)} GROUP BY 1`,
                p.values,
              );
              return new Map(r.rows.map((x) => [x.k as string, x.n as number]));
            })();
            return (await batch.counts).get(key) ?? 0;
          }
        : undefined,
    };
  }

  /** A to-one relation: batched by the referenced column when it is a single column. */
  async function lookupOne(ctx: GqlContext, ref: Table, fk: ForeignKey, row: Record<string, unknown>) {
    if (fk.columns.some((c) => row[c] === null || row[c] === undefined)) return null;
    if (fk.columns.length > 1) {
      const p = new Params();
      const conds = fk.refColumns.map((c, i) => `t0.${ident(c)} = ${p.add(row[fk.columns[i]])}`);
      const r = await ctx.client.query(
        `SELECT ${selectList(ref, 't0', enums)} FROM ${qualified(ref)} AS t0 WHERE ${conds.join(' AND ')} LIMIT 1`,
        p.values,
      );
      return r.rows[0] ?? null;
    }
    const col = fk.refColumns[0];
    const bkey = `${ref.schema}.${ref.name}.${col}`;
    let b = ctx.batches.get(bkey);
    if (!b || b.result) {
      b = { table: ref, column: col, keys: new Set() };
      ctx.batches.set(bkey, b);
    }
    const key = String(row[fk.columns[0]]);
    b.keys.add(key);
    const batch = b;
    // Collect the keys requested in this tick, then load them in one query.
    await new Promise((r) => setImmediate(r));
    batch.result ??= (async () => {
      const r = await ctx.client.query(
        `SELECT ${selectList(ref, 't0', enums)}, t0.${ident(col)}::text AS "__key" FROM ${qualified(ref)} AS t0 WHERE t0.${ident(col)}::text = ANY($1)`,
        [[...batch.keys]],
      );
      return new Map(r.rows.map((x) => [x.__key as string, x as Record<string, unknown>]));
    })();
    return (await batch.result).get(key) ?? null;
  }

  // ------------------------------------------------------------------ query and mutation roots

  const query: GraphQLFieldConfigMap<unknown, GqlContext> = {};
  const mutation: GraphQLFieldConfigMap<unknown, GqlContext> = {};
  for (const t of tables) {
    query[`${t.name}Collection`] = {
      type: connection(t),
      args: collectionArgs(t),
      resolve: (_root, args, ctx, info) => readCollection(ctx, t, args, info),
    };
    if (t.kind !== 'table') continue;
    const returning = selectList(t, null, enums);
    const Insert = new GraphQLInputObjectType({
      name: `${t.name}InsertInput`,
      fields: () =>
        Object.fromEntries(
          [...t.columns.values()]
            .filter((c) => valid(c.name))
            .map((c) => [c.name, { type: scalarFor(c.type) as GraphQLInputType }]),
        ),
    });
    const Update = new GraphQLInputObjectType({
      name: `${t.name}UpdateInput`,
      fields: () =>
        Object.fromEntries(
          [...t.columns.values()]
            .filter((c) => valid(c.name))
            .map((c) => [c.name, { type: scalarFor(c.type) as GraphQLInputType }]),
        ),
    });
    const response = (verb: string) =>
      new GraphQLObjectType({
        name: `${t.name}${verb}Response`,
        fields: () => ({
          affectedCount: { type: new GraphQLNonNull(GraphQLInt) },
          records: { type: new GraphQLNonNull(new GraphQLList(new GraphQLNonNull(nodeType(t)))) },
        }),
      });
    mutation[`insertInto${t.name}Collection`] = {
      type: response('Insert'),
      args: { objects: { type: new GraphQLNonNull(new GraphQLList(new GraphQLNonNull(Insert))) } },
      resolve: async (_r, args: { objects: Record<string, unknown>[] }, ctx) => {
        if (!args.objects.length) throw new GraphQLError('objects must not be empty');
        if (args.objects.length > MAX_ROWS) throw new GraphQLError(`At most ${MAX_ROWS} objects`);
        const p = new Params();
        const r = await ctx.client.query(insertSql(t, args.objects.map(plain), p, { returning }), p.values);
        return { affectedCount: r.rowCount ?? 0, records: r.rows };
      },
    };
    mutation[`update${t.name}Collection`] = {
      type: response('Update'),
      args: {
        set: { type: new GraphQLNonNull(Update) },
        filter: { type: filterInput(t) },
        atMost: { type: new GraphQLNonNull(GraphQLInt), defaultValue: 1 },
      },
      resolve: async (
        _r,
        args: { set: Record<string, unknown>; filter?: Record<string, unknown>; atMost: number },
        ctx,
      ) => {
        const p = new Params();
        const conds = where(t, args.filter, p, ident(t.name));
        const sql = `UPDATE ${qualified(t)} SET ${updateSet(t, plain(args.set), p)}${conds.length ? ` WHERE ${conds.join(' AND ')}` : ''} RETURNING ${returning}`;
        const r = await ctx.client.query(sql, p.values);
        if ((r.rowCount ?? 0) > args.atMost)
          throw new GraphQLError(
            `update affected ${r.rowCount} rows, more than atMost (${args.atMost}); nothing was changed`,
          );
        return { affectedCount: r.rowCount ?? 0, records: r.rows };
      },
    };
    mutation[`deleteFrom${t.name}Collection`] = {
      type: response('Delete'),
      args: { filter: { type: filterInput(t) }, atMost: { type: new GraphQLNonNull(GraphQLInt), defaultValue: 1 } },
      resolve: async (_r, args: { filter?: Record<string, unknown>; atMost: number }, ctx) => {
        const p = new Params();
        const conds = where(t, args.filter, p, ident(t.name));
        const r = await ctx.client.query(
          `DELETE FROM ${qualified(t)}${conds.length ? ` WHERE ${conds.join(' AND ')}` : ''} RETURNING ${returning}`,
          p.values,
        );
        if ((r.rowCount ?? 0) > args.atMost)
          throw new GraphQLError(
            `delete affected ${r.rowCount} rows, more than atMost (${args.atMost}); nothing was changed`,
          );
        return { affectedCount: r.rowCount ?? 0, records: r.rows };
      },
    };
  }

  // node(nodeId:): any row with a primary key, by its global id.
  const withPk = tables.filter((t) => t.primaryKey.length);
  if (withPk.length) {
    const Node = new GraphQLUnionType({
      name: 'Node',
      types: () => withPk.map((t) => nodeType(t)),
      resolveType: (row: { __table?: string }) => row.__table,
    });
    query.node = {
      type: Node,
      args: { nodeId: { type: new GraphQLNonNull(GraphQLID) } },
      resolve: async (_r, args: { nodeId: string }, ctx) => {
        let parts: unknown[];
        try {
          parts = JSON.parse(Buffer.from(args.nodeId, 'base64url').toString());
        } catch {
          throw new GraphQLError('Invalid nodeId');
        }
        const t = withPk.find((x) => x.schema === parts[0] && x.name === parts[1]);
        if (!t || parts.length !== 2 + t.primaryKey.length) throw new GraphQLError('Invalid nodeId');
        const p = new Params();
        const conds = t.primaryKey.map((k, i) => `t0.${ident(k)} = ${p.add(parts[2 + i])}`);
        const r = await ctx.client.query(
          `SELECT ${selectList(t, 't0', enums)} FROM ${qualified(t)} AS t0 WHERE ${conds.join(' AND ')}`,
          p.values,
        );
        return r.rows[0] ? { ...r.rows[0], __table: t.name } : null;
      },
    };
  }

  return new GraphQLSchema({
    query: new GraphQLObjectType({
      name: 'Query',
      fields: Object.keys(query).length
        ? query
        : { _empty: { type: GraphQLString, description: 'No tables are exposed yet', resolve: () => null } },
    }),
    ...(Object.keys(mutation).length
      ? { mutation: new GraphQLObjectType({ name: 'Mutation', fields: mutation }) }
      : {}),
  });
}

/** GraphQL input objects are null-prototype objects; the SQL builders expect plain ones. */
const plain = (o: Record<string, unknown>) => ({ ...o });

function hasField(set: SelectionSetNode | undefined, name: string): boolean {
  if (!set) return false;
  return set.selections.some((s) =>
    s.kind === Kind.FIELD
      ? s.name.value === name
      : s.kind === Kind.INLINE_FRAGMENT
        ? hasField(s.selectionSet, name)
        : true,
  );
}

/** Refuse queries nested deeper than MAX_DEPTH (a cheap guard against expensive queries). */
export function depthLimit(context: ValidationContext): ASTVisitor {
  let depth = 0;
  return {
    Field: {
      enter() {
        depth++;
        if (depth > MAX_DEPTH) context.reportError(new GraphQLError(`Queries may nest at most ${MAX_DEPTH} levels`));
      },
      leave() {
        depth--;
      },
    },
  };
}
