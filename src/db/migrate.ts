import { createHash } from 'node:crypto';
import { readFile, readdir } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type pg from 'pg';

/** Advisory lock key that serializes migrations when several instances boot at once. */
const LOCK_KEY = 727271;
const NAME_RE = /^(\d{4,})_[a-z0-9_]+\.sql$/;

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

async function listMigrations(dir: string) {
  const files = (await readdir(dir)).filter((f) => f.endsWith('.sql')).sort();
  const bad = files.filter((f) => !NAME_RE.test(f));
  if (bad.length) {
    throw new MigrationError(`Migration files must be named NNNN_description.sql; invalid: ${bad.join(', ')}`);
  }
  return Promise.all(
    files.map(async (name) => {
      const sql = await readFile(path.join(dir, name), 'utf8');
      return { name, sql, checksum: createHash('sha256').update(sql).digest('hex') };
    }),
  );
}

/**
 * Apply pending migrations in order, each in its own transaction, and record
 * them with a checksum. Editing an already-applied migration is refused so
 * environments can never silently drift apart.
 */
export async function migrate(pool: pg.Pool, sources: MigrationSource[]): Promise<AppliedMigration[]> {
  const client = await pool.connect();
  const applied: AppliedMigration[] = [];
  try {
    await client.query('SELECT pg_advisory_lock($1)', [LOCK_KEY]);
    await client.query(`
      CREATE SCHEMA IF NOT EXISTS stopalava;
      CREATE TABLE IF NOT EXISTS stopalava.schema_migrations (
        source      text NOT NULL,
        name        text NOT NULL,
        checksum    text NOT NULL,
        applied_at  timestamptz NOT NULL DEFAULT now(),
        PRIMARY KEY (source, name)
      );
      REVOKE ALL ON SCHEMA stopalava FROM PUBLIC;
    `);
    const done = new Map<string, string>(
      (await client.query(`SELECT source, name, checksum FROM stopalava.schema_migrations`)).rows.map((r) => [
        `${r.source}/${r.name}`,
        r.checksum,
      ]),
    );

    for (const { source, dir } of sources) {
      for (const m of await listMigrations(dir)) {
        const key = `${source}/${m.name}`;
        const previous = done.get(key);
        if (previous) {
          if (previous !== m.checksum) {
            throw new MigrationError(
              `Migration ${key} was modified after it was applied. Create a new migration instead of editing an applied one.`,
            );
          }
          continue;
        }
        try {
          await client.query('BEGIN');
          await client.query(m.sql);
          await client.query(`INSERT INTO stopalava.schema_migrations (source, name, checksum) VALUES ($1, $2, $3)`, [
            source,
            m.name,
            m.checksum,
          ]);
          await client.query('COMMIT');
          applied.push({ source, name: m.name });
        } catch (e) {
          await client.query('ROLLBACK').catch(() => {});
          const hint = (e as { hint?: string }).hint;
          throw new MigrationError(`Migration ${key} failed: ${(e as Error).message}${hint ? ` (${hint})` : ''}`);
        }
      }
    }
    return applied;
  } finally {
    await client.query('SELECT pg_advisory_unlock($1)', [LOCK_KEY]).catch(() => {});
    client.release();
  }
}
