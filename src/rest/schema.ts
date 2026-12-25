import type { Database } from '../db/index.js';

export interface Column {
  name: string;
  type: string;
  nullable: boolean;
  hasDefault: boolean;
}

export interface Table {
  schema: string;
  name: string;
  kind: 'table' | 'view';
  columns: Map<string, Column>;
  primaryKey: string[];
  /** From `@deprecated` in the comment (D-12). */
  deprecation?: Deprecation;
}

/**
 * A deprecation marker in a table's, view's or function's comment (owner decision D-12):
 * `@deprecated 2026-12-01 sunset=2027-06-30 link=https://example.com/migrate`. The first date is
 * when it was deprecated; sunset and link are optional.
 */
export interface Deprecation {
  since: Date;
  sunset?: Date;
  link?: string;
}

export function parseDeprecation(comment: string | null | undefined): Deprecation | undefined {
  const m = /@deprecated\s+(\d{4}-\d{2}-\d{2})([^\n]*)/.exec(comment ?? '');
  if (!m) return undefined;
  const since = new Date(`${m[1]}T00:00:00Z`);
  if (Number.isNaN(since.getTime())) return undefined;
  const sunsetText = /\bsunset=(\d{4}-\d{2}-\d{2})\b/.exec(m[2])?.[1];
  const sunset = sunsetText ? new Date(`${sunsetText}T00:00:00Z`) : undefined;
  const link = /\blink=(https:\/\/[^\s<>"]+)/.exec(m[2])?.[1];
  return {
    since,
    ...(sunset && !Number.isNaN(sunset.getTime()) ? { sunset } : {}),
    ...(link ? { link } : {}),
  };
}

/** Deprecation (RFC 9745), Sunset (RFC 8594) and Link rel="deprecation" headers. */
export function deprecationHeaders(d: Deprecation | undefined): Record<string, string> {
  if (!d) return {};
  return {
    deprecation: `@${Math.floor(d.since.getTime() / 1000)}`,
    ...(d.sunset ? { sunset: d.sunset.toUTCString() } : {}),
    ...(d.link ? { link: `<${d.link}>; rel="deprecation"; type="text/html"` } : {}),
  };
}

/** A foreign key between two exposed relations, used for resource embedding. */
export interface ForeignKey {
  name: string;
  table: string;
  columns: string[];
  refTable: string;
  refColumns: string[];
}

export interface Fn {
  schema: string;
  name: string;
  args: { name: string; type: string }[];
  returnsSet: boolean;
  returnType: string;
  deprecation?: Deprecation;
}

/**
 * Cached view of the exposed schema. Every identifier used to build SQL is
 * checked against this cache, so user input never becomes raw SQL.
 */
export class SchemaCache {
  tables = new Map<string, Table>();
  functions = new Map<string, Fn>();
  foreignKeys: ForeignKey[] = [];
  /** User-defined enum types in exposed schemas: name -> labels. */
  enums = new Map<string, string[]>();
  /**
   * Every exposed schema's cache by name, this one included: the REST API picks one per request
   * with Accept-Profile (reads) or Content-Profile (writes). Loaded together with this one.
   */
  profiles = new Map<string, SchemaCache>();
  /** Schemas the API doesn't expose that Studio's table editor opened (gap batch 9). */
  private studio = new Map<string, SchemaCache>();
  /** Increases each time the schema is (re)loaded: derived artefacts (GraphQL) rebuild on change. */
  version = 0;
  private loadedAt = 0;
  private loading?: Promise<void>;
  /** A digest of the exposed schemas' definitions when last loaded (see fingerprint()). */
  private fingerprintAtLoad?: string;
  private watchTimer?: NodeJS.Timeout;
  /** Called when a load finds the schema changed: the server tells the others (coordination). */
  onChange?: () => void;

  constructor(
    private db: Database,
    private exposed: string[] = ['public'],
  ) {
    this.profiles.set(exposed[0], this);
  }

  /** The schema this cache describes. */
  get name() {
    return this.exposed[0];
  }

  /** Expose more schemas (each with its own cache). */
  addProfiles(names: string[]) {
    for (const n of names) if (!this.profiles.has(n)) this.profiles.set(n, new SchemaCache(this.db, [n]));
  }

  /** The exposed schemas, the default first. */
  get exposedNames(): string[] {
    return [...this.profiles.keys()];
  }

  /**
   * The cache for any schema, for Studio: an exposed schema's own cache, or one made (and loaded)
   * on first use. Undefined when the schema doesn't exist. Callers check who may open it.
   */
  async studioProfile(name: string): Promise<SchemaCache | undefined> {
    const exposed = this.profiles.get(name);
    if (exposed) return exposed;
    let cache = this.studio.get(name);
    if (!cache) {
      const { rowCount } = await this.db.query(`SELECT 1 FROM pg_namespace WHERE nspname = $1`, [name]);
      if (!rowCount) return undefined;
      cache = new SchemaCache(this.db, [name]);
      await cache.load();
      // A handful of schemas at most; keep the cache bounded all the same.
      if (this.studio.size >= 64) this.studio.clear();
      this.studio.set(name, cache);
    }
    return cache;
  }

  async load(): Promise<void> {
    if (this.loading) return this.loading;
    const others = [...this.profiles.values(), ...this.studio.values()].filter((c) => c !== this);
    this.loading = Promise.all([this.fingerprint(), this.doLoad(), ...others.map((c) => c.load())])
      .then(([fp]) => {
        const changed = this.fingerprintAtLoad !== undefined && fp !== this.fingerprintAtLoad;
        this.fingerprintAtLoad = fp;
        if (changed) this.onChange?.();
      })
      .finally(() => (this.loading = undefined));
    return this.loading;
  }

  /**
   * A digest of what the cache reads in the exposed schemas: relations, columns, constraints,
   * functions and enum labels. Cheap enough to check every few seconds.
   */
  async fingerprint(): Promise<string> {
    const { rows } = await this.db.query<{ fp: string }>(
      `WITH ns AS (SELECT oid FROM pg_namespace WHERE nspname = ANY($1))
       SELECT md5(coalesce(string_agg(x, ',' ORDER BY x), '')) AS fp FROM (
         SELECT concat_ws(':', c.oid, c.relname, c.relkind, c.relrowsecurity) AS x
           FROM pg_class c WHERE c.relnamespace IN (SELECT oid FROM ns)
         UNION ALL
         SELECT concat_ws(':', a.attrelid, a.attnum, a.attname, a.atttypid, a.atttypmod, a.attnotnull, a.atthasdef, a.attgenerated)
           FROM pg_attribute a JOIN pg_class c ON c.oid = a.attrelid
          WHERE c.relnamespace IN (SELECT oid FROM ns) AND a.attnum > 0 AND NOT a.attisdropped
         UNION ALL
         SELECT concat_ws(':', k.oid, k.conname, k.contype, k.conkey::text, k.confrelid, k.confkey::text)
           FROM pg_constraint k WHERE k.connamespace IN (SELECT oid FROM ns)
         UNION ALL
         SELECT concat_ws(':', p.oid, p.proname, p.proargtypes::text, p.prorettype, p.provolatile, p.proretset)
           FROM pg_proc p WHERE p.pronamespace IN (SELECT oid FROM ns)
         UNION ALL
         SELECT concat_ws(':', e.oid, e.enumlabel, e.enumsortorder) FROM pg_enum e
           JOIN pg_type t ON t.oid = e.enumtypid WHERE t.typnamespace IN (SELECT oid FROM ns)
       ) parts`,
      [this.exposedNames],
    );
    return rows[0].fp;
  }

  /** Reload when the schema changed since the last load (DDL from psql, a migration, another server). */
  async reloadIfChanged(): Promise<boolean> {
    if (this.loading) return false;
    const fp = await this.fingerprint();
    if (fp === this.fingerprintAtLoad) return false;
    await this.load();
    return true;
  }

  /** Check for schema changes every `intervalMs` until stopWatching(). */
  watch(intervalMs: number, onError: (e: unknown) => void) {
    this.stopWatching();
    this.watchTimer = setInterval(() => void this.reloadIfChanged().catch(onError), intervalMs);
    this.watchTimer.unref();
  }

  stopWatching() {
    if (this.watchTimer) clearInterval(this.watchTimer);
    this.watchTimer = undefined;
  }

  private async doLoad() {
    const tables = new Map<string, Table>();
    const rels = await this.db.query(
      `SELECT n.nspname AS schema, c.relname AS name, c.relkind, obj_description(c.oid, 'pg_class') AS comment
         FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE n.nspname = ANY($1) AND c.relkind IN ('r','p','v','m')`,
      [this.exposed],
    );
    for (const r of rels.rows) {
      tables.set(r.name, {
        schema: r.schema,
        name: r.name,
        kind: r.relkind === 'r' || r.relkind === 'p' ? 'table' : 'view',
        columns: new Map(),
        primaryKey: [],
        ...(parseDeprecation(r.comment) ? { deprecation: parseDeprecation(r.comment) } : {}),
      });
    }
    const cols = await this.db.query(
      `SELECT c.relname AS table, a.attname AS name, format_type(a.atttypid, a.atttypmod) AS type,
              NOT a.attnotnull AS nullable, a.atthasdef OR a.attidentity <> '' OR a.attgenerated <> '' AS has_default
         FROM pg_attribute a
         JOIN pg_class c ON c.oid = a.attrelid
         JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE n.nspname = ANY($1) AND a.attnum > 0 AND NOT a.attisdropped
        ORDER BY a.attnum`,
      [this.exposed],
    );
    for (const c of cols.rows) {
      tables.get(c.table)?.columns.set(c.name, {
        name: c.name,
        type: c.type,
        nullable: c.nullable,
        hasDefault: c.has_default,
      });
    }
    const pks = await this.db.query(
      `SELECT c.relname AS table, array_agg(a.attname::text ORDER BY array_position(i.indkey::int2[], a.attnum)) AS cols
         FROM pg_index i
         JOIN pg_class c ON c.oid = i.indrelid
         JOIN pg_namespace n ON n.oid = c.relnamespace
         JOIN pg_attribute a ON a.attrelid = c.oid AND a.attnum = ANY(i.indkey)
        WHERE i.indisprimary AND n.nspname = ANY($1)
        GROUP BY c.relname`,
      [this.exposed],
    );
    for (const p of pks.rows) {
      const t = tables.get(p.table);
      if (t) t.primaryKey = p.cols;
    }

    const fks = await this.db.query(
      `SELECT con.conname AS name, c.relname AS table, rc.relname AS ref_table,
              (SELECT array_agg(a.attname::text ORDER BY k.ord) FROM unnest(con.conkey) WITH ORDINALITY k(attnum, ord)
                 JOIN pg_attribute a ON a.attrelid = con.conrelid AND a.attnum = k.attnum) AS columns,
              (SELECT array_agg(a.attname::text ORDER BY k.ord) FROM unnest(con.confkey) WITH ORDINALITY k(attnum, ord)
                 JOIN pg_attribute a ON a.attrelid = con.confrelid AND a.attnum = k.attnum) AS ref_columns
         FROM pg_constraint con
         JOIN pg_class c ON c.oid = con.conrelid
         JOIN pg_namespace n ON n.oid = c.relnamespace
         JOIN pg_class rc ON rc.oid = con.confrelid
         JOIN pg_namespace rn ON rn.oid = rc.relnamespace
        WHERE con.contype = 'f' AND n.nspname = ANY($1) AND rn.nspname = ANY($1)`,
      [this.exposed],
    );
    const foreignKeys: ForeignKey[] = fks.rows.map((f) => ({
      name: f.name,
      table: f.table,
      columns: f.columns,
      refTable: f.ref_table,
      refColumns: f.ref_columns,
    }));

    const functions = new Map<string, Fn>();
    const fns = await this.db.query(
      `SELECT n.nspname AS schema, p.proname AS name, p.proretset AS returns_set, format_type(p.prorettype, NULL) AS return_type,
              coalesce(p.proargnames, ARRAY[]::text[]) AS arg_names,
              coalesce(p.proargmodes::text[], ARRAY[]::text[]) AS arg_modes,
              coalesce((SELECT array_agg(format_type(t, NULL) ORDER BY o)
                          FROM unnest(p.proargtypes) WITH ORDINALITY AS u(t, o)), ARRAY[]::text[]) AS arg_types,
              obj_description(p.oid, 'pg_proc') AS comment
         FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
        WHERE n.nspname = ANY($1) AND p.prokind = 'f'`,
      [this.exposed],
    );
    for (const f of fns.rows) {
      // Input args are those with mode i/b/v (or all when modes is empty).
      const names: string[] = f.arg_names;
      const modes: string[] = f.arg_modes;
      const inputNames = modes.length ? names.filter((_, i) => ['i', 'b', 'v'].includes(modes[i])) : names;
      functions.set(f.name, {
        schema: f.schema,
        name: f.name,
        returnsSet: f.returns_set,
        returnType: f.return_type,
        args: (f.arg_types as string[]).map((type, i) => ({ name: inputNames[i] ?? `$${i + 1}`, type })),
        ...(parseDeprecation(f.comment) ? { deprecation: parseDeprecation(f.comment) } : {}),
      });
    }

    this.tables = tables;
    this.foreignKeys = foreignKeys;
    const enums = await this.db.query(
      `SELECT t.typname AS name, array_agg(e.enumlabel::text ORDER BY e.enumsortorder) AS labels
         FROM pg_type t JOIN pg_enum e ON e.enumtypid = t.oid JOIN pg_namespace n ON n.oid = t.typnamespace
        WHERE n.nspname = ANY($1) GROUP BY t.typname`,
      [this.exposed],
    );
    this.enums = new Map(enums.rows.map((r) => [r.name, r.labels]));
    this.functions = functions;
    this.loadedAt = Date.now();
    this.version++;
  }

  /** Look up a table, reloading once (at most every 2s) if it is unknown — e.g. created after boot. */
  async table(name: string): Promise<Table | undefined> {
    let t = this.tables.get(name);
    if (!t && Date.now() - this.loadedAt > 2000) {
      await this.load();
      t = this.tables.get(name);
    }
    return t;
  }

  async fn(name: string): Promise<Fn | undefined> {
    let f = this.functions.get(name);
    if (!f && Date.now() - this.loadedAt > 2000) {
      await this.load();
      f = this.functions.get(name);
    }
    return f;
  }
}
