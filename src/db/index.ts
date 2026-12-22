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

export class Database {
  private own: pg.Pool;
  /** The main database: inside a branch-scoped request its queries go to the branch (set by the server). */
  followsBranch = false;
  private connectionString: string;
  private plain?: pg.Pool;

  /** Observability hook: called after every query with its duration (design 07). */
  onQuery?: (sql: string, ms: number, error?: unknown) => void;

  /**
   * `settings` are set on every connection at start-up (e.g. the vault key, design 10): they live
   * only in Bauta's sessions, never in the database or its backups.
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
    return b && b.db !== this ? b.db.pool : this.own;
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
    const client = owner === 'read' ? await this.connectWithoutSecrets() : await this.pool.connect();
    try {
      await client.query(opts.readOnly || owner === 'read' ? 'BEGIN READ ONLY' : 'BEGIN');
      if (!owner) {
        await client.query(`SET LOCAL ROLE ${role}`); // role is whitelisted above
        await client.query(`SELECT set_config('request.jwt.claims', $1, true)`, [JSON.stringify(claims)]);
      }
      await client.query(`SET LOCAL statement_timeout = '15s'`);
      if (opts.searchPath?.length)
        await client.query(`SET LOCAL search_path TO ${opts.searchPath.map((s) => ident(s)).join(', ')}`);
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
  }

  /**
   * Send every new query to another server (a database failover). Queries already running finish
   * on the old pool, which then closes; its idle connections are closed now.
   */
  switchTo(url: string) {
    const old = this.own;
    const oldPlain = this.plain;
    const opts = (old as unknown as { options: pg.PoolConfig }).options;
    this.connectionString = url;
    this.own = new pg.Pool({ ...opts, connectionString: url });
    this.own.on('error', () => {});
    this.plain = undefined;
    void old.end().catch(() => {});
    void oldPlain?.end().catch(() => {});
  }

  connectWithoutSecrets(): Promise<pg.PoolClient> {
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
    return this.plain.connect();
  }

  async close() {
    await this.plain?.end();
    return this.own.end();
  }
}

/** Quote a SQL identifier. Callers must still validate identifiers against the schema. */
export function ident(name: string): string {
  return '"' + name.replace(/"/g, '""') + '"';
}
