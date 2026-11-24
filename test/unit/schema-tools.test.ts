import { test } from 'node:test';
import assert from 'node:assert/strict';
import { checkStatements, needsNoTransaction, splitStatements, stripComments } from '../../src/schema/risk.js';
import { diff, overallRisk, toMigration } from '../../src/schema/diff.js';
import { toDbml, toMarkdown, toMermaid } from '../../src/schema/export.js';
import { planInsights } from '../../src/schema/routes.js';
import type { Snapshot, Table } from '../../src/schema/catalog.js';

/** Design 08: statement splitting, risk checks, diff and documentation export (no database). */

test('splitStatements respects quotes, dollar quotes and nested comments', () => {
  const sql = `select 'a;b'; select "x;y" from t; -- one; two
create function f() returns int language sql as $$ select 1; $$;
/* outer /* inner; */ still; */ select $tag$ ; $tag$;select 2`;
  const parts = splitStatements(sql);
  assert.equal(parts.length, 5);
  assert.match(parts[0], /'a;b'/);
  assert.match(parts[2], /\$\$ select 1; \$\$/);
  assert.match(parts[3], /\$tag\$ ; \$tag\$/);
  assert.equal(stripComments(parts[4]).trim(), 'select 2');
  assert.deepEqual(splitStatements('  ;; \n'), []);
});

test('checkStatements flags destructive and locking statements', () => {
  const by = (sql: string) => checkStatements(sql)[0];
  assert.equal(by('delete from orders').risk, 'danger');
  assert.equal(by('delete from orders where id = 1').risk, 'safe');
  assert.equal(by('update t set a = 1').risk, 'danger');
  assert.equal(by('truncate t').risk, 'danger');
  assert.equal(by('drop table t').risk, 'danger');
  assert.equal(by('alter table t drop column c').risk, 'danger');
  assert.equal(by('alter table t disable row level security').risk, 'danger');
  assert.equal(by('create index i on t (a)').risk, 'caution');
  assert.equal(by('create index concurrently i on t (a)').risk, 'safe');
  assert.equal(by('alter table t alter column a type bigint').risk, 'caution');
  assert.equal(by('grant select on t to anon').risk, 'caution');
  assert.equal(by(`create function f() returns void language sql security definer as $$ select 1 $$`).risk, 'danger');
  assert.equal(
    by(`create function f() returns void language sql security definer set search_path = '' as $$ select 1 $$`).risk,
    'safe',
  );
  assert.equal(by('alter table t add constraint f foreign key (a) references u (id)').risk, 'caution');
  assert.equal(by('alter table t add constraint f foreign key (a) references u (id) not valid').risk, 'safe');
  assert.equal(by('create table t (id int)').kind, 'CREATE TABLE');
  assert.equal(by('create or replace view v as select 1').kind, 'CREATE VIEW');
  assert.equal(by('create unique index i on t (a)').kind, 'CREATE INDEX');
  // A comment mentioning a dangerous word changes nothing.
  assert.equal(by('-- drop table t\nselect 1').risk, 'safe');
  assert.ok(needsNoTransaction('select 1; create index concurrently i on t (a);'));
  assert.ok(!needsNoTransaction('create index i on t (a)'));
});

const col = (name: string, type: string, extra: Partial<Table['columns'][number]> = {}) => ({
  name,
  type,
  nullable: true,
  default: null,
  identity: null,
  generated: null,
  comment: null,
  ...extra,
});

const table = (name: string, columns: Table['columns'], extra: Partial<Table> = {}): Table => ({
  schema: 'public',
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
  ...extra,
});

const snap = (tables: Table[], extra: Partial<Snapshot> = {}): Snapshot => ({
  version: 1,
  server_version: 160000,
  schemas: [],
  extensions: [],
  enums: [],
  sequences: [],
  tables,
  views: [],
  functions: [],
  ...extra,
});

const authors = table(
  'authors',
  [
    col('id', 'bigint', { nullable: false, identity: 'a' }),
    col('name', 'text', { nullable: false, comment: 'Pen name' }),
  ],
  {
    comment: 'People who write',
    constraints: [{ name: 'authors_pkey', type: 'p', definition: 'PRIMARY KEY (id)', columns: ['id'] }],
  },
);
const posts = table(
  'posts',
  [col('id', 'bigint', { nullable: false }), col('author_id', 'bigint'), col('title', 'text')],
  {
    rls: false,
    constraints: [
      { name: 'posts_pkey', type: 'p', definition: 'PRIMARY KEY (id)', columns: ['id'] },
      {
        name: 'posts_author_id_fkey',
        type: 'f',
        definition: 'FOREIGN KEY (author_id) REFERENCES public.authors(id)',
        columns: ['author_id'],
        references: { table: 'public.authors', columns: ['id'] },
      },
    ],
  },
);

test('diff orders changes, rates their risk and writes a reversible migration', () => {
  const empty = snap([]);
  const full = snap([authors, posts]);
  const changes = diff(empty, full);
  const sql = changes
    .map((c) => c.sql)
    .join('\n')
    .replace(/"/g, '');
  // Tables before the foreign key that joins them.
  assert.ok(sql.indexOf('CREATE TABLE public.authors') < sql.indexOf('FOREIGN KEY'));
  assert.ok(sql.indexOf('CREATE TABLE public.posts') < sql.indexOf('FOREIGN KEY'));
  assert.match(sql, /COMMENT ON TABLE public\.authors IS 'People who write'/);
  assert.match(sql, /COMMENT ON COLUMN public\.authors\.name IS 'Pen name'/);
  const m = toMigration(changes, 'Initial');
  assert.match(m.up, /^-- Initial/);
  assert.ok(m.down, 'creating tables can be undone');
  assert.match(m.down!.replace(/"/g, ''), /DROP TABLE public\.posts/);

  const back = diff(full, empty);
  assert.equal(overallRisk(back), 'danger');
  assert.ok(back.some((c) => c.risk === 'danger' && /DROP TABLE/.test(c.sql)));
  assert.equal(diff(full, full).length, 0);

  const renamed = snap([authors, { ...posts, columns: [...posts.columns.slice(0, 2)] }]);
  const drop = diff(full, renamed);
  assert.equal(drop.length, 1);
  assert.equal(drop[0].risk, 'danger');
  assert.match(drop[0].sql.replace(/"/g, ''), /DROP COLUMN title/);
  assert.equal(toMigration(drop, 'x').down, null, 'dropped data cannot be restored');
});

test('export: Mermaid, DBML and Markdown describe tables and relationships', () => {
  const s = snap([authors, posts]);
  const mmd = toMermaid(s);
  assert.match(mmd, /^erDiagram/);
  assert.match(mmd, /authors \|\|--o\| posts : "author_id"/);
  assert.match(mmd, /bigint id PK/);
  const dbml = toDbml(s);
  assert.match(dbml, /Table public\.authors \{/);
  assert.match(dbml, /Ref posts_author_id_fkey: public\.posts\.author_id > public\.authors\.id/);
  assert.match(dbml, /note: 'Pen name'/);
  const md = toMarkdown(s, 'My app');
  assert.match(md, /^# My app/);
  assert.match(md, /Row level security: \*\*OFF\*\*/);
  assert.match(md, /`author_id` → `public\.authors\(id\)`/);
  assert.match(md, /```mermaid/);
});

test('planInsights points at slow nodes, full scans, misestimates and spills', () => {
  const plan = {
    'Execution Time': 100,
    Plan: {
      'Node Type': 'Sort',
      'Actual Total Time': 100,
      'Actual Loops': 1,
      'Actual Rows': 5,
      'Plan Rows': 5,
      'Sort Space Type': 'Disk',
      'Sort Method': 'external merge',
      Plans: [
        {
          'Node Type': 'Seq Scan',
          'Relation Name': 'orders',
          Schema: 'public',
          'Actual Total Time': 90,
          'Actual Loops': 1,
          'Actual Rows': 5,
          'Plan Rows': 5000,
          Filter: '(customer_id = 42)',
          'Rows Removed by Filter': 200000,
        },
      ],
    },
  };
  const out = planInsights(plan, true);
  assert.equal(out[0].level, 'info');
  assert.match(out[0].message, /90%/);
  assert.match(out[0].node, /Seq Scan on orders/);
  assert.ok(out.some((i) => /an index on the filtered columns/.test(i.message)));
  assert.ok(out.some((i) => /Estimated 5,000 rows, got 5/.test(i.message)));
  assert.ok(out.some((i) => /spilled to disk/.test(i.message)));
  assert.deepEqual(planInsights({ Plan: { 'Node Type': 'Result', 'Plan Rows': 1, 'Total Cost': 0.01 } }, false), []);
});
