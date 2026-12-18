import pg from 'pg';
import { coreMigrationsDir, migrate, type AppliedMigration, type MigrationSource } from './migrate.js';

export type Role = 'anon' | 'authenticated' | 'service_role';

export interface Claims {
  sub?: string;
  role: Role;
  email?: string;
  [k: string]: unknown;
}

export class Database {
  readonly pool: pg.Pool;
  private readonly connectionString: string;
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
    this.pool = new pg.Pool({
      ...(poolConfig ?? { connectionString }),
      max,
      application_name: 'bauta',
      ...(options ? { options } : {}),
    });
    // An idle client losing its connection must not crash the process.
    this.pool.on('error', () => {});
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
  async asUser<T>(claims: Claims, fn: (c: pg.PoolClient) => Promise<T>, opts: { readOnly?: boolean } = {}): Promise<T> {
    const role: Role = ['anon', 'authenticated', 'service_role'].includes(claims.role) ? claims.role : 'anon';
    const client = await this.pool.connect();
    try {
      await client.query(opts.readOnly ? 'BEGIN READ ONLY' : 'BEGIN');
      await client.query(`SET LOCAL ROLE ${role}`); // role is whitelisted above
      await client.query(`SELECT set_config('request.jwt.claims', $1, true)`, [JSON.stringify(claims)]);
      await client.query(`SET LOCAL statement_timeout = '15s'`);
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
  connectWithoutSecrets(): Promise<pg.PoolClient> {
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
    return this.pool.end();
  }
}

/** Quote a SQL identifier. Callers must still validate identifiers against the schema. */
export function ident(name: string): string {
  return '"' + name.replace(/"/g, '""') + '"';
}
