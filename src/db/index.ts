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

  constructor(connectionString: string, max = 20) {
    this.pool = new pg.Pool({ connectionString, max, application_name: 'stopalava' });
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
  async asUser<T>(claims: Claims, fn: (c: pg.PoolClient) => Promise<T>): Promise<T> {
    const role: Role = ['anon', 'authenticated', 'service_role'].includes(claims.role) ? claims.role : 'anon';
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      await client.query(`SET LOCAL ROLE ${role}`); // role is whitelisted above
      await client.query(`SELECT set_config('request.jwt.claims', $1, true)`, [JSON.stringify(claims)]);
      await client.query(`SET LOCAL statement_timeout = '15s'`);
      const result = await fn(client);
      await client.query('COMMIT');
      return result;
    } catch (err) {
      await client.query('ROLLBACK').catch(() => {});
      throw err;
    } finally {
      client.release();
    }
  }

  query<R extends pg.QueryResultRow = any>(text: string, params?: unknown[]) {
    return this.pool.query<R>(text, params);
  }

  close() {
    return this.pool.end();
  }
}

/** Quote a SQL identifier. Callers must still validate identifiers against the schema. */
export function ident(name: string): string {
  return '"' + name.replace(/"/g, '""') + '"';
}
