import { createHash } from 'node:crypto';
import { readFile, readdir } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type pg from 'pg';
import { legacyText } from '../legacy-name.js';

/** Advisory lock key that serializes migrations when several instances boot at once. */
const LOCK_KEY = 727271;
export const MIGRATION_NAME_RE = /^(\d{4,})_[a-z0-9_]+\.sql$/;
const NAME_RE = MIGRATION_NAME_RE;

export interface MigrationSource {
  /** `core` for BautaBase's own schema, `app` for the project's migrations. */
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

export async function listMigrations(dir: string): Promise<(MigrationFile & { down?: string })[]> {
  const all = (await readdir(dir)).filter((f) => f.endsWith('.sql')).sort();
  // NNNN_name.down.sql undoes NNNN_name.sql (kept for rollbacks; never applied on its own).
  const downs = new Set(all.filter((f) => f.endsWith('.down.sql')));
  const files = all.filter((f) => !downs.has(f));
  const bad = files.filter((f) => !NAME_RE.test(f));
  if (bad.length) {
    throw new MigrationError(`Migration files must be named NNNN_description.sql; invalid: ${bad.join(', ')}`);
  }
  const orphan = [...downs].filter((d) => !files.includes(d.replace(/\.down\.sql$/, '.sql')));
  if (orphan.length) throw new MigrationError(`Down migrations without a migration: ${orphan.join(', ')}`);
  return Promise.all(
    files.map(async (name) => {
      const sql = await readFile(path.join(dir, name), 'utf8');
      const downName = name.replace(/\.sql$/, '.down.sql');
      const down = downs.has(downName) ? await readFile(path.join(dir, downName), 'utf8') : undefined;
      return { name, sql, checksum: checksumOf(sql), ...(down !== undefined ? { down } : {}) };
    }),
  );
}

/**
 * Databases created before the rename from Stopalava to BautaBase: rename the `stopalava` schema to
 * `bauta`, and the functions, triggers and constraints that name it, in one transaction. Runs
 * once (when `stopalava` exists and `bauta` doesn't). Objects this role can't change (owned by
 * another role, or event triggers without superuser rights) are reported as warnings.
 */
const RENAME_LEGACY = `
DO $rename$
DECLARE
  r record;
  fix constant text[] := ARRAY['STOPALAVA', 'Stopalava', 'stopalava'];
  def text;
BEGIN
  IF to_regnamespace('stopalava') IS NULL OR to_regnamespace('bauta') IS NOT NULL THEN
    RETURN;
  END IF;
  ALTER SCHEMA stopalava RENAME TO bauta;
  FOR r IN
    SELECT p.oid, p.oid::regprocedure AS sig FROM pg_proc p
     WHERE p.prokind IN ('f', 'p') AND pg_get_functiondef(p.oid) ~* 'stopalava'
       AND p.pronamespace NOT IN ('pg_catalog'::regnamespace, 'information_schema'::regnamespace)
       AND NOT EXISTS (SELECT 1 FROM pg_depend d WHERE d.classid = 'pg_proc'::regclass AND d.objid = p.oid AND d.deptype = 'e')
  LOOP
    def := replace(replace(replace(pg_get_functiondef(r.oid), fix[1], 'BAUTA'), fix[2], 'BautaBase'), fix[3], 'bauta');
    BEGIN
      EXECUTE def;
    EXCEPTION WHEN insufficient_privilege THEN
      RAISE WARNING 'BautaBase rename: could not update function % (not its owner)', r.sig;
    END;
  END LOOP;
  FOR r IN
    SELECT t.tgname, t.tgrelid::regclass AS tbl FROM pg_trigger t WHERE NOT t.tgisinternal AND left(t.tgname, 10) = 'stopalava_'
  LOOP
    BEGIN
      EXECUTE format('ALTER TRIGGER %I ON %s RENAME TO %I', r.tgname, r.tbl, 'bauta' || substr(r.tgname, 10));
    EXCEPTION WHEN insufficient_privilege THEN
      RAISE WARNING 'BautaBase rename: could not rename trigger % on %', r.tgname, r.tbl;
    END;
  END LOOP;
  FOR r IN SELECT evtname FROM pg_event_trigger WHERE left(evtname, 10) = 'stopalava_' LOOP
    BEGIN
      EXECUTE format('ALTER EVENT TRIGGER %I RENAME TO %I', r.evtname, 'bauta' || substr(r.evtname, 10));
    EXCEPTION WHEN insufficient_privilege THEN
      RAISE WARNING 'BautaBase rename: could not rename event trigger % (needs a superuser)', r.evtname;
    END;
  END LOOP;
  FOR r IN
    SELECT c.conname, c.conrelid::regclass AS tbl, pg_get_constraintdef(c.oid) AS def
      FROM pg_constraint c WHERE c.contype = 'c' AND pg_get_constraintdef(c.oid) ~* 'stopalava'
  LOOP
    BEGIN
      EXECUTE format('ALTER TABLE %s DROP CONSTRAINT %I, ADD CONSTRAINT %I %s', r.tbl, r.conname, r.conname,
        replace(replace(replace(r.def, fix[1], 'BAUTA'), fix[2], 'BautaBase'), fix[3], 'bauta'));
    EXCEPTION WHEN insufficient_privilege THEN
      RAISE WARNING 'BautaBase rename: could not update constraint % on %', r.conname, r.tbl;
    END;
  END LOOP;
END
$rename$;
`;

const ENSURE_TABLE = `
  CREATE SCHEMA IF NOT EXISTS bauta;
  CREATE TABLE IF NOT EXISTS bauta.schema_migrations (
    source      text NOT NULL,
    name        text NOT NULL,
    checksum    text NOT NULL,
    applied_at  timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (source, name)
  );
  REVOKE ALL ON SCHEMA bauta FROM PUBLIC;
`;

export interface ApplyResult {
  applied: AppliedMigration[];
  /** Dry run: what would have been applied (all of it was rolled back). */
  wouldApply: string[];
  unchanged: number;
  /** Dry run with apiSchemas: what the pending migrations do to API clients (M6.1). */
  apiImpact?: import('../schema/api-impact.js').ApiImpact;
}

/** The catalog snapshot inside an open transaction, without ending it (and without leaving search_path changed). */
async function snapshotHere(client: pg.PoolClient) {
  const { SNAPSHOT_SQL } = await import('../schema/catalog.js');
  await client.query('SAVEPOINT api_snapshot');
  try {
    await client.query(`SET LOCAL search_path TO ''`);
    return (await client.query(SNAPSHOT_SQL)).rows[0].snapshot as import('../schema/catalog.js').Snapshot;
  } finally {
    await client.query('ROLLBACK TO SAVEPOINT api_snapshot');
  }
}

/**
 * Apply pending migrations in order, each in its own transaction, and record
 * them with a checksum. Editing an already-applied migration is refused so
 * environments can never silently drift apart.
 *
 * With `dryRun`, every pending migration runs in one transaction that is rolled back: it proves
 * they apply on this database, without changing it.
 */
/** A migration whose statements must run outside a transaction (CREATE INDEX CONCURRENTLY...). */
export const NO_TRANSACTION = /^\s*--\s*(?:bauta|stopalava):no-transaction\b/m;

/**
 * How long a migration statement waits for a lock before failing (M2.6): a migration behind a
 * long transaction fails fast instead of queueing every query on the table behind it.
 * `MIGRATION_LOCK_TIMEOUT` in PostgreSQL's units (`10s`, `500ms`, `1min`; `0` waits forever);
 * a migration can set its own with `SET LOCAL lock_timeout`.
 */
export function migrationLockTimeout(raw = process.env.MIGRATION_LOCK_TIMEOUT): string {
  const v = (raw ?? '').trim() || '10s';
  if (!/^\d{1,9}\s*(ms|s|min|h)?$/.test(v))
    throw new MigrationError(`MIGRATION_LOCK_TIMEOUT must be a duration such as 10s, 500ms or 1min (got ${v})`);
  return v;
}

export async function applyMigrations(
  pool: pg.Pool,
  sets: { source: 'core' | 'app'; files: (MigrationFile & { down?: string })[] }[],
  opts: {
    dryRun?: boolean;
    appliedBy?: string;
    recordOnly?: Set<string>;
    lockTimeout?: string;
    /** With dryRun: compare the API before and after (M6.1). */
    apiSchemas?: string[];
  } = {},
): Promise<ApplyResult> {
  const client = await pool.connect();
  const result: ApplyResult = { applied: [], wouldApply: [], unchanged: 0 };
  try {
    await client.query('SELECT pg_advisory_lock($1)', [LOCK_KEY]);
    const lockTimeout = opts.lockTimeout ?? migrationLockTimeout();
    await client.query(`SELECT set_config('lock_timeout', $1, false)`, [lockTimeout]);
    // A dry run rolls back everything, including the one-time rename of a pre-Bauta database.
    await client.query('BEGIN');
    await client.query(RENAME_LEGACY);
    if (!opts.dryRun) await client.query('COMMIT');
    await client.query(ENSURE_TABLE);
    // Down migrations and who applied what are recorded once the table has those columns (0017).
    const extras = !!(
      await client.query(
        `SELECT 1 FROM information_schema.columns WHERE table_schema = 'bauta' AND table_name = 'schema_migrations' AND column_name = 'down_sql'`,
      )
    ).rowCount;
    const done = new Map<string, string>(
      (await client.query(`SELECT source, name, checksum FROM bauta.schema_migrations`)).rows.map((r) => [
        `${r.source}/${r.name}`,
        r.checksum,
      ]),
    );
    const apiBefore = opts.dryRun && opts.apiSchemas ? await snapshotHere(client) : undefined;
    for (const { source, files } of sets) {
      for (const m of [...files].sort((a, b) => (a.name < b.name ? -1 : 1))) {
        if (!NAME_RE.test(m.name))
          throw new MigrationError(`Migration files must be named NNNN_description.sql; invalid: ${m.name}`);
        const key = `${source}/${m.name}`;
        const previous = done.get(key);
        if (previous) {
          // Applied before the rename from Stopalava to BautaBase: the same file, under the old name.
          if (previous !== m.checksum && previous === checksumOf(legacyText(m.sql)) && !opts.dryRun) {
            await client.query(`UPDATE bauta.schema_migrations SET checksum = $3 WHERE source = $1 AND name = $2`, [
              source,
              m.name,
              m.checksum,
            ]);
            done.set(key, m.checksum);
            result.unchanged++;
            continue;
          }
          if (previous !== m.checksum && !(opts.dryRun && previous === checksumOf(legacyText(m.sql)))) {
            throw new MigrationError(
              `Migration ${key} was modified after it was applied. Create a new migration instead of editing an applied one.`,
            );
          }
          result.unchanged++;
          continue;
        }
        const started = performance.now();
        const record = async () => {
          await client.query(`INSERT INTO bauta.schema_migrations (source, name, checksum) VALUES ($1, $2, $3)`, [
            source,
            m.name,
            m.checksum,
          ]);
          if (extras && (m.down !== undefined || opts.appliedBy))
            await client.query(
              `UPDATE bauta.schema_migrations SET down_sql = $3, applied_by = $4, duration_ms = $5 WHERE source = $1 AND name = $2`,
              [source, m.name, m.down ?? null, opts.appliedBy ?? null, Math.round(performance.now() - started)],
            );
        };
        if (opts.recordOnly?.has(m.name) && !opts.dryRun) {
          // Its changes are already in the database (written by `migration pull`): recorded, not run.
          await record();
          result.applied.push({ source, name: m.name });
          continue;
        }
        if (NO_TRANSACTION.test(m.sql)) {
          // Each statement on its own, outside a transaction; recorded once all succeeded. Such
          // migrations should be idempotent (IF NOT EXISTS), so a failed one can simply be re-run.
          if (opts.dryRun) {
            result.wouldApply.push(`${m.name} (not tried: it runs outside a transaction)`);
            continue;
          }
          const { splitStatements } = await import('../schema/risk.js');
          for (const [i, stmt] of splitStatements(m.sql).entries()) {
            try {
              await client.query(stmt);
            } catch (e) {
              throw new MigrationError(
                `Migration ${key} failed at statement ${i + 1}: ${(e as Error).message}. Statements before it were applied (it runs outside a transaction): make them idempotent and run it again${/CONCURRENTLY/i.test(stmt) ? '; a failed CREATE INDEX CONCURRENTLY leaves an INVALID index to drop first' : ''}${(e as { code?: string }).code === '55P03' ? ` (it waited ${lockTimeout} for a lock: MIGRATION_LOCK_TIMEOUT)` : ''}.`,
              );
            }
          }
          await record();
          result.applied.push({ source, name: m.name });
          continue;
        }
        try {
          if (opts.dryRun) await client.query(`SAVEPOINT m`);
          else await client.query('BEGIN');
          await client.query(m.sql);
          await record();
          if (opts.dryRun) {
            await client.query(`RELEASE SAVEPOINT m`);
            result.wouldApply.push(m.name);
          } else {
            await client.query('COMMIT');
            result.applied.push({ source, name: m.name });
          }
        } catch (e) {
          await client.query('ROLLBACK').catch(() => {});
          const hint =
            (e as { code?: string }).code === '55P03'
              ? `it waited ${lockTimeout} for a lock another transaction holds (MIGRATION_LOCK_TIMEOUT): see Database → Locks, end or wait for that transaction, and run it again`
              : (e as { hint?: string }).hint;
          const pos = (e as { position?: string }).position;
          const line = pos ? ` at line ${m.sql.slice(0, Number(pos)).split('\n').length}` : '';
          throw new MigrationError(
            `Migration ${key} failed${line}: ${(e as Error).message}${hint ? ` (${hint})` : ''}`,
          );
        }
      }
    }
    if (apiBefore) {
      const { apiImpact } = await import('../schema/api-impact.js');
      result.apiImpact = apiImpact(apiBefore, await snapshotHere(client), opts.apiSchemas);
    }
    if (opts.dryRun) await client.query('ROLLBACK');
    return result;
  } catch (e) {
    if (opts.dryRun) await client.query('ROLLBACK').catch(() => {});
    throw e;
  } finally {
    await client.query('SELECT pg_advisory_unlock($1)', [LOCK_KEY]).catch(() => {});
    await client.query('RESET lock_timeout').catch(() => {});
    client.release();
  }
}

/** Apply the migrations found in each source's folder. */
export async function migrate(pool: pg.Pool, sources: MigrationSource[]): Promise<AppliedMigration[]> {
  const sets = [];
  for (const { source, dir } of sources) sets.push({ source, files: await listMigrations(dir) });
  return (await applyMigrations(pool, sets)).applied;
}
