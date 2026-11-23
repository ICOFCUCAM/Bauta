import pg from 'pg';
import { readFile, readdir } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

export type Role = 'anon' | 'authenticated' | 'service_role';

export interface Claims {
  sub?: string;
  role: Role;
  email?: string;
  [k: string]: unknown;
}

export class Database {
  readonly pool: pg.Pool;

  constructor(connectionString: string) {
    this.pool = new pg.Pool({ connectionString, max: 20 });
  }

  async migrate(): Promise<void> {
    const here = path.dirname(fileURLToPath(import.meta.url));
    // Works from both src/db (tsx) and dist/db (compiled).
    const sqlDir = path.resolve(here, '..', '..', 'sql');
    const files = (await readdir(sqlDir)).filter((f) => f.endsWith('.sql')).sort();
    const client = await this.pool.connect();
    try {
      // Serialize concurrent boots of multiple instances.
      await client.query('SELECT pg_advisory_lock(727271)');
      for (const f of files) {
        await client.query(await readFile(path.join(sqlDir, f), 'utf8'));
      }
    } finally {
      await client.query('SELECT pg_advisory_unlock(727271)').catch(() => {});
      client.release();
    }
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
