// @ts-check
/**
 * SQL builders for enum changes, without browser dependencies so they can be tested on a real
 * database.
 */

/** @param {string} name */
const qi = (name) => '"' + String(name).replace(/"/g, '""') + '"';
/** @param {string} s */
const lit = (s) => `'${String(s).replace(/'/g, "''")}'`;
const sqlName = (/** @type {string} */ schema, /** @type {string} */ name) => `${qi(schema)}.${qi(name)}`;

/**
 * The SQL that removes `value` from enum `t` (PostgreSQL can't drop an enum value).
 * @param {{ schema: string; name: string; values: string[] }} t
 * @param {string} value
 */
export function removeEnumValueSql(t, value) {
  const full = sqlName(t.schema, t.name);
  const old = `${t.name}__old`;
  const keep = t.values.filter((/** @type {string} */ x) => x !== value);
  // The old type as a default expression names it: "schema"."name__old", schema.name__old or bare.
  const re = (/** @type {string} */ x) => x.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const oldRef = `(${re(qi(t.schema))}\\.|\\m${re(t.schema)}\\.)?(${re(qi(old))}|\\m${re(old)}\\M)`;
  return `ALTER TYPE ${full} RENAME TO ${qi(old)};
CREATE TYPE ${full} AS ENUM (${keep.map(lit).join(', ')});
DO $$
DECLARE
  r record;
  nt text := ${lit(full)};
  ot regtype := ${lit(`${qi(t.schema)}.${qi(old)}`)}::regtype;
BEGIN
  -- Columns of the type and of arrays of it; a default is dropped, then put back converted.
  FOR r IN SELECT n.nspname, c.relname, a.attname, a.atttypid = ot AS scalar, pg_get_expr(d.adbin, d.adrelid) AS def
             FROM pg_attribute a JOIN pg_class c ON c.oid = a.attrelid JOIN pg_namespace n ON n.oid = c.relnamespace
             LEFT JOIN pg_attrdef d ON d.adrelid = a.attrelid AND d.adnum = a.attnum
            WHERE a.atttypid IN (ot, (SELECT typarray FROM pg_type WHERE oid = ot))
              AND NOT a.attisdropped AND a.attnum > 0 AND c.relkind IN ('r', 'p') LOOP
    IF r.def IS NOT NULL THEN
      EXECUTE format('ALTER TABLE %I.%I ALTER COLUMN %I DROP DEFAULT', r.nspname, r.relname, r.attname);
    END IF;
    IF r.scalar THEN
      EXECUTE format('ALTER TABLE %I.%I ALTER COLUMN %I TYPE %s USING %I::text::%s', r.nspname, r.relname, r.attname, nt, r.attname, nt);
    ELSE
      EXECUTE format('ALTER TABLE %I.%I ALTER COLUMN %I TYPE %s[] USING %I::text[]::%s[]', r.nspname, r.relname, r.attname, nt, r.attname, nt);
    END IF;
    IF r.def IS NOT NULL THEN
      -- The default names the old type in its casts ('x'::mood__old): point those at the new one.
      EXECUTE format('ALTER TABLE %I.%I ALTER COLUMN %I SET DEFAULT %s', r.nspname, r.relname, r.attname,
        regexp_replace(r.def, ${lit(oldRef)}, nt, 'g'));
    END IF;
  END LOOP;
END $$;
DROP TYPE ${sqlName(t.schema, old)};`;
}
