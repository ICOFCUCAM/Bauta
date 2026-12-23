// @ts-check
/**
 * SQL builders for database roles (Database → Roles), without browser dependencies so they can
 * be tested on a real database.
 */

/** @param {string} name */
const qi = (name) => '"' + String(name).replace(/"/g, '""') + '"';
/** @param {string} s */
const lit = (s) => `'${String(s).replace(/'/g, "''")}'`;

/**
 * CREATE ROLE for the "New role" form. Only roles that exist (`names`) are granted to it.
 * @param {{ name: string; login?: boolean; password?: string; member_of?: string }} r
 * @param {string[]} names
 */
export function newRoleSql(r, names) {
  const parents = String(r.member_of ?? '')
    .split(',')
    .map((x) => x.trim())
    .filter((x) => names.includes(x));
  return [
    `CREATE ROLE ${qi(r.name)} ${r.login ? 'LOGIN' : 'NOLOGIN'}${r.login && r.password ? ` PASSWORD ${lit(r.password)}` : ''};`,
    ...parents.map((p) => `GRANT ${qi(p)} TO ${qi(r.name)};`),
  ].join('\n');
}

/**
 * ALTER ROLE for the "Edit role" form: only what changed. CREATEDB, CREATEROLE and BYPASSRLS need
 * a superuser (or, on PostgreSQL 16, those attributes on the role doing it), even when set to what
 * they already are. Empty when nothing changed.
 * @param {any} r the role as GET /admin/v1/database/roles lists it
 * @param {any} v the form's values
 * @returns {string}
 */
export function editRoleSql(r, v) {
  const flag = (/** @type {string} */ key, /** @type {string} */ word) =>
    Boolean(v[key]) !== Boolean(r[key]) ? (v[key] ? word : `NO${word}`) : null;
  const limit = v.connection_limit === '' || v.connection_limit === undefined ? -1 : Number(v.connection_limit);
  const until = v.valid_until ? String(v.valid_until) : '';
  const attrs = [
    flag('login', 'LOGIN'),
    flag('createdb', 'CREATEDB'),
    flag('createrole', 'CREATEROLE'),
    flag('bypassrls', 'BYPASSRLS'),
    flag('inherit', 'INHERIT'),
    Number.isFinite(limit) && limit !== Number(r.connection_limit ?? -1) ? `CONNECTION LIMIT ${limit}` : null,
    until !== (r.valid_until ? String(r.valid_until).slice(0, 10) : '')
      ? `VALID UNTIL ${until ? lit(until) : "'infinity'"}`
      : null,
  ].filter(Boolean);
  const sql = attrs.length ? [`ALTER ROLE ${qi(r.name)} ${attrs.join(' ')};`] : [];
  if (v.name !== r.name) sql.push(`ALTER ROLE ${qi(r.name)} RENAME TO ${qi(v.name)};`);
  return sql.join('\n');
}
