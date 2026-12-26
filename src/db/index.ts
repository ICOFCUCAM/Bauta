import { AsyncLocalStorage } from 'node:async_hooks';
import pg from 'pg';
import { coreMigrationsDir, migrate, type AppliedMigration, type MigrationSource } from './migrate.js';

export type Role = 'anon' | 'authenticated' | 'service_role';

export interface Claims {
  sub?: string;
  role: Role;
  email?: string;
  [k: string]: unknown;
}

/**
 * Requests Studio's table editor makes in a schema the API doesn't expose run as the database
 * owner, like its SQL editor (gap batch 9): 'read' on a connection without the vault key, as
 * read-only SQL does. Keyed by the request's own claims object, so nothing else is affected.
 */
const OWNER = new WeakMap<object, 'read' | 'write'>();
export function runAsOwner(claims: Claims, mode: 'read' | 'write'): Claims {
  const own = { ...claims };
  OWNER.set(own, mode);
  return own;
}
export const ownerMode = (claims: Claims) => OWNER.get(claims);

/**
 * The branch a request works on (Studio's branch switcher). Only requests to the routes that
 * follow the switcher run inside it, and only for administrators; there, the main Database's
 * queries go to the branch's database instead. Writes that belong to the project (the audit log,
 * telemetry) leave it with onMain().
 */
export interface BranchContext {
  name: string;
  db: Database;
  /** The branch's schema cache (a SchemaCache; typed loosely to keep this module dependency-free). */
  schema: unknown;
}
export const branchContext = new AsyncLocalStorage<BranchContext>();
export const currentBranch = () => branchContext.getStore();
/** Run `fn` on the main database, even inside a branch-scoped request. */
export const onMain = <T>(fn: () => T): T => branchContext.exit(fn);

/**
 * Auth's requests (/auth/v1): with AUTH_DB_POOL_MAX set, their queries use Auth's own pool, so a
 * busy Data API can't take every connection sign-ins need (and the other way round).
 */
export const authScope = new AsyncLocalStorage<true>();

const optionsOf = (p: pg.Pool) => (p as unknown as { options: pg.PoolConfig }).options;

export class Database {
  private own: pg.Pool;
  /** The main database: inside a branch-scoped request its queries go to the branch (set by the server). */
  followsBranch = false;
  private connectionString: string;
  private plain?: pg.Pool;
  /** The SQL editor's own pool (see connectForPeople). */
  private people?: pg.Pool;
  /** The API login role's pool (DATABASE_API_URL): anon and authenticated requests run on it. */
  private api?: pg.Pool;
  /** The restricted SQL role's pool (DATABASE_SQL_URL): SQL from members without sql:owner. */
  private sqlLogin?: pg.Pool;
  /** Auth's own pool (AUTH_DB_POOL_MAX), used inside authScope. */
  private authPool?: pg.Pool;

  /** Observability hook: called after every query with its duration (design 07). */
  onQuery?: (sql: string, ms: number, error?: unknown) => void;
  /** The current request's W3C traceparent, put in application_name for request transactions (M3.4). */
  traceparent?: () => string | undefined;

  /**
   * `settings` are set on every connection at start-up (e.g. the vault key, design 10): they live
   * only in BautaBase's sessions, never in the database or its backups.
   */
  constructor(
    connectionString: string,
    max = 20,
    settings: Record<string, string> = {},
    /** Connection settings instead of a URL (a read replica's, whose password is kept apart). */
    poolConfig?: pg.PoolConfig,
  ) {
    this.connectionString = connectionString;
    const options = Object.entries(settings)
      .map(([k, v]) => `-c ${k}=${v.replace(/[\\ ]/g, (m) => `\\${m}`)}`)
      .join(' ');
    this.own = new pg.Pool({
      ...(poolConfig ?? { connectionString }),
      max,
      application_name: 'bauta',
      ...(options ? { options } : {}),
    });
    // An idle client losing its connection must not crash the process.
    this.own.on('error', () => {});
  }

  /** The pool queries use: the branch's inside a branch-scoped request, else this database's. */
  get pool(): pg.Pool {
    const b = this.followsBranch ? branchContext.getStore() : undefined;
    if (b && b.db !== this) return b.db.pool;
    return this.authPool && authScope.getStore() ? this.authPool : this.own;
  }

  /**
   * Resize the pools at runtime (DB_POOL_MAX): pg checks the limit each time it opens a
   * connection, so a larger pool applies at once and a smaller one as busy connections return.
   */
  setPoolMax(max: number) {
    optionsOf(this.own).max = max;
    if (this.api) optionsOf(this.api).max = max;
  }

  /** Give Auth its own pool of `max` connections (AUTH_DB_POOL_MAX), or share the main pool (0). */
  setAuthPoolMax(max: number) {
    if (max > 0 && this.authPool) optionsOf(this.authPool).max = max;
    else if (max > 0) {
      this.authPool = new pg.Pool({ ...optionsOf(this.own), max, application_name: 'bauta-auth' });
      this.authPool.on('error', () => {});
    } else if (this.authPool) {
      // Queries already running finish; the pool closes its connections as they are returned.
      const old = this.authPool;
      this.authPool = undefined;
      void old.end().catch(() => {});
    }
  }

  /** Connection counts of the main pool and Auth's own (when it has one). */
  poolStats() {
    const s = (p: pg.Pool) => ({
      max: optionsOf(p).max ?? 0,
      open: p.totalCount,
      idle: p.idleCount,
      waiting: p.waitingCount,
    });
    return { main: s(this.own), auth: this.authPool ? s(this.authPool) : null };
  }

  /** Apply core migrations, then the project's own migrations from `appDir` if given. */
  migrate(appDir?: string): Promise<AppliedMigration[]> {
    const sources: MigrationSource[] = [{ source: 'core', dir: coreMigrationsDir() }];
    if (appDir) sources.push({ source: 'app', dir: appDir });
    return migrate(this.pool, sources);
  }

  /**
   * Run `fn` inside a transaction that impersonates the request's role and
   * exposes its JWT claims to SQL (auth.uid(), auth.jwt()), so RLS applies.
   */
  async asUser<T>(
    claims: Claims,
    fn: (c: pg.PoolClient) => Promise<T>,
    opts: { readOnly?: boolean; searchPath?: string[] } = {},
  ): Promise<T> {
    const role: Role = ['anon', 'authenticated', 'service_role'].includes(claims.role) ? claims.role : 'anon';
    const owner = OWNER.get(claims);
    // anon and authenticated requests use the API login role when there is one: a role that owns
    // nothing and can only become anon or authenticated. SQL that escapes the request's role (an
    // injected set_config('role', …) or RESET ROLE in a function) then lands in a role without
    // rights, not in the project owner. Branch-scoped requests are administrators'.
    const api = !owner && role !== 'service_role' && !this.branchActive() ? this.api : undefined;
    const client = api
      ? await api.connect()
      : owner === 'read'
        ? await this.connectWithoutSecrets()
        : await this.pool.connect();
    try {
      // BEGIN and every setting in one message (M6.14): one round trip instead of up to five. The
      // simple protocol takes no parameters, so values are quoted with the driver's escapeLiteral; the
      // role is one of the three whitelisted above. set_config(..., true) is SET LOCAL.
      const settings: string[] = [];
      if (!owner)
        settings.push(
          `set_config('role', '${role}', true)`,
          `set_config('request.jwt.claims', ${client.escapeLiteral(JSON.stringify(claims))}, true)`,
        );
      settings.push(`set_config('statement_timeout', '15s', true)`);
      // The request's trace goes into application_name (pg_stat_activity, the server log's %a), so a
      // slow or locked query can be tied to its request.
      const tp = this.traceparent?.();
      if (tp && /^00-[0-9a-f]{32}-[0-9a-f]{16}-0[01]$/.test(tp))
        settings.push(`set_config('application_name', ${client.escapeLiteral(`bauta ${tp}`)}, true)`);
      if (opts.searchPath?.length)
        settings.push(
          `set_config('search_path', ${client.escapeLiteral(opts.searchPath.map((s) => ident(s)).join(', '))}, true)`,
        );
      await client.query(
        `${opts.readOnly || owner === 'read' ? 'BEGIN READ ONLY' : 'BEGIN'}; SELECT ${settings.join(', ')}`,
      );
      const result = await fn(this.timed(client));
      await client.query('COMMIT');
      return result;
    } catch (err) {
      await client.query('ROLLBACK').catch(() => {});
      throw err;
    } finally {
      client.release();
    }
  }

  async query<R extends pg.QueryResultRow = any>(text: string, params?: unknown[]): Promise<pg.QueryResult<R>> {
    if (!this.onQuery) return this.pool.query<R>(text, params);
    const t = performance.now();
    try {
      const r = await this.pool.query<R>(text, params);
      this.onQuery(text, performance.now() - t);
      return r;
    } catch (e) {
      this.onQuery(text, performance.now() - t, e);
      throw e;
    }
  }

  /** The client, with its queries reported to onQuery (the caller's queries inside asUser). */
  private timed(client: pg.PoolClient): pg.PoolClient {
    const hook = this.onQuery;
    if (!hook) return client;
    return new Proxy(client, {
      get(target, prop, receiver) {
        if (prop !== 'query') return Reflect.get(target, prop, receiver);
        return async (...args: unknown[]) => {
          const t = performance.now();
          const sql = typeof args[0] === 'string' ? args[0] : String((args[0] as { text?: string })?.text ?? '');
          try {
            const r = await (target.query as (...a: unknown[]) => Promise<unknown>)(...args);
            hook(sql, performance.now() - t);
            return r;
          } catch (e) {
            hook(sql, performance.now() - t, e);
            throw e;
          }
        };
      },
    });
  }

  /**
   * A connection without the start-up `settings` (no vault key), for SQL typed by people who may
   * only read: the vault's values can't be decrypted on it, whatever the query does. A small pool,
   * created on first use.
   */
  /**
   * Use a new connection string (a rotated password) for connections opened from now on. Open
   * connections stay as they are: PostgreSQL keeps sessions that logged in with the old password.
   */
  setConnectionString(url: string) {
    this.connectionString = url;
    const opts = (this.own as unknown as { options: pg.PoolConfig }).options;
    if (opts.connectionString !== undefined) opts.connectionString = url;
    if (this.plain) (this.plain as unknown as { options: pg.PoolConfig }).options.connectionString = url;
    if (this.people && optionsOf(this.people).connectionString !== undefined)
      optionsOf(this.people).connectionString = url;
    if (this.authPool && optionsOf(this.authPool).connectionString !== undefined)
      optionsOf(this.authPool).connectionString = url;
  }

  /**
   * Send every new query to another server (a database failover). Queries already running finish
   * on the old pool, which then closes; its idle connections are closed now.
   */
  switchTo(url: string) {
    const old = this.own;
    const oldPlain = this.plain;
    const oldPeople = this.people;
    this.people = undefined;
    const opts = (old as unknown as { options: pg.PoolConfig }).options;
    this.connectionString = url;
    this.own = new pg.Pool({ ...opts, connectionString: url });
    this.own.on('error', () => {});
    this.plain = undefined;
    if (this.api) {
      // The API login role follows to the same server; its own user and password stay.
      const apiOpts = (this.api as unknown as { options: pg.PoolConfig }).options;
      const next = new URL(String(apiOpts.connectionString));
      const to = new URL(url);
      next.host = to.host;
      const oldApi = this.api;
      this.api = new pg.Pool({ ...apiOpts, connectionString: next.toString() });
      this.api.on('error', () => {});
      void oldApi.end().catch(() => {});
    }
    if (this.authPool) {
      const oldAuth = this.authPool;
      this.authPool = new pg.Pool({ ...optionsOf(oldAuth), connectionString: url });
      this.authPool.on('error', () => {});
      void oldAuth.end().catch(() => {});
    }
    void old.end().catch(() => {});
    void oldPlain?.end().catch(() => {});
    void oldPeople?.end().catch(() => {});
  }

  /** Run `fn` as the project owner in a transaction that is always rolled back (to try something out). */
  async rolledBack<T>(fn: (c: pg.PoolClient) => Promise<T>): Promise<T> {
    const b = this.followsBranch ? branchContext.getStore() : undefined;
    if (b && b.db !== this) return b.db.rolledBack(fn);
    const c = await this.pool.connect();
    try {
      await c.query('BEGIN');
      return await fn(c);
    } finally {
      await c.query('ROLLBACK').catch(() => undefined);
      c.release();
    }
  }

  async connectWithoutSecrets(): Promise<pg.PoolClient> {
    const b = this.followsBranch ? branchContext.getStore() : undefined;
    if (b && b.db !== this) return b.db.connectWithoutSecrets();
    if (!this.plain) {
      this.plain = new pg.Pool({
        connectionString: this.connectionString,
        max: 4,
        application_name: 'bauta-readonly',
      });
      this.plain.on('error', () => {});
    }
    return resetOnRelease(await this.plain.connect());
  }

  /**
   * A connection for SQL that people type (the SQL editor), as the owner with the start-up
   * settings. It comes from a pool of its own, so whatever the SQL leaves on its session (SET ROLE,
   * search_path, set_config) can never reach BautaBase's own queries, and the session is reset when it
   * is returned.
   */
  async connectForPeople(): Promise<pg.PoolClient> {
    const b = this.followsBranch ? branchContext.getStore() : undefined;
    if (b && b.db !== this) return b.db.connectForPeople();
    if (!this.people) {
      const opts = optionsOf(this.own);
      this.people = new pg.Pool({ ...opts, max: 4, application_name: 'bauta-sql' });
      this.people.on('error', () => {});
    }
    return resetOnRelease(await this.people.connect());
  }

  private branchActive() {
    const b = this.followsBranch ? branchContext.getStore() : undefined;
    return !!b && b.db !== this;
  }

  /** Run anon and authenticated requests as the API login role at `url` (DATABASE_API_URL). */
  useApiLogin(url: string, max: number) {
    const opts = (this.own as unknown as { options: pg.PoolConfig }).options;
    this.api = new pg.Pool({
      connectionString: url,
      max,
      application_name: 'bauta-api',
      ...(opts.options ? { options: opts.options } : {}),
    });
    this.api.on('error', () => {});
  }

  /** Run SQL from members without sql:owner as the restricted login role at `url` (DATABASE_SQL_URL). */
  useSqlLogin(url: string) {
    this.sqlLogin = new pg.Pool({ connectionString: url, max: 4, application_name: 'bauta-sql-restricted' });
    this.sqlLogin.on('error', () => {});
  }

  get sqlLoginPool(): pg.Pool | undefined {
    return this.sqlLogin;
  }

  /**
   * A connection as the restricted SQL role, reset when returned; null without DATABASE_SQL_URL
   * (or on a branch database, which has no such role).
   */
  async connectRestricted(): Promise<pg.PoolClient | null> {
    const b = this.followsBranch ? branchContext.getStore() : undefined;
    if (b && b.db !== this) return b.db.connectRestricted();
    if (!this.sqlLogin) return null;
    return resetOnRelease(await this.sqlLogin.connect());
  }

  /** The API login role's pool, if there is one (for start-up checks). */
  get apiPool(): pg.Pool | undefined {
    return this.api;
  }

  async close() {
    await this.authPool?.end();
    await this.api?.end();
    await this.sqlLogin?.end();
    await this.plain?.end();
    await this.people?.end();
    return this.own.end();
  }
}

/**
 * Run `config` (one or several statements) keeping at most `maxRows + 1` rows of each result in
 * memory: the rest are read from the server and dropped. `rowCount` still counts every row, so a
 * caller can say the result was cut. The SQL editor uses it, so a SELECT over a large table can't
 * fill the server's memory.
 */
export function queryCapped(
  c: pg.PoolClient,
  config: pg.QueryConfig & { rowMode?: 'array'; queryMode?: 'extended' },
  maxRows: number,
): Promise<pg.QueryResult | pg.QueryResult[]> {
  class Capped extends pg.Query {
    handleDataRow(msg: unknown) {
      const r = (this as unknown as { _result: { rows: unknown[] } })._result;
      if (r.rows.length > maxRows) return;
      (pg.Query.prototype as unknown as { handleDataRow(m: unknown): void }).handleDataRow.call(this, msg);
    }
  }
  return new Promise((resolve, reject) => {
    const q = new Capped(config as never) as unknown as NodeJS.EventEmitter;
    q.on('end', (results: pg.QueryResult | pg.QueryResult[]) => resolve(results));
    q.on('error', reject);
    void c.query(q as never);
  });
}

/**
 * Make `release()` put the session back as it started: end any open transaction, then DISCARD ALL
 * (role, session authorization, settings set with SET or set_config, prepared statements, temporary
 * tables, LISTENs, advisory locks). Settings given at connection start-up are the session's
 * defaults, so they survive. If the reset fails the connection is closed instead of reused.
 */
export function resetOnRelease(c: pg.PoolClient): pg.PoolClient {
  const release = c.release.bind(c);
  let done = false;
  c.release = ((err?: Error | boolean) => {
    if (done) return;
    done = true;
    if (err) return release(err);
    c.query('ROLLBACK')
      .catch(() => undefined)
      .then(() => c.query('DISCARD ALL'))
      .then(
        () => release(),
        (e: Error) => release(e),
      );
  }) as typeof c.release;
  return c;
}

/** Quote a SQL identifier. Callers must still validate identifiers against the schema. */
export function ident(name: string): string {
  return '"' + name.replace(/"/g, '""') + '"';
}

/**
 * Why the API login role (DATABASE_API_URL) is unsafe to use, or null if it's fine. It must be a
 * member of anon and authenticated, and nothing more: no superuser, BYPASSRLS or CREATEROLE, no
 * membership in service_role, the project owner or any role that bypasses row level security, and
 * no objects of its own.
 */
export async function apiLoginProblem(db: Database): Promise<string | null> {
  const pool = db.apiPool;
  if (!pool) return null;
  const owner = (await db.query<{ u: string }>('SELECT current_user AS u')).rows[0].u;
  let c: pg.PoolClient;
  try {
    c = await pool.connect();
  } catch (e) {
    return `can't connect (${(e as Error).message})`;
  }
  try {
    const r = await c.query<{ me: string; bad: string[]; owns: number; missing: string[] }>(
      `SELECT current_user AS me,
              ARRAY(SELECT x.rolname::text FROM pg_roles x
                     WHERE (x.rolsuper OR x.rolbypassrls OR x.rolcreaterole OR x.rolname IN ('service_role', $1))
                       AND pg_has_role(current_user, x.oid, 'MEMBER') ORDER BY 1) AS bad,
              (SELECT count(*)::int FROM pg_class WHERE relowner = (SELECT oid FROM pg_roles WHERE rolname = current_user))
                + (SELECT count(*)::int FROM pg_namespace WHERE nspowner = (SELECT oid FROM pg_roles WHERE rolname = current_user))
                + (SELECT count(*)::int FROM pg_proc WHERE proowner = (SELECT oid FROM pg_roles WHERE rolname = current_user)) AS owns,
              ARRAY(SELECT r::text FROM unnest(ARRAY['anon', 'authenticated']) AS r
                     WHERE NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = r)
                        OR NOT pg_has_role(current_user, r, 'MEMBER')) AS missing`,
      [owner],
    );
    const { me, bad, owns, missing } = r.rows[0];
    if (me === owner) return 'it logs in as the same role as DATABASE_URL';
    if (bad.length) return `${me} can become ${bad.join(', ')}; it must only be a member of anon and authenticated`;
    if (owns) return `${me} owns ${owns} database object(s); the API login role must own nothing`;
    if (missing.length) return `${me} is not a member of ${missing.join(' and ')} (GRANT anon, authenticated TO ${me})`;
    return null;
  } finally {
    c.release();
  }
}

/** Schemas the restricted SQL role never gets rights on (BautaBase's own, and auth's internals). */
const SQL_ROLE_EXCLUDED =
  /^(bauta|bauta_.*|auth|sentinel|storage|realtime|vault|cron|pgmq|pgsodium|graphql|extensions|supabase_.*|pg_.*|information_schema)$/;

/**
 * Check the restricted SQL role (DATABASE_SQL_URL) and give it its rights: everything on the tables
 * and sequences of `schemas` (but not TRIGGER, whose functions would run with the rights of
 * whoever writes to the table, BautaBase's own services included), CREATE in them, read access to the
 * non-secret columns of auth.users and REFERENCES on auth.users(id). Nothing on bauta.*, auth's
 * internals, storage or sentinel. Run as the owner at every start; returns a problem, or null.
 */
export async function setupSqlLogin(
  db: Database,
  schemas: string[],
  warn: (message: string) => void = () => {},
): Promise<string | null> {
  const pool = db.sqlLoginPool;
  if (!pool) return null;
  const owner = (await db.query<{ u: string }>('SELECT current_user AS u')).rows[0].u;
  let c: pg.PoolClient;
  try {
    c = await pool.connect();
  } catch (e) {
    return `can't connect (${(e as Error).message})`;
  }
  let me: string;
  try {
    const r = await c.query<{ me: string; bad: string[] }>(
      `SELECT current_user AS me,
              ARRAY(SELECT x.rolname::text FROM pg_roles x
                     WHERE (x.rolsuper OR x.rolbypassrls OR x.rolcreaterole OR x.rolname IN ('service_role', $1))
                       AND pg_has_role(current_user, x.oid, 'MEMBER') ORDER BY 1) AS bad`,
      [owner],
    );
    me = r.rows[0].me;
    if (me === owner) return 'it logs in as the same role as DATABASE_URL';
    if (r.rows[0].bad.length)
      return `${me} can become ${r.rows[0].bad.join(', ')}; it must not be a superuser, the owner, service_role or a role that bypasses row level security`;
  } finally {
    c.release();
  }
  // The owner must be a member of the role, to see and manage what developers create.
  const member = await db.query<{ ok: boolean }>(`SELECT pg_has_role(current_user, $1, 'USAGE') AS ok`, [me]);
  if (!member.rows[0].ok) return `${owner} must be a member of ${me} (GRANT ${me} TO ${owner}, as a superuser)`;
  const r = ident(me);
  const sql: string[] = [];
  const skipped: string[] = [];
  for (const s of new Set(schemas)) {
    if (SQL_ROLE_EXCLUDED.test(s)) continue;
    const exists = await db.query(`SELECT 1 FROM pg_namespace WHERE nspname = $1`, [s]);
    if (!exists.rowCount) continue;
    const n = ident(s);
    // Table by table, not ON ALL TABLES: one table that belongs to another role (say, created with
    // psql as postgres) would fail the whole grant and stop the server from starting.
    const rels = await db.query<{ name: string; seq: boolean; mine: boolean }>(
      `SELECT format('%I.%I', n.nspname, c.relname) AS name, c.relkind = 'S' AS seq,
              pg_has_role(current_user, c.relowner, 'USAGE') AS mine
         FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE n.nspname = $1 AND c.relkind IN ('r', 'p', 'v', 'm', 'f', 'S')
        ORDER BY c.relname`,
      [s],
    );
    const tables = rels.rows.filter((x) => x.mine && !x.seq).map((x) => x.name);
    const seqs = rels.rows.filter((x) => x.mine && x.seq).map((x) => x.name);
    skipped.push(...rels.rows.filter((x) => !x.mine).map((x) => x.name));
    sql.push(`GRANT USAGE, CREATE ON SCHEMA ${n} TO ${r}`);
    for (let i = 0; i < tables.length; i += 500)
      sql.push(
        `GRANT SELECT, INSERT, UPDATE, DELETE, TRUNCATE, REFERENCES ON TABLE ${tables.slice(i, i + 500).join(', ')} TO ${r}`,
      );
    for (let i = 0; i < seqs.length; i += 500)
      sql.push(`GRANT USAGE, SELECT, UPDATE ON SEQUENCE ${seqs.slice(i, i + 500).join(', ')} TO ${r}`);
    sql.push(
      `ALTER DEFAULT PRIVILEGES IN SCHEMA ${n} GRANT SELECT, INSERT, UPDATE, DELETE, TRUNCATE, REFERENCES ON TABLES TO ${r}`,
      `ALTER DEFAULT PRIVILEGES IN SCHEMA ${n} GRANT USAGE, SELECT, UPDATE ON SEQUENCES TO ${r}`,
      // What developers create is reachable by service_role requests, as the owner's tables are.
      `ALTER DEFAULT PRIVILEGES FOR ROLE ${r} IN SCHEMA ${n} GRANT ALL ON TABLES TO service_role`,
      `ALTER DEFAULT PRIVILEGES FOR ROLE ${r} IN SCHEMA ${n} GRANT ALL ON SEQUENCES TO service_role`,
    );
  }
  const cols = await db.query<{ c: string }>(
    `SELECT attname AS c FROM pg_attribute
      WHERE attrelid = 'auth.users'::regclass AND attnum > 0 AND NOT attisdropped
        AND attname !~ '(password|secret|token|hash|_enc$)' ORDER BY attnum`,
  );
  sql.push(
    `GRANT USAGE ON SCHEMA auth TO ${r}`,
    `GRANT SELECT (${cols.rows.map((x) => ident(x.c)).join(', ')}) ON auth.users TO ${r}`,
    `GRANT REFERENCES (id) ON auth.users TO ${r}`,
  );
  const client = await db.pool.connect();
  try {
    await client.query('BEGIN');
    for (const q of sql) await client.query(q);
    await client.query('COMMIT');
  } catch (e) {
    await client.query('ROLLBACK').catch(() => {});
    return `granting its rights failed: ${(e as Error).message}`;
  } finally {
    client.release();
  }
  if (skipped.length)
    warn(
      `DATABASE_SQL_URL: ${me} was given no rights on ${skipped.length} table(s) owned by roles ${owner} can't grant for: ${skipped.slice(0, 10).join(', ')}${skipped.length > 10 ? ', …' : ''}. Grant them as their owner if SQL from members should reach them.`,
    );
  return null;
}
