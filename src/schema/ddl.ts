import { ApiError } from '../rest/query.js';
import { splitStatements } from './risk.js';

/**
 * Typed schema changes (M6.6): operations a CLI, MCP client or platform can send instead of SQL
 * text. Each becomes SQL with every name quoted; types are checked against a pattern and defaults
 * must be one expression. The result is the same SQL a person could have written, so it goes
 * through the same checks and audit.
 */

export interface ColumnSpec {
  name: string;
  type: string;
  nullable?: boolean;
  /** An SQL expression, e.g. now() or 'draft'. */
  default?: string | null;
  primary_key?: boolean;
  unique?: boolean;
  references?: { schema?: string; table: string; column?: string; on_delete?: OnDelete };
}
type OnDelete = 'cascade' | 'restrict' | 'set null' | 'set default' | 'no action';

export type DdlOperation =
  | { op: 'create_table'; schema?: string; table: string; columns: ColumnSpec[]; rls?: boolean; comment?: string }
  | { op: 'drop_table'; schema?: string; table: string; cascade?: boolean }
  | { op: 'rename_table'; schema?: string; table: string; to: string }
  | { op: 'add_column'; schema?: string; table: string; column: ColumnSpec }
  | { op: 'drop_column'; schema?: string; table: string; column: string; cascade?: boolean }
  | { op: 'rename_column'; schema?: string; table: string; column: string; to: string }
  | {
      op: 'alter_column';
      schema?: string;
      table: string;
      column: string;
      type?: string;
      using?: string;
      nullable?: boolean;
      default?: string | null;
    }
  | {
      op: 'create_index';
      schema?: string;
      table: string;
      columns: string[];
      name?: string;
      unique?: boolean;
      method?: 'btree' | 'hash' | 'gin' | 'gist' | 'brin';
      concurrently?: boolean;
    }
  | { op: 'drop_index'; schema?: string; name: string; concurrently?: boolean }
  | { op: 'enable_rls' | 'disable_rls'; schema?: string; table: string };

export const DDL_OPS = [
  'create_table',
  'drop_table',
  'rename_table',
  'add_column',
  'drop_column',
  'rename_column',
  'alter_column',
  'create_index',
  'drop_index',
  'enable_rls',
  'disable_rls',
] as const;

export interface DdlStatement {
  sql: string;
  /** False for CONCURRENTLY, which can't run inside a transaction. */
  transactional: boolean;
}

const q = (name: unknown, what: string) => {
  if (typeof name !== 'string' || !name || name.length > 63 || /\0/.test(name))
    throw new ApiError(400, `${what} must be a name of 1 to 63 characters`, 'invalid_ddl');
  return `"${name.replace(/"/g, '""')}"`;
};
const rel = (schema: unknown, name: unknown, what: string) => `${q(schema ?? 'public', 'schema')}.${q(name, what)}`;

/** A type name: words, optional (n) or (p, s), optional []; e.g. text, numeric(10, 2), timestamp with time zone. */
const TYPE = /^[a-z_][a-z0-9_]*(\.[a-z_][a-z0-9_]*)?( [a-z_][a-z0-9_]*)*\s*(\(\s*\d+\s*(,\s*\d+\s*)?\))?(\[\])*$/i;
const type = (t: unknown) => {
  if (typeof t !== 'string' || t.length > 100 || !TYPE.test(t.trim()))
    throw new ApiError(
      400,
      `"${String(t)}" is not a type name (e.g. text, int8, numeric(10, 2), uuid[])`,
      'invalid_ddl',
    );
  return t.trim();
};
/** One SQL expression: it must parse as a single statement when selected, with no statement separator. */
const expression = (e: unknown, what: string) => {
  if (typeof e !== 'string' || !e.trim() || e.length > 1000)
    throw new ApiError(400, `${what} must be an SQL expression`, 'invalid_ddl');
  // No comments either: one could swallow the rest of the generated statement.
  if (splitStatements(`SELECT ${e}`).length !== 1 || /;\s*$/.test(e.trim()) || /--|\/\*/.test(e))
    throw new ApiError(400, `${what} must be one expression`, 'invalid_ddl');
  return e.trim();
};
const ON_DELETE = new Set(['cascade', 'restrict', 'set null', 'set default', 'no action']);

function column(c: ColumnSpec) {
  if (!c || typeof c !== 'object') throw new ApiError(400, 'a column must be an object', 'invalid_ddl');
  const parts = [q(c.name, 'column'), type(c.type)];
  if (c.primary_key) parts.push('PRIMARY KEY');
  else if (c.nullable === false) parts.push('NOT NULL');
  if (c.unique) parts.push('UNIQUE');
  if (c.default !== undefined && c.default !== null) parts.push(`DEFAULT ${expression(c.default, 'default')}`);
  if (c.references) {
    const r = c.references;
    parts.push(`REFERENCES ${rel(r.schema, r.table, 'table')}${r.column ? ` (${q(r.column, 'column')})` : ''}`);
    if (r.on_delete !== undefined) {
      if (!ON_DELETE.has(r.on_delete))
        throw new ApiError(400, `on_delete must be one of ${[...ON_DELETE].join(', ')}`, 'invalid_ddl');
      parts.push(`ON DELETE ${r.on_delete.toUpperCase()}`);
    }
  }
  return parts.join(' ');
}

const tx = (sql: string): DdlStatement => ({ sql, transactional: true });

export function ddlFor(o: DdlOperation): DdlStatement[] {
  if (!o || typeof o !== 'object' || !(DDL_OPS as readonly string[]).includes((o as { op: string }).op))
    throw new ApiError(400, `op must be one of ${DDL_OPS.join(', ')}`, 'invalid_ddl');
  switch (o.op) {
    case 'create_table': {
      if (!Array.isArray(o.columns) || !o.columns.length || o.columns.length > 1600)
        throw new ApiError(400, 'columns must list at least one column', 'invalid_ddl');
      const t = rel(o.schema, o.table, 'table');
      const out = [tx(`CREATE TABLE ${t} (\n  ${o.columns.map(column).join(',\n  ')}\n)`)];
      // Row level security on by default: a new table is not readable through the API until a policy says so.
      if (o.rls !== false) out.push(tx(`ALTER TABLE ${t} ENABLE ROW LEVEL SECURITY`));
      if (o.comment !== undefined) {
        if (typeof o.comment !== 'string' || o.comment.length > 1000)
          throw new ApiError(400, 'comment must be text of at most 1000 characters', 'invalid_ddl');
        out.push(tx(`COMMENT ON TABLE ${t} IS '${o.comment.replace(/'/g, "''")}'`));
      }
      return out;
    }
    case 'drop_table':
      return [tx(`DROP TABLE ${rel(o.schema, o.table, 'table')}${o.cascade ? ' CASCADE' : ''}`)];
    case 'rename_table':
      return [tx(`ALTER TABLE ${rel(o.schema, o.table, 'table')} RENAME TO ${q(o.to, 'to')}`)];
    case 'add_column':
      return [tx(`ALTER TABLE ${rel(o.schema, o.table, 'table')} ADD COLUMN ${column(o.column)}`)];
    case 'drop_column':
      return [
        tx(
          `ALTER TABLE ${rel(o.schema, o.table, 'table')} DROP COLUMN ${q(o.column, 'column')}${o.cascade ? ' CASCADE' : ''}`,
        ),
      ];
    case 'rename_column':
      return [
        tx(`ALTER TABLE ${rel(o.schema, o.table, 'table')} RENAME COLUMN ${q(o.column, 'column')} TO ${q(o.to, 'to')}`),
      ];
    case 'alter_column': {
      const t = rel(o.schema, o.table, 'table');
      const c = q(o.column, 'column');
      const actions: string[] = [];
      if (o.type !== undefined)
        actions.push(
          `ALTER COLUMN ${c} TYPE ${type(o.type)}${o.using !== undefined ? ` USING ${expression(o.using, 'using')}` : ''}`,
        );
      if (o.nullable !== undefined) actions.push(`ALTER COLUMN ${c} ${o.nullable ? 'DROP' : 'SET'} NOT NULL`);
      if (o.default === null) actions.push(`ALTER COLUMN ${c} DROP DEFAULT`);
      else if (o.default !== undefined)
        actions.push(`ALTER COLUMN ${c} SET DEFAULT ${expression(o.default, 'default')}`);
      if (!actions.length) throw new ApiError(400, 'alter_column needs type, nullable or default', 'invalid_ddl');
      // One statement: the table is rewritten (or checked) once.
      return [tx(`ALTER TABLE ${t} ${actions.join(', ')}`)];
    }
    case 'create_index': {
      if (!Array.isArray(o.columns) || !o.columns.length || o.columns.length > 32)
        throw new ApiError(400, 'columns must list the indexed columns', 'invalid_ddl');
      const method = o.method ?? 'btree';
      if (!['btree', 'hash', 'gin', 'gist', 'brin'].includes(method))
        throw new ApiError(400, 'method must be btree, hash, gin, gist or brin', 'invalid_ddl');
      // Concurrently by default: writes to the table carry on during the build.
      const concurrently = o.concurrently !== false;
      const name = o.name ? q(o.name, 'name') : '';
      return [
        {
          sql: `CREATE ${o.unique ? 'UNIQUE ' : ''}INDEX ${concurrently ? 'CONCURRENTLY ' : ''}${name ? `${name} ` : ''}ON ${rel(o.schema, o.table, 'table')} USING ${method} (${o.columns.map((c) => q(c, 'column')).join(', ')})`,
          transactional: !concurrently,
        },
      ];
    }
    case 'drop_index': {
      const concurrently = o.concurrently !== false;
      return [
        {
          sql: `DROP INDEX ${concurrently ? 'CONCURRENTLY ' : ''}${rel(o.schema, o.name, 'index')}`,
          transactional: !concurrently,
        },
      ];
    }
    case 'enable_rls':
    case 'disable_rls':
      return [
        tx(
          `ALTER TABLE ${rel(o.schema, o.table, 'table')} ${o.op === 'enable_rls' ? 'ENABLE' : 'DISABLE'} ROW LEVEL SECURITY`,
        ),
      ];
  }
}
