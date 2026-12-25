import { test } from 'node:test';
import assert from 'node:assert/strict';
import { apiImpact } from '../../src/schema/api-impact.js';
import type { Snapshot, Table } from '../../src/schema/catalog.js';

// M6.1: what a schema change does to API clients.
const col = (name: string, type: string, o: Partial<Table['columns'][number]> = {}) => ({
  name,
  type,
  nullable: true,
  default: null,
  identity: null,
  generated: null,
  comment: null,
  ...o,
});
const table = (name: string, columns: Table['columns'], schema = 'public'): Table => ({
  schema,
  name,
  kind: 'table',
  rls: true,
  rls_forced: false,
  comment: null,
  columns,
  constraints: [],
  indexes: [],
  policies: [],
  triggers: [],
  rows: 0,
});
const snap = (o: Partial<Snapshot>): Snapshot => ({
  version: 1,
  server_version: 170000,
  schemas: [],
  extensions: [],
  enums: [],
  sequences: [],
  tables: [],
  views: [],
  functions: [],
  ...o,
});
const fn = (name: string, args: string, returns: string) => ({
  schema: 'public',
  name,
  args,
  kind: 'function' as const,
  returns,
  language: 'sql',
  security_definer: false,
  config: null,
  definition: '',
  comment: null,
});
const levels = (r: ReturnType<typeof apiImpact>) => r.changes.map((c) => `${c.level} ${c.object}`);

test('columns: removed, retyped, newly required, nullable, added', () => {
  const before = snap({
    tables: [
      table('todos', [
        col('id', 'bigint', { nullable: false, identity: 'a' }),
        col('title', 'text', { nullable: false }),
        col('done', 'boolean'),
        col('n', 'integer'),
        col('m', 'integer'),
        col('note', 'text', { nullable: false, default: "''" }),
        col('gone', 'text'),
      ]),
    ],
  });
  const after = snap({
    tables: [
      table('todos', [
        col('id', 'bigint', { nullable: false, identity: 'a' }),
        col('title', 'text'), // now nullable
        col('done', 'text'), // JSON changes from boolean to string
        col('n', 'bigint'), // still an integer in JSON
        col('m', 'integer', { nullable: false }), // writes of null fail
        col('note', 'text', { nullable: false }), // default dropped: now required on insert
        col('owner', 'uuid', { nullable: false }), // new and required
        col('tags', 'text[]'), // new, optional
      ]),
    ],
  });
  const r = apiImpact(before, after);
  assert.deepEqual(levels(r), [
    'breaking todos.done',
    'breaking todos.gone',
    'breaking todos.m',
    'breaking todos.note',
    'breaking todos.owner',
    'types todos.n',
    'types todos.title',
    'addition todos.tags',
  ]);
  assert.equal(r.breaking, 5);
  assert.equal(r.types, 2);
  assert.equal(r.additions, 1);
});

test('tables, views, functions and enums; schemas outside the API are ignored', () => {
  const before = snap({
    tables: [table('a', [col('id', 'int')]), table('internal', [col('id', 'int')], 'private')],
    views: [{ schema: 'public', name: 'v', materialized: false, definition: '', comment: null, columns: ['x', 'y'] }],
    functions: [fn('add', 'a integer, b integer', 'integer'), fn('hello', '', 'text'), fn('old', '', 'void')],
    enums: [{ schema: 'public', name: 'state', values: ['draft', 'published', 'archived'], comment: null }],
  });
  const after = snap({
    tables: [table('b', [col('id', 'int')])],
    views: [{ schema: 'public', name: 'v', materialized: false, definition: '', comment: null, columns: ['x'] }],
    functions: [
      fn('add', 'a integer, b integer, c integer', 'integer'),
      fn('hello', '', 'json'),
      fn('new', '', 'void'),
    ],
    enums: [{ schema: 'public', name: 'state', values: ['draft', 'published', 'review'], comment: null }],
  });
  const r = apiImpact(before, after);
  assert.deepEqual(levels(r), [
    'breaking a',
    'breaking rpc/add(a integer, b integer)',
    'breaking rpc/hello()',
    'breaking rpc/old',
    'breaking type state',
    'breaking v.y',
    'types type state',
    'addition b',
    'addition rpc/add(a integer, b integer, c integer)',
    'addition rpc/new',
  ]);
  // private.internal was dropped too, but it isn't served by the API.
  assert.ok(!r.changes.some((c) => c.object.includes('internal')));
  // With private in the API, it counts.
  assert.ok(apiImpact(before, after, ['public', 'private']).changes.some((c) => c.object === 'private.internal'));
  // Nothing changed, nothing reported.
  assert.deepEqual(apiImpact(before, before), { breaking: 0, types: 0, additions: 0, changes: [] });
});
