import type { Column, Constraint, EnumType, Func, Index, Policy, Snapshot, Table, Trigger, View } from './catalog.js';
import { qi, ql, qname } from './catalog.js';

/**
 * Schema diff (design 08): the changes that turn database `from` into database `to`, as ordered
 * SQL statements. Each change says how risky it is and why, and, when it can be undone without
 * losing data, the statement that undoes it (used for generated down migrations).
 *
 *  danger:  loses data, or weakens access control (drops, disabling RLS, dropping policies,
 *           SECURITY DEFINER without a fixed search_path)
 *  caution: locks or rewrites a table, scans it under a lock, or can fail on existing data
 *  safe:    metadata-only, or additive
 */

export type Risk = 'safe' | 'caution' | 'danger';

export interface Change {
  /** e.g. "create table", "alter column", "drop policy". */
  action: string;
  /** The object, e.g. public.todos.title. */
  object: string;
  sql: string;
  risk: Risk;
  reasons: string[];
  /** SQL that undoes this change, when it can be undone without losing data. */
  down?: string;
  /** Statements PostgreSQL won't run inside a transaction block. */
  nonTransactional?: boolean;
}

const tkey = (t: { schema: string; name: string }) => `${t.schema}.${t.name}`;
const fkey = (f: Func) => `${f.schema}.${f.name}(${f.args})`;
const byKey = <T>(list: T[], key: (x: T) => string) => new Map(list.map((x) => [key(x), x]));

const BIG_TABLE = 100_000;

function size(t: Table | undefined) {
  if (!t || !t.rows) return '';
  return ` (about ${t.rows.toLocaleString('en')} rows)`;
}

/** A column definition for CREATE TABLE / ADD COLUMN. */
function columnSql(c: Column): string {
  let s = `${qi(c.name)} ${c.type}`;
  if (c.identity) s += ` GENERATED ${c.identity === 'a' ? 'ALWAYS' : 'BY DEFAULT'} AS IDENTITY`;
  else if (c.generated) s += ` GENERATED ALWAYS AS (${c.generated}) STORED`;
  else if (c.default !== null) s += ` DEFAULT ${c.default}`;
  if (!c.nullable) s += ' NOT NULL';
  return s;
}

const volatileDefault = (d: string | null) =>
  !!d && /\b(random|clock_timestamp|gen_random_uuid|uuid_generate_v4|timeofday|txid_current)\s*\(/i.test(d);

/** CREATE TABLE with columns and its non-foreign-key constraints (foreign keys come later). */
function createTable(t: Table): string {
  const parts = t.columns.map((c) => `  ${columnSql(c)}`);
  for (const con of t.constraints.filter((c) => c.type !== 'f'))
    parts.push(`  CONSTRAINT ${qi(con.name)} ${con.definition}`);
  return `CREATE TABLE ${qname(t.schema, t.name)} (\n${parts.join(',\n')}\n);`;
}

/** Whether CREATE OR REPLACE VIEW can change `a` into `b` (it may only add columns at the end). */
const viewReplaceable = (a: View, b: View) =>
  a.materialized === b.materialized && !a.materialized && a.columns.every((c, i) => b.columns[i] === c);

export function diff(from: Snapshot, to: Snapshot): Change[] {
  const out: Change[] = [];
  const add = (c: Change) => out.push(c);
  // Phases, in the order they must run.
  const pre: Change[] = []; // drops that must happen before table changes (views, policies, triggers, FKs)
  const mid: Change[] = [];
  const post: Change[] = [];
  // Functions are (re)created after tables and before what may call them: policies, triggers, views.
  const fns: Change[] = [];

  // Extensions and schemas ------------------------------------------------------------------
  const fe = byKey(from.extensions, (e) => e.name);
  const te = byKey(to.extensions, (e) => e.name);
  for (const [n, e] of te)
    if (!fe.has(n))
      add({
        action: 'create extension',
        object: n,
        sql: `CREATE EXTENSION IF NOT EXISTS ${qi(n)} WITH SCHEMA ${qi(e.schema)};`,
        risk: 'safe',
        reasons: [],
        down: `DROP EXTENSION IF EXISTS ${qi(n)};`,
      });
  const fs = new Set(from.schemas.map((s) => s.name));
  const ts = new Set(to.schemas.map((s) => s.name));
  // public exists in every database (and is never dropped by a migration).
  for (const s of to.schemas)
    if (!fs.has(s.name) && s.name !== 'public')
      add({
        action: 'create schema',
        object: s.name,
        sql: `CREATE SCHEMA ${qi(s.name)};`,
        risk: 'safe',
        reasons: [],
        down: `DROP SCHEMA ${qi(s.name)};`,
      });

  // Types -----------------------------------------------------------------------------------
  const fen = byKey(from.enums, tkey);
  const ten = byKey(to.enums, tkey);
  for (const [k, e] of ten) {
    const old = fen.get(k);
    if (!old) {
      add({
        action: 'create type',
        object: k,
        sql: `CREATE TYPE ${qname(e.schema, e.name)} AS ENUM (${e.values.map(ql).join(', ')});`,
        risk: 'safe',
        reasons: [],
        down: `DROP TYPE ${qname(e.schema, e.name)};`,
      });
      continue;
    }
    enumChanges(old, e, add);
  }

  // Tables ----------------------------------------------------------------------------------
  const ft = byKey(from.tables, tkey);
  const tt = byKey(to.tables, tkey);
  for (const [k, t] of tt) {
    const old = ft.get(k);
    if (!old) {
      mid.push({
        action: 'create table',
        object: k,
        sql: createTable(t),
        risk: 'safe',
        reasons: [],
        down: `DROP TABLE ${qname(t.schema, t.name)};`,
      });
      for (const i of t.indexes.filter((i) => !i.constraint)) mid.push(indexCreate(t, i, false));
      for (const con of t.constraints.filter((c) => c.type === 'f')) post.push(constraintAdd(t, con, false));
      if (t.rls) post.push(rlsChange(t, true));
      for (const p of t.policies) post.push(policyCreate(t, p));
      for (const tr of t.triggers) post.push(triggerCreate(t, tr));
      continue;
    }
    tableChanges(old, t, pre, mid, post);
  }
  // Views (drop before tables change; recreate after) ----------------------------------------
  const fv = byKey(from.views, tkey);
  const tv = byKey(to.views, tkey);
  for (const [k, v] of fv) {
    const nv = tv.get(k);
    if (!nv)
      pre.push({
        action: 'drop view',
        object: k,
        sql: `DROP ${v.materialized ? 'MATERIALIZED VIEW' : 'VIEW'} ${qname(v.schema, v.name)};`,
        risk: v.materialized ? 'danger' : 'caution',
        reasons: [v.materialized ? 'Drops the materialized data' : 'Queries using this view will fail'],
        down: viewCreate(v),
      });
    else if (nv.definition !== v.definition && !viewReplaceable(v, nv)) {
      pre.push({
        action: 'drop view',
        object: k,
        sql: `DROP ${v.materialized ? 'MATERIALIZED VIEW' : 'VIEW'} ${qname(v.schema, v.name)};`,
        risk: 'caution',
        reasons: ['Recreated with a different definition'],
        down: viewCreate(v),
      });
      post.push({ action: 'create view', object: k, sql: viewCreate(nv), risk: 'safe', reasons: [] });
    } else if (nv.definition !== v.definition)
      post.push({
        action: 'replace view',
        object: k,
        sql: `CREATE OR REPLACE VIEW ${qname(nv.schema, nv.name)} AS\n${nv.definition.trim().replace(/;$/, '')};`,
        risk: 'safe',
        reasons: [],
        down: `CREATE OR REPLACE VIEW ${qname(v.schema, v.name)} AS\n${v.definition.trim().replace(/;$/, '')};`,
      });
  }
  for (const [k, v] of tv)
    if (!fv.has(k))
      post.push({
        action: 'create view',
        object: k,
        sql: viewCreate(v),
        risk: 'safe',
        reasons: [],
        down: `DROP ${v.materialized ? 'MATERIALIZED VIEW' : 'VIEW'} ${qname(v.schema, v.name)};`,
      });

  // Functions --------------------------------------------------------------------------------
  const ff = byKey(from.functions, fkey);
  const tf = byKey(to.functions, fkey);
  for (const [k, f] of tf) {
    const old = ff.get(k);
    if (f.kind === 'aggregate') continue; // aggregates: not generated
    if (!old || old.definition !== f.definition) {
      const reasons: string[] = [];
      let risk: Risk = 'safe';
      if (f.security_definer && !(f.config ?? []).some((c) => c.startsWith('search_path='))) {
        risk = 'danger';
        reasons.push(
          'SECURITY DEFINER without a fixed search_path: callers can make it run their own functions with its privileges',
        );
      }
      if (old && old.returns !== f.returns) {
        pre.push({
          action: 'drop function',
          object: k,
          sql: `DROP ${old.kind === 'procedure' ? 'PROCEDURE' : 'FUNCTION'} ${qname(old.schema, old.name)}(${old.args});`,
          risk: 'caution',
          reasons: ['Its return type changes: dropped and recreated'],
        });
      }
      fns.push({
        action: old ? 'replace function' : 'create function',
        object: k,
        sql: `${f.definition.trim().replace(/;?$/, ';')}`,
        risk,
        reasons,
        down: old
          ? `${old.definition.trim().replace(/;?$/, ';')}`
          : `DROP ${f.kind === 'procedure' ? 'PROCEDURE' : 'FUNCTION'} ${qname(f.schema, f.name)}(${f.args});`,
      });
    }
  }
  for (const [k, f] of ff)
    if (!tf.has(k) && f.kind !== 'aggregate')
      post.push({
        action: 'drop function',
        object: k,
        sql: `DROP ${f.kind === 'procedure' ? 'PROCEDURE' : 'FUNCTION'} ${qname(f.schema, f.name)}(${f.args});`,
        risk: 'caution',
        reasons: ['Callers of this function will fail'],
        down: `${f.definition.trim().replace(/;?$/, ';')}`,
      });

  // Dropped tables, types, schemas, extensions last ------------------------------------------
  for (const [k, t] of ft)
    if (!tt.has(k))
      post.push({
        action: 'drop table',
        object: k,
        sql: `DROP TABLE ${qname(t.schema, t.name)};`,
        risk: 'danger',
        reasons: [`Deletes the table and all its data${size(t)}`],
      });
  for (const [k, e] of fen)
    if (!ten.has(k))
      post.push({
        action: 'drop type',
        object: k,
        sql: `DROP TYPE ${qname(e.schema, e.name)};`,
        risk: 'caution',
        reasons: ['Fails if a column still uses it'],
        down: `CREATE TYPE ${qname(e.schema, e.name)} AS ENUM (${e.values.map(ql).join(', ')});`,
      });
  for (const s of from.schemas)
    if (!ts.has(s.name) && s.name !== 'public')
      post.push({
        action: 'drop schema',
        object: s.name,
        sql: `DROP SCHEMA ${qi(s.name)};`,
        risk: 'danger',
        reasons: ['Fails if it still contains objects'],
      });
  for (const [n] of fe)
    if (!te.has(n))
      post.push({
        action: 'drop extension',
        object: n,
        sql: `DROP EXTENSION ${qi(n)};`,
        risk: 'danger',
        reasons: ['Drops what the extension provides; fails if objects depend on it'],
      });

  // Comments ---------------------------------------------------------------------------------
  const comments: Change[] = [];
  const comment = (
    kind: string,
    target: string,
    label: string,
    before: string | null | undefined,
    after: string | null,
  ) => {
    if ((before ?? null) === after) return;
    comments.push({
      action: 'comment',
      object: label,
      sql: `COMMENT ON ${kind} ${target} IS ${after === null ? 'NULL' : ql(after)};`,
      risk: 'safe',
      reasons: [],
      down: `COMMENT ON ${kind} ${target} IS ${before ? ql(before) : 'NULL'};`,
    });
  };
  for (const s of to.schemas)
    comment('SCHEMA', qi(s.name), s.name, from.schemas.find((x) => x.name === s.name)?.comment ?? null, s.comment);
  for (const [k, t] of tt) {
    const old = ft.get(k);
    comment('TABLE', qname(t.schema, t.name), k, old?.comment ?? null, t.comment);
    for (const c of t.columns)
      comment(
        'COLUMN',
        `${qname(t.schema, t.name)}.${qi(c.name)}`,
        `${k}.${c.name}`,
        old?.columns.find((x) => x.name === c.name)?.comment ?? null,
        c.comment,
      );
  }
  for (const [k, v] of tv)
    comment(
      v.materialized ? 'MATERIALIZED VIEW' : 'VIEW',
      qname(v.schema, v.name),
      k,
      fv.get(k)?.comment ?? null,
      v.comment,
    );
  for (const [k, f] of tf)
    if (f.kind !== 'aggregate')
      comment(
        f.kind === 'procedure' ? 'PROCEDURE' : 'FUNCTION',
        `${qname(f.schema, f.name)}(${f.args})`,
        k,
        ff.get(k)?.comment ?? null,
        f.comment,
      );
  for (const [k, e] of ten) comment('TYPE', qname(e.schema, e.name), k, fen.get(k)?.comment ?? null, e.comment);

  return [...out, ...pre, ...mid, ...fns, ...post, ...comments];
}

function enumChanges(old: EnumType, e: EnumType, add: (c: Change) => void) {
  const k = tkey(e);
  const removed = old.values.filter((v) => !e.values.includes(v));
  if (removed.length) {
    add({
      action: 'change type',
      object: k,
      sql: `-- The enum ${k} loses values (${removed.join(', ')}): PostgreSQL can't remove enum values.\n-- Create a new type, convert the columns that use it, then drop the old type.`,
      risk: 'danger',
      reasons: [`Removes values ${removed.join(', ')}`],
    });
    return;
  }
  let prev: string | null = null;
  for (const v of e.values) {
    if (!old.values.includes(v))
      add({
        action: 'add enum value',
        object: `${k}.${v}`,
        sql: `ALTER TYPE ${qname(e.schema, e.name)} ADD VALUE IF NOT EXISTS ${ql(v)}${prev ? ` AFTER ${ql(prev)}` : ` BEFORE ${ql(old.values[0] ?? v)}`};`,
        risk: 'safe',
        reasons: ['A new enum value can only be used once this transaction commits'],
      });
    prev = v;
  }
}

function tableChanges(old: Table, t: Table, pre: Change[], mid: Change[], post: Change[]) {
  const k = tkey(t);
  const name = qname(t.schema, t.name);
  const oc = byKey(old.columns, (c) => c.name);
  const nc = byKey(t.columns, (c) => c.name);

  // Things that depend on columns go first: foreign keys, policies, triggers that change.
  const ocon = byKey(old.constraints, (c) => c.name);
  const ncon = byKey(t.constraints, (c) => c.name);
  for (const [n, c] of ocon) {
    const nn = ncon.get(n);
    if (!nn || nn.definition !== c.definition)
      pre.push({
        action: 'drop constraint',
        object: `${k}.${n}`,
        sql: `ALTER TABLE ${name} DROP CONSTRAINT ${qi(n)};`,
        risk: c.type === 'p' || c.type === 'u' ? 'caution' : 'safe',
        reasons: c.type === 'p' ? ['The table loses its primary key until it is recreated'] : [],
        down: `ALTER TABLE ${name} ADD CONSTRAINT ${qi(n)} ${c.definition};`,
      });
  }
  const opol = byKey(old.policies, (p) => p.name);
  const npol = byKey(t.policies, (p) => p.name);
  for (const [n, p] of opol) {
    const np = npol.get(n);
    if (!np || policySql(t, np) !== policySql(t, p))
      pre.push({
        action: 'drop policy',
        object: `${k}.${n}`,
        sql: `DROP POLICY ${qi(n)} ON ${name};`,
        risk: np ? 'caution' : 'danger',
        reasons: np
          ? ['Recreated with a different definition']
          : ['Removes an access rule: check what users can now read or write'],
        down: policySql(t, p),
      });
  }
  const otr = byKey(old.triggers, (x) => x.name);
  const ntr = byKey(t.triggers, (x) => x.name);
  for (const [n, tr] of otr) {
    const nt = ntr.get(n);
    if (!nt || nt.definition !== tr.definition)
      pre.push({
        action: 'drop trigger',
        object: `${k}.${n}`,
        sql: `DROP TRIGGER ${qi(n)} ON ${name};`,
        risk: nt ? 'safe' : 'caution',
        reasons: nt ? [] : ['What the trigger did stops happening'],
        down: `${tr.definition};`,
      });
  }
  const oix = byKey(
    old.indexes.filter((i) => !i.constraint),
    (i) => i.name,
  );
  const nix = byKey(
    t.indexes.filter((i) => !i.constraint),
    (i) => i.name,
  );
  for (const [n, i] of oix) {
    const ni = nix.get(n);
    if (!ni || ni.definition !== i.definition)
      pre.push({
        action: 'drop index',
        object: `${t.schema}.${n}`,
        sql: `DROP INDEX ${qname(t.schema, n)};`,
        risk: i.unique ? 'caution' : 'safe',
        reasons: [
          ni
            ? 'Recreated with a different definition'
            : i.unique
              ? 'Removes a uniqueness guarantee'
              : 'Queries using it may become slower',
        ],
        down: `${i.definition};`,
      });
  }

  // Columns.
  for (const [n, c] of nc) {
    const o = oc.get(n);
    if (!o) {
      const reasons: string[] = [];
      let risk: Risk = 'safe';
      if (!c.nullable && c.default === null && !c.identity && !c.generated) {
        risk = 'caution';
        reasons.push(`NOT NULL without a default fails if the table has rows${size(old)}`);
      }
      if (c.generated || volatileDefault(c.default)) {
        risk = 'caution';
        reasons.push(
          `${c.generated ? 'A generated column' : 'A volatile default'} rewrites the whole table under an exclusive lock${size(old)}`,
        );
      }
      mid.push({
        action: 'add column',
        object: `${k}.${n}`,
        sql: `ALTER TABLE ${name} ADD COLUMN ${columnSql(c)};`,
        risk,
        reasons,
        down: `ALTER TABLE ${name} DROP COLUMN ${qi(n)};`,
      });
      continue;
    }
    if (o.type !== c.type) {
      const widening =
        /^(character varying|varchar)\(\d+\)$/.test(o.type) &&
        (c.type === 'text' || /^(character varying|varchar)\(\d+\)$/.test(c.type));
      mid.push({
        action: 'alter column type',
        object: `${k}.${n}`,
        sql: `ALTER TABLE ${name} ALTER COLUMN ${qi(n)} TYPE ${c.type} USING ${qi(n)}::${c.type};`,
        risk: widening ? 'safe' : 'caution',
        reasons: widening
          ? []
          : [
              `Changes ${o.type} to ${c.type}: rewrites the table under an exclusive lock${size(old)} and fails if values don't convert`,
            ],
        down: `ALTER TABLE ${name} ALTER COLUMN ${qi(n)} TYPE ${o.type} USING ${qi(n)}::${o.type};`,
      });
    }
    if ((o.default ?? null) !== (c.default ?? null) && !c.identity && !c.generated)
      mid.push({
        action: 'alter column default',
        object: `${k}.${n}`,
        sql:
          c.default === null
            ? `ALTER TABLE ${name} ALTER COLUMN ${qi(n)} DROP DEFAULT;`
            : `ALTER TABLE ${name} ALTER COLUMN ${qi(n)} SET DEFAULT ${c.default};`,
        risk: 'safe',
        reasons: [],
        down:
          o.default === null
            ? `ALTER TABLE ${name} ALTER COLUMN ${qi(n)} DROP DEFAULT;`
            : `ALTER TABLE ${name} ALTER COLUMN ${qi(n)} SET DEFAULT ${o.default};`,
      });
    if (o.nullable !== c.nullable)
      mid.push(
        c.nullable
          ? {
              action: 'drop not null',
              object: `${k}.${n}`,
              sql: `ALTER TABLE ${name} ALTER COLUMN ${qi(n)} DROP NOT NULL;`,
              risk: 'safe',
              reasons: [],
              down: `ALTER TABLE ${name} ALTER COLUMN ${qi(n)} SET NOT NULL;`,
            }
          : {
              action: 'set not null',
              object: `${k}.${n}`,
              sql: `ALTER TABLE ${name} ALTER COLUMN ${qi(n)} SET NOT NULL;`,
              risk: 'caution',
              reasons: [
                `Scans the whole table under an exclusive lock${size(old)}, and fails if any row has no value. On large tables, add a CHECK (${n} IS NOT NULL) NOT VALID constraint and validate it first.`,
              ],
              down: `ALTER TABLE ${name} ALTER COLUMN ${qi(n)} DROP NOT NULL;`,
            },
      );
    if ((o.identity ?? null) !== (c.identity ?? null))
      mid.push({
        action: 'alter identity',
        object: `${k}.${n}`,
        sql: c.identity
          ? o.identity
            ? `ALTER TABLE ${name} ALTER COLUMN ${qi(n)} SET GENERATED ${c.identity === 'a' ? 'ALWAYS' : 'BY DEFAULT'};`
            : `ALTER TABLE ${name} ALTER COLUMN ${qi(n)} ADD GENERATED ${c.identity === 'a' ? 'ALWAYS' : 'BY DEFAULT'} AS IDENTITY;`
          : `ALTER TABLE ${name} ALTER COLUMN ${qi(n)} DROP IDENTITY;`,
        risk: 'caution',
        reasons: ['Changes how values are generated'],
      });
  }
  for (const [n, o] of oc)
    if (!nc.has(n))
      post.push({
        action: 'drop column',
        object: `${k}.${n}`,
        sql: `ALTER TABLE ${name} DROP COLUMN ${qi(n)};`,
        risk: 'danger',
        reasons: [`Deletes the column's data${size(old)} (${o.type})`],
      });

  // Constraints, indexes, RLS, policies, triggers: (re)created.
  for (const [n, c] of ncon) {
    const o = ocon.get(n);
    if (!o || o.definition !== c.definition) (c.type === 'f' ? post : mid).push(constraintAdd(t, c, true, old));
  }
  for (const [n, i] of nix) {
    const o = oix.get(n);
    if (!o || o.definition !== i.definition) mid.push(indexCreate(t, i, true, old));
  }
  if (old.rls !== t.rls) post.push(rlsChange(t, t.rls, old));
  if (old.rls_forced !== t.rls_forced)
    post.push({
      action: t.rls_forced ? 'force rls' : 'no force rls',
      object: k,
      sql: `ALTER TABLE ${name} ${t.rls_forced ? 'FORCE' : 'NO FORCE'} ROW LEVEL SECURITY;`,
      risk: t.rls_forced ? 'safe' : 'caution',
      reasons: t.rls_forced ? [] : ['The table owner is no longer subject to its policies'],
    });
  for (const [n, p] of npol) {
    const o = opol.get(n);
    if (!o || policySql(t, o) !== policySql(t, p)) post.push(policyCreate(t, p));
  }
  for (const [n, tr] of ntr) {
    const o = otr.get(n);
    if (!o || o.definition !== tr.definition) post.push(triggerCreate(t, tr));
    else if (o.enabled !== tr.enabled)
      post.push({
        action: tr.enabled ? 'enable trigger' : 'disable trigger',
        object: `${k}.${n}`,
        sql: `ALTER TABLE ${name} ${tr.enabled ? 'ENABLE' : 'DISABLE'} TRIGGER ${qi(n)};`,
        risk: tr.enabled ? 'safe' : 'caution',
        reasons: tr.enabled ? [] : ['What the trigger does stops happening'],
      });
  }
}

function constraintAdd(t: Table, c: Constraint, existing: boolean, old?: Table): Change {
  const name = qname(t.schema, t.name);
  const reasons: string[] = [];
  let risk: Risk = 'safe';
  if (existing) {
    if (c.type === 'f') {
      risk = 'caution';
      reasons.push(
        `Checks every row while blocking writes to both tables${size(old)}. On large tables, add it NOT VALID, then VALIDATE CONSTRAINT separately.`,
      );
    } else if (c.type === 'u' || c.type === 'p') {
      risk = 'caution';
      reasons.push(`Builds a unique index while blocking writes${size(old)}, and fails on duplicates`);
    } else if (c.type === 'c') {
      risk = 'caution';
      reasons.push(`Checks every row under a lock${size(old)}, and fails if one doesn't satisfy it`);
    }
  }
  return {
    action: 'add constraint',
    object: `${tkey(t)}.${c.name}`,
    sql: `ALTER TABLE ${name} ADD CONSTRAINT ${qi(c.name)} ${c.definition};`,
    risk,
    reasons,
    down: `ALTER TABLE ${name} DROP CONSTRAINT ${qi(c.name)};`,
  };
}

function indexCreate(t: Table, i: Index, existing: boolean, old?: Table): Change {
  const big = existing && (old?.rows ?? 0) > BIG_TABLE;
  return {
    action: 'create index',
    object: `${t.schema}.${i.name}`,
    sql: `${i.definition};`,
    risk: existing ? 'caution' : 'safe',
    reasons: existing
      ? [
          `Blocks writes to the table while the index builds${size(old)}${big ? '. Use CREATE INDEX CONCURRENTLY (outside a transaction) on a table this large.' : ''}`,
        ]
      : [],
    down: `DROP INDEX ${qname(t.schema, i.name)};`,
  };
}

function rlsChange(t: Table, on: boolean, old?: Table): Change {
  const name = qname(t.schema, t.name);
  if (on)
    return {
      action: 'enable rls',
      object: tkey(t),
      sql: `ALTER TABLE ${name} ENABLE ROW LEVEL SECURITY;`,
      risk: t.policies.length ? 'safe' : 'caution',
      reasons: t.policies.length ? [] : ['With no policies, users can no longer read or write the table'],
      down: `ALTER TABLE ${name} DISABLE ROW LEVEL SECURITY;`,
    };
  return {
    action: 'disable rls',
    object: tkey(t),
    sql: `ALTER TABLE ${name} DISABLE ROW LEVEL SECURITY;`,
    risk: 'danger',
    reasons: [`Every user with table privileges can read and change every row${size(old)}`],
    down: `ALTER TABLE ${name} ENABLE ROW LEVEL SECURITY;`,
  };
}

export function policySql(t: { schema: string; name: string }, p: Policy) {
  return `CREATE POLICY ${qi(p.name)} ON ${qname(t.schema, t.name)} AS ${p.permissive ? 'PERMISSIVE' : 'RESTRICTIVE'} FOR ${p.cmd} TO ${p.roles.map((r) => (r === 'public' ? 'PUBLIC' : qi(r))).join(', ')}${p.using ? ` USING (${p.using})` : ''}${p.check ? ` WITH CHECK (${p.check})` : ''};`;
}

function policyCreate(t: Table, p: Policy): Change {
  const reasons: string[] = [];
  let risk: Risk = 'safe';
  if (
    (p.using?.trim() === 'true' || (!p.using && p.cmd !== 'INSERT')) &&
    p.roles.some((r) => r === 'anon' || r === 'public')
  ) {
    risk = 'caution';
    reasons.push('Anyone, including signed-out users, gets access through this policy');
  }
  return {
    action: 'create policy',
    object: `${tkey(t)}.${p.name}`,
    sql: policySql(t, p),
    risk,
    reasons,
    down: `DROP POLICY ${qi(p.name)} ON ${qname(t.schema, t.name)};`,
  };
}

function triggerCreate(t: Table, tr: Trigger): Change {
  return {
    action: 'create trigger',
    object: `${tkey(t)}.${tr.name}`,
    sql: `${tr.definition};`,
    risk: 'safe',
    reasons: [],
    down: `DROP TRIGGER ${qi(tr.name)} ON ${qname(t.schema, t.name)};`,
  };
}

function viewCreate(v: View) {
  return `CREATE ${v.materialized ? 'MATERIALIZED VIEW' : 'VIEW'} ${qname(v.schema, v.name)} AS\n${v.definition.trim().replace(/;$/, '')};`;
}

/** The highest risk among changes. */
export function overallRisk(changes: Change[]): Risk {
  return changes.some((c) => c.risk === 'danger')
    ? 'danger'
    : changes.some((c) => c.risk === 'caution')
      ? 'caution'
      : 'safe';
}

/** A migration file (and its down file) from changes. */
export function toMigration(changes: Change[], title: string): { up: string; down: string | null } {
  const header = `-- ${title}\n-- Generated by BautaBase from a schema comparison. Review before applying.\n`;
  const risky = changes.filter((c) => c.risk !== 'safe');
  const notes = risky.length
    ? `--\n${risky.map((c) => `-- ${c.risk.toUpperCase()}: ${c.action} ${c.object}: ${c.reasons.join('; ')}`).join('\n')}\n`
    : '';
  const up = `${header}${notes}\n${changes.map((c) => c.sql).join('\n\n')}\n`;
  const undoable = changes.every((c) => c.down);
  const down = undoable
    ? `-- Undoes: ${title}\n\n${[...changes]
        .reverse()
        .map((c) => c.down)
        .join('\n\n')}\n`
    : null;
  return { up, down };
}
