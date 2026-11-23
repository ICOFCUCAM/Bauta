import { createHash } from 'node:crypto';
import { readFile, readdir } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type pg from 'pg';

/** Advisory lock key that serializes migrations when several instances boot at once. */
const LOCK_KEY = 727271;
export const MIGRATION_NAME_RE = /^(\d{4,})_[a-z0-9_]+\.sql$/;
const NAME_RE = MIGRATION_NAME_RE;

export interface MigrationSource {
  /** `core` for Stopalava's own schema, `app` for the project's migrations. */
  source: 'core' | 'app';
  dir: string;
}

export interface AppliedMigration {
  source: string;
  name: string;
}

export class MigrationError extends Error {}

export function coreMigrationsDir(): string {
  const here = path.dirname(fileURLToPath(import.meta.url));
  // Resolves from both src/db (tsx) and dist/db (compiled).
  return path.resolve(here, '..', '..', 'migrations');
}

export const checksumOf = (sql: string) => createHash('sha256').update(sql).digest('hex');

export interface MigrationFile {
  name: string;
  sql: string;
  checksum: string;
}

export async function listMigrations(dir: string): Promise<MigrationFile[]> {
  const files = (await readdir(dir)).filter((f) => f.endsWith('.sql')).sort();
  const bad = files.filter((f) => !NAME_RE.test(f));
  if (bad.length) {
    throw new MigrationError(`Migration files must be named NNNN_description.sql; invalid: ${bad.join(', ')}`);
  }
  return Promise.all(
    files.map(async (name) => {
      const sql = await readFile(path.join(dir, name), 'utf8');
      return { name, sql, checksum: checksumOf(sql) };
    }),
  );
}

const ENSURE_TABLE = `
  CREATE SCHEMA IF NOT EXISTS stopalava;
  CREATE TABLE IF NOT EXISTS stopalava.schema_migrations (
    source      text NOT NULL,
    name        text NOT NULL,
    checksum    text NOT NULL,
    applied_at  timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (source, name)
  );
  REVOKE ALL ON SCHEMA stopalava FROM PUBLIC;
`;

export interface ApplyResult {
  applied: AppliedMigration[];
  /** Dry run: what would have been applied (all of it was rolled back). */
  wouldApply: string[];
  unchanged: number;
}

/**
 * Apply pending migrations in order, each in its own transaction, and record
 * them with a checksum. Editing an already-applied migration is refused so
 * environments can never silently drift apart.
 *
 * With `dryRun`, every pending migration runs in one transaction that is rolled back: it proves
 * they apply on this database, without changing it.
 */
export async function applyMigrations(
  pool: pg.Pool,
  sets: { source: 'core' | 'app'; files: MigrationFile[] }[],
  opts: { dryRun?: boolean } = {},
): Promise<ApplyResult> {
  const client = await pool.connect();
  const result: ApplyResult = { applied: [], wouldApply: [], unchanged: 0 };
  try {
    await client.query('SELECT pg_advisory_lock($1)', [LOCK_KEY]);
    await client.query(ENSURE_TABLE);
    const done = new Map<string, string>(
      (await client.query(`SELECT source, name, checksum FROM stopalava.schema_migrations`)).rows.map((r) => [
        `${r.source}/${r.name}`,
        r.checksum,
      ]),
    );
    if (opts.dryRun) await client.query('BEGIN');
    for (const { source, files } of sets) {
      for (const m of [...files].sort((a, b) => (a.name < b.name ? -1 : 1))) {
        if (!NAME_RE.test(m.name))
          throw new MigrationError(`Migration files must be named NNNN_description.sql; invalid: ${m.name}`);
        const key = `${source}/${m.name}`;
        const previous = done.get(key);
        if (previous) {
          if (previous !== m.checksum) {
            throw new MigrationError(
              `Migration ${key} was modified after it was applied. Create a new migration instead of editing an applied one.`,
            );
          }
          result.unchanged++;
          continue;
        }
        try {
          if (opts.dryRun) await client.query(`SAVEPOINT m`);
          else await client.query('BEGIN');
          await client.query(m.sql);
          await client.query(`INSERT INTO stopalava.schema_migrations (source, name, checksum) VALUES ($1, $2, $3)`, [
            source,
            m.name,
            m.checksum,
          ]);
          if (opts.dryRun) {
            await client.query(`RELEASE SAVEPOINT m`);
            result.wouldApply.push(m.name);
          } else {
            await client.query('COMMIT');
            result.applied.push({ source, name: m.name });
          }
        } catch (e) {
          await client.query('ROLLBACK').catch(() => {});
          const hint = (e as { hint?: string }).hint;
          const pos = (e as { position?: string }).position;
          const line = pos ? ` at line ${m.sql.slice(0, Number(pos)).split('\n').length}` : '';
          throw new MigrationError(
            `Migration ${key} failed${line}: ${(e as Error).message}${hint ? ` (${hint})` : ''}`,
          );
        }
      }
    }
    if (opts.dryRun) await client.query('ROLLBACK');
    return result;
  } catch (e) {
    if (opts.dryRun) await client.query('ROLLBACK').catch(() => {});
    throw e;
  } finally {
    await client.query('SELECT pg_advisory_unlock($1)', [LOCK_KEY]).catch(() => {});
    client.release();
  }
}

/** Apply the migrations found in each source's folder. */
export async function migrate(pool: pg.Pool, sources: MigrationSource[]): Promise<AppliedMigration[]> {
  const sets = [];
  for (const { source, dir } of sources) sets.push({ source, files: await listMigrations(dir) });
  return (await applyMigrations(pool, sets)).applied;
}
