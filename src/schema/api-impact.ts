import { pgJsonSchema } from '../rest/openapi-tables.js';
import type { Snapshot } from './catalog.js';

/**
 * What a schema change does to API clients (M6.1): REST (/rest/v1), GraphQL and RPC are generated
 * from the tables, views and functions of the API schemas, so a change there changes the contract.
 *
 * - breaking: requests that worked before fail or mean something else (an endpoint, column or
 *   function argument removed or renamed, a type whose JSON changes, a new required value);
 * - types: requests still work, but generated types and the OpenAPI change in a way a typed
 *   client notices (a column becomes nullable, an enum gains a value);
 * - additions: new endpoints, columns or functions; nothing existing changes.
 */
export interface ApiChange {
  level: 'breaking' | 'types' | 'addition';
  object: string;
  message: string;
}

export interface ApiImpact {
  breaking: number;
  types: number;
  additions: number;
  changes: ApiChange[];
}

type Shape = { type: string; nullable: boolean; required: boolean };

export function apiImpact(from: Snapshot, to: Snapshot, schemas: string[] = ['public']): ApiImpact {
  const inApi = (s: string) => schemas.includes(s);
  const enumsOf = (snap: Snapshot) =>
    new Map(snap.enums.map((e) => [e.schema === 'public' ? e.name : `${e.schema}.${e.name}`, e.values]));
  const enumsFrom = enumsOf(from);
  const enumsTo = enumsOf(to);
  const json = (type: string, enums: Map<string, string[]>) => {
    // Compare the JSON shape without enum values: those are compared on their own below.
    const s = pgJsonSchema(type, enums) as Record<string, unknown>;
    const strip = (x: Record<string, unknown>): Record<string, unknown> => {
      const { enum: _e, ...rest } = x;
      if (rest.items) rest.items = strip(rest.items as Record<string, unknown>);
      return rest;
    };
    return JSON.stringify(strip(s));
  };
  const name = (schema: string, n: string) => (schema === 'public' ? n : `${schema}.${n}`);
  const changes: ApiChange[] = [];
  const add = (level: ApiChange['level'], object: string, message: string) => changes.push({ level, object, message });

  // Tables and views: endpoints /rest/v1/<name> and GraphQL <name>Collection.
  const relations = (snap: Snapshot, enums: Map<string, string[]>) => {
    const out = new Map<string, { kind: 'table' | 'view'; columns: Map<string, Shape & { json: string }> }>();
    for (const t of snap.tables)
      if (inApi(t.schema))
        out.set(name(t.schema, t.name), {
          kind: 'table',
          columns: new Map(
            t.columns.map((c) => [
              c.name,
              {
                type: c.type,
                json: json(c.type, enums),
                nullable: c.nullable,
                // A value the client must send on insert.
                required: !c.nullable && c.default === null && !c.identity && !c.generated,
              },
            ]),
          ),
        });
    for (const v of snap.views)
      if (inApi(v.schema))
        out.set(name(v.schema, v.name), {
          kind: 'view',
          columns: new Map(v.columns.map((c) => [c, { type: '', json: '', nullable: true, required: false }])),
        });
    return out;
  };
  const a = relations(from, enumsFrom);
  const b = relations(to, enumsTo);
  for (const [rel, before] of a) {
    const after = b.get(rel);
    if (!after) {
      add('breaking', rel, `/rest/v1/${rel} and GraphQL ${rel}Collection are removed: requests to them fail with 404`);
      continue;
    }
    for (const [col, c] of before.columns) {
      const d = after.columns.get(col);
      if (!d) {
        add('breaking', `${rel}.${col}`, `Column removed: select=${col}, filters on it and writes of it fail`);
        continue;
      }
      if (before.kind === 'table' && after.kind === 'table') {
        if (c.json !== d.json)
          add('breaking', `${rel}.${col}`, `Type changes from ${c.type} to ${d.type}: its JSON value changes shape`);
        else if (c.type !== d.type) add('types', `${rel}.${col}`, `Type changes from ${c.type} to ${d.type}`);
        if (!c.required && d.required)
          add(
            'breaking',
            `${rel}.${col}`,
            'Now required on insert (NOT NULL without a default): inserts without it fail',
          );
        else if (c.nullable && !d.nullable) add('breaking', `${rel}.${col}`, 'Now NOT NULL: writes of null fail');
        if (!c.nullable && d.nullable)
          add('types', `${rel}.${col}`, 'Now nullable: reads can return null, generated types change');
      }
    }
    for (const [col, d] of after.columns)
      if (!before.columns.has(col)) {
        if (d.required)
          add(
            'breaking',
            `${rel}.${col}`,
            'New column required on insert (NOT NULL without a default): inserts without it fail',
          );
        else add('addition', `${rel}.${col}`, 'New column');
      }
  }
  for (const rel of b.keys())
    if (!a.has(rel)) add('addition', rel, `New endpoint /rest/v1/${rel} and GraphQL ${rel}Collection`);

  // Functions: /rest/v1/rpc/<name>. Overloads are compared by name, then by arguments.
  const funcs = (snap: Snapshot) => {
    const out = new Map<string, { args: string; returns: string | null }[]>();
    for (const f of snap.functions)
      if (inApi(f.schema) && f.kind === 'function') {
        const k = name(f.schema, f.name);
        if (!out.has(k)) out.set(k, []);
        out.get(k)!.push({ args: f.args, returns: f.returns });
      }
    return out;
  };
  const fa = funcs(from);
  const fb = funcs(to);
  for (const [fn, before] of fa) {
    const after = fb.get(fn);
    if (!after) {
      add('breaking', `rpc/${fn}`, `/rest/v1/rpc/${fn} is removed: calls fail with 404`);
      continue;
    }
    for (const o of before) {
      const same = after.find((x) => x.args === o.args);
      if (!same)
        add('breaking', `rpc/${fn}(${o.args})`, `Arguments change from (${o.args}): calls with the old arguments fail`);
      else if (same.returns !== o.returns)
        add('breaking', `rpc/${fn}(${o.args})`, `Returns ${same.returns} instead of ${o.returns}`);
    }
    for (const o of after)
      if (!before.some((x) => x.args === o.args)) add('addition', `rpc/${fn}(${o.args})`, 'New overload');
  }
  for (const fn of fb.keys()) if (!fa.has(fn)) add('addition', `rpc/${fn}`, `New function /rest/v1/rpc/${fn}`);

  // Enums used by columns: a removed value breaks writes and filters; a new one changes types.
  for (const [e, values] of enumsFrom) {
    const now = enumsTo.get(e);
    if (!now) continue;
    for (const v of values)
      if (!now.includes(v)) add('breaking', `type ${e}`, `Value '${v}' removed: writes and filters with it fail`);
    for (const v of now) if (!values.includes(v)) add('types', `type ${e}`, `New value '${v}': readers may see it`);
  }

  const count = (l: ApiChange['level']) => changes.filter((c) => c.level === l).length;
  const order = { breaking: 0, types: 1, addition: 2 };
  changes.sort((x, y) => order[x.level] - order[y.level] || x.object.localeCompare(y.object));
  return { breaking: count('breaking'), types: count('types'), additions: count('addition'), changes };
}
