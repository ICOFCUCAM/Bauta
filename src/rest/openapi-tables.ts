import type { Deprecation, SchemaCache, Table } from './schema.js';
import { VERSION } from '../version.js';

/**
 * OpenAPI 3.1 for the project's own tables, views and functions (M5.5), generated from the schema
 * cache: GET /rest/v1/ with `Accept: application/openapi+json`, as PostgREST does. Rows are
 * described with JSON Schema types; filters are the PostgREST operators (`?title=eq.Milk`).
 */
type Json = Record<string, unknown>;

const INT = /^(smallint|integer|bigint|int2|int4|int8|oid)$/;
const NUM = /^(real|double precision|float4|float8|numeric|decimal)/;
const FORMATS: [RegExp, string][] = [
  [/^uuid$/, 'uuid'],
  [/^date$/, 'date'],
  [/^timestamp/, 'date-time'],
  [/^time( |$)/, 'time'],
];

/** JSON Schema for a Postgres type as format_type prints it. */
export function pgJsonSchema(pgType: string, enums: Map<string, string[]>): Json {
  if (pgType.endsWith('[]')) return { type: 'array', items: pgJsonSchema(pgType.slice(0, -2), enums) };
  const base = pgType
    .replace(/\([^()]*\)$/, '')
    .replace(/^public\./, '')
    .replace(/^"|"$/g, '');
  if (enums.has(base)) return { type: 'string', enum: enums.get(base) };
  if (INT.test(base)) return { type: 'integer' };
  if (NUM.test(base)) return { type: 'number' };
  if (base === 'boolean' || base === 'bool') return { type: 'boolean' };
  if (base === 'json' || base === 'jsonb') return {};
  const f = FORMATS.find(([re]) => re.test(base));
  return f ? { type: 'string', format: f[1] } : { type: 'string' };
}

const nullable = (s: Json): Json => (!('type' in s) ? s : { ...s, type: [s.type as string, 'null'] });

const FILTER =
  'A filter on the column, written operator.value: eq, neq, gt, gte, lt, lte, like, ilike, in.(a,b), is.null, cs, cd, fts';

function markDeprecated(op: Json, d: Deprecation) {
  op.deprecated = true;
  const when = (x: Date) => x.toISOString().slice(0, 10);
  op.description = `${op.description ? `${op.description as string} ` : ''}Deprecated since ${when(d.since)}${
    d.sunset ? `; removed after ${when(d.sunset)}` : ''
  }${d.link ? ` (${d.link})` : ''}.`;
}

export function tablesOpenApi(schema: SchemaCache, title = 'BautaBase'): Json {
  const tables = [...schema.tables.values()].sort((a, b) => a.name.localeCompare(b.name));
  const column = (t: Table, c: string) => {
    const col = t.columns.get(c)!;
    const s = pgJsonSchema(col.type, schema.enums);
    return col.nullable ? nullable(s) : s;
  };
  const row = (t: Table): Json => ({
    type: 'object',
    required: [...t.columns.values()].filter((c) => !c.nullable).map((c) => c.name),
    properties: Object.fromEntries([...t.columns.keys()].map((c) => [c, column(t, c)])),
  });
  const insert = (t: Table): Json => ({
    type: 'object',
    required: [...t.columns.values()].filter((c) => !c.nullable && !c.hasDefault).map((c) => c.name),
    properties: Object.fromEntries([...t.columns.keys()].map((c) => [c, column(t, c)])),
  });
  const update = (t: Table): Json => ({
    type: 'object',
    properties: Object.fromEntries([...t.columns.keys()].map((c) => [c, column(t, c)])),
  });
  const ref = (name: string) => ({ $ref: `#/components/schemas/${name.replace(/[^A-Za-z0-9._-]/g, '_')}` });
  const filters = (t: Table) =>
    [...t.columns.keys()].map((c) => ({
      name: c,
      in: 'query',
      required: false,
      description: FILTER,
      schema: { type: 'string' },
    }));
  const read = [
    {
      name: 'select',
      in: 'query',
      required: false,
      description: 'Columns to return, and embedded relations',
      schema: { type: 'string' },
    },
    {
      name: 'order',
      in: 'query',
      required: false,
      description: 'column.asc or column.desc, comma separated',
      schema: { type: 'string' },
    },
    { name: 'limit', in: 'query', required: false, schema: { type: 'integer', minimum: 0 } },
    { name: 'offset', in: 'query', required: false, schema: { type: 'integer', minimum: 0 } },
  ];
  const prefer = {
    name: 'Prefer',
    in: 'header',
    required: false,
    description: 'return=representation to get the rows back; count=exact for a total in Content-Range',
    schema: { type: 'string' },
  };
  const rows = (t: Table) => ({
    description: 'Rows',
    content: { 'application/json': { schema: { type: 'array', items: ref(t.name) } } },
  });
  const errors = {
    400: { description: 'Bad request' },
    401: { description: 'Not signed in' },
    403: { description: 'Not allowed' },
  };

  const paths: Json = {};
  for (const t of tables) {
    const tag = t.kind === 'table' ? 'Tables' : 'Views';
    const p: Json = {
      get: {
        tags: [tag],
        summary: `Read ${t.name}`,
        parameters: [...read, ...filters(t), prefer],
        responses: { 200: rows(t), 206: rows(t), ...errors },
      },
    };
    if (t.kind === 'table') {
      const write = (schemaFor: Json) => ({ required: true, content: { 'application/json': { schema: schemaFor } } });
      p.post = {
        tags: [tag],
        summary: `Add rows to ${t.name}`,
        parameters: [
          prefer,
          {
            name: 'on_conflict',
            in: 'query',
            required: false,
            description: 'Upsert on these columns (with Prefer: resolution=merge-duplicates)',
            schema: { type: 'string' },
          },
        ],
        requestBody: write({ oneOf: [insert(t), { type: 'array', items: insert(t) }] }),
        responses: { 201: rows(t), ...errors, 409: { description: 'Conflict' } },
      };
      p.patch = {
        tags: [tag],
        summary: `Change rows of ${t.name} (the filters choose which)`,
        parameters: [...filters(t), prefer],
        requestBody: write(update(t)),
        responses: { 200: rows(t), 204: { description: 'Changed' }, ...errors },
      };
      p.delete = {
        tags: [tag],
        summary: `Delete rows of ${t.name} (the filters choose which)`,
        parameters: [...filters(t), prefer],
        responses: { 200: rows(t), 204: { description: 'Deleted' }, ...errors },
      };
    }
    // A deprecated table or view (D-12): every operation is marked, with the sunset date if any.
    if (t.deprecation) for (const op of Object.values(p) as Json[]) markDeprecated(op, t.deprecation);
    paths[`/${t.name}`] = p;
  }
  for (const f of [...schema.functions.values()].sort((a, b) => a.name.localeCompare(b.name))) {
    const ret = /^(record|SETOF record|void)$/.test(f.returnType)
      ? {}
      : pgJsonSchema(f.returnType.replace(/^SETOF /, ''), schema.enums);
    paths[`/rpc/${f.name}`] = {
      post: {
        tags: ['Functions'],
        summary: `Call ${f.name}`,
        requestBody: {
          required: f.args.length > 0,
          content: {
            'application/json': {
              schema: {
                type: 'object',
                required: f.args.map((a) => a.name),
                properties: Object.fromEntries(f.args.map((a) => [a.name, pgJsonSchema(a.type, schema.enums)])),
              },
            },
          },
        },
        responses: {
          200: {
            description: 'The result',
            content: { 'application/json': { schema: f.returnsSet ? { type: 'array', items: ret } : ret } },
          },
          ...errors,
        },
      },
    };
    if (f.deprecation) markDeprecated((paths[`/rpc/${f.name}`] as Json).post as Json, f.deprecation);
  }
  return {
    openapi: '3.1.0',
    info: {
      title: `${title}: database API`,
      version: VERSION,
      description:
        'The tables, views and functions this project exposes. Row level security decides which rows each caller sees.',
    },
    servers: [{ url: '/rest/v1' }],
    security: [{ apiKey: [] }, { apiKey: [], bearer: [] }],
    tags: [{ name: 'Tables' }, { name: 'Views' }, { name: 'Functions' }],
    paths,
    components: {
      securitySchemes: {
        apiKey: { type: 'apiKey', in: 'header', name: 'apikey', description: 'The anon (publishable) or service key' },
        bearer: { type: 'http', scheme: 'bearer', bearerFormat: 'JWT', description: 'A signed-in user’s access token' },
      },
      schemas: Object.fromEntries(tables.map((t) => [t.name.replace(/[^A-Za-z0-9._-]/g, '_'), row(t)])),
    },
  };
}
