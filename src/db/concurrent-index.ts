import type { Database } from './index.js';

/**
 * Build an index without blocking writes (M6.13): CREATE INDEX CONCURRENTLY, in the background,
 * at most one build per index name on this server. A build another server started is left to it.
 * An invalid index (a concurrent build that failed or was cancelled) is dropped concurrently and
 * built again. Readers don't wait: until the index is valid the planner simply doesn't use it.
 */
export class ConcurrentIndexes {
  private running = new Map<string, Promise<void>>();
  private valid = new Set<string>();
  /** The last failure per index, for diagnostics. */
  readonly failures = new Map<string, string>();

  constructor(
    private db: Database,
    private log: (msg: string) => void = () => {},
  ) {}

  /** Start building `schema.name` with `definition` (the part after `ON`) unless it exists and is valid. */
  ensure(schema: string, name: string, definition: string): Promise<void> {
    if (!/^[a-z_][a-z0-9_]*$/.test(name) || !/^[a-z_][a-z0-9_]*$/.test(schema))
      return Promise.reject(new Error(`invalid index name ${schema}.${name}`));
    const key = `${schema}.${name}`;
    if (this.valid.has(key)) return Promise.resolve();
    const existing = this.running.get(key);
    if (existing) return existing;
    const run = this.build(schema, name, definition)
      .catch((e) => {
        this.failures.set(key, (e as Error).message);
        this.log(`index ${key}: build failed: ${(e as Error).message}`);
      })
      .finally(() => this.running.delete(key));
    this.running.set(key, run);
    return run;
  }

  /** Forget what is known (after an extension was installed or removed). */
  reset() {
    this.valid.clear();
  }

  /** Wait for a build of this index running on this server, if any. */
  async settled(schema: string, name: string) {
    await this.running.get(`${schema}.${name}`);
  }

  /** Drop the index without blocking writes to its table. */
  async drop(schema: string, name: string) {
    if (!/^[a-z_][a-z0-9_]*$/.test(name) || !/^[a-z_][a-z0-9_]*$/.test(schema))
      throw new Error(`invalid index name ${schema}.${name}`);
    await this.settled(schema, name);
    await this.ddl(`DROP INDEX CONCURRENTLY IF EXISTS "${schema}"."${name}"`);
    this.valid.delete(`${schema}.${name}`);
  }

  /** Whether a build of this index is running on this server. */
  building(schema: string, name: string) {
    return this.running.has(`${schema}.${name}`);
  }

  private async state(schema: string, name: string): Promise<'valid' | 'invalid' | 'building' | 'missing'> {
    const r = await this.db.query<{ indisvalid: boolean; indisready: boolean; building: boolean }>(
      `SELECT i.indisvalid, i.indisready,
              EXISTS (SELECT 1 FROM pg_stat_progress_create_index p WHERE p.index_relid = c.oid) AS building
         FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace JOIN pg_index i ON i.indexrelid = c.oid
        WHERE n.nspname = $1 AND c.relname = $2`,
      [schema, name],
    );
    const row = r.rows[0];
    if (!row) return 'missing';
    if (row.indisvalid) return 'valid';
    return row.building ? 'building' : 'invalid';
  }

  /** A build can take long: its own connection, with no statement timeout (outside a transaction, as CONCURRENTLY needs). */
  private async ddl(sql: string) {
    const c = await this.db.pool.connect();
    try {
      await c.query(`SET statement_timeout = 0`);
      await c.query(sql);
    } finally {
      await c.query(`RESET statement_timeout`).catch(() => {});
      c.release();
    }
  }

  private async build(schema: string, name: string, definition: string) {
    const key = `${schema}.${name}`;
    let state = await this.state(schema, name);
    if (state === 'building') return; // another server (or session) is building it
    if (state === 'invalid') {
      this.log(`index ${key}: replacing an invalid index left by an earlier build`);
      await this.ddl(`DROP INDEX CONCURRENTLY IF EXISTS "${schema}"."${name}"`);
      state = 'missing';
    }
    if (state === 'missing') await this.ddl(`CREATE INDEX CONCURRENTLY IF NOT EXISTS "${name}" ON ${definition}`);
    if ((await this.state(schema, name)) === 'valid') {
      this.valid.add(key);
      this.failures.delete(key);
    }
  }
}
