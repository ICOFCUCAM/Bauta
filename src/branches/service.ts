import { spawn } from 'node:child_process';
import pg from 'pg';
import type { Database } from '../db/index.js';
import { applyMigrations, checksumOf, MIGRATION_NAME_RE } from '../db/migrate.js';
import { ApiError } from '../rest/query.js';
import { snapshot, type Snapshot } from '../schema/catalog.js';
import { diff, overallRisk, toMigration, type Change } from '../schema/diff.js';
import { toolPath } from '../schema/risk.js';

/**
 * Database branches (design 10). A branch is a separate database on the same server: a copy of
 * the main database's schema (and optionally its app data), for feature work, previews, tests
 * and AI agents, so experiments never touch production.
 *
 * Merging is a migration: the branch's changes since it was created (diff of the base snapshot
 * and the branch), checked against what changed on main meanwhile (an object changed on both
 * sides is a conflict), then applied to main as an ordinary, recorded app migration.
 */

export interface BranchRow {
  name: string;
  database: string;
  with_data: boolean;
  created_at: string;
  created_by: string;
  expires_at: string | null;
  merged_at: string | null;
  merged_as: string | null;
}

const PLATFORM_DATA = ['auth', 'storage', 'realtime', 'stopalava', 'sentinel'];
const NAME = /^[a-z][a-z0-9-]{0,39}$/;

export class Branches {
  private timer?: NodeJS.Timeout;

  constructor(
    private db: Database,
    private opts: {
      databaseUrl: string;
      pgBinDir?: string;
      max: number;
      defaultHours: number;
      log: (m: string) => void;
    },
  ) {}

  /** Expired branches are deleted every 10 minutes (on whichever server runs it first). */
  start() {
    this.timer = setInterval(
      () => void this.expire().catch((e) => this.opts.log(`branch expiry: ${(e as Error).message}`)),
      600_000,
    );
    this.timer.unref();
  }

  stop() {
    clearInterval(this.timer);
  }

  private urlFor(database: string) {
    const u = new URL(this.opts.databaseUrl);
    u.pathname = `/${database}`;
    return u.toString();
  }

  private async withAdmin<T>(fn: (c: pg.Client) => Promise<T>) {
    const admin = new pg.Client({ connectionString: this.opts.databaseUrl });
    admin.on('error', () => {});
    await admin.connect();
    try {
      return await fn(admin);
    } finally {
      await admin.end().catch(() => {});
    }
  }

  private async onBranch<T>(database: string, fn: (c: pg.Client) => Promise<T>) {
    const c = new pg.Client({ connectionString: this.urlFor(database) });
    // The branch may be dropped WITH (FORCE) while this closes.
    c.on('error', () => {});
    await c.connect();
    try {
      return await fn(c);
    } finally {
      await c.end().catch(() => {});
    }
  }

  async list() {
    const rows = (
      await this.db.query<BranchRow & { bytes: string | null }>(
        `SELECT b.name, b.database, b.with_data, b.created_at, b.created_by, b.expires_at, b.merged_at, b.merged_as,
                (SELECT pg_database_size(d.oid) FROM pg_database d WHERE d.datname = b.database) AS bytes
           FROM stopalava.branches b ORDER BY b.created_at DESC`,
      )
    ).rows;
    const u = new URL(this.opts.databaseUrl);
    return rows.map((r) => ({
      ...r,
      bytes: r.bytes === null ? null : Number(r.bytes),
      connection: `postgresql://${decodeURIComponent(u.username) || 'postgres'}:[YOUR-PASSWORD]@${u.hostname}:${u.port || '5432'}/${r.database}`,
    }));
  }

  async get(name: string) {
    const r = (
      await this.db.query<BranchRow & { base_snapshot: Snapshot; branch_base: Snapshot | null }>(
        `SELECT * FROM stopalava.branches WHERE name = $1`,
        [name],
      )
    ).rows[0];
    if (!r) throw new ApiError(404, `No branch ${name}`, 'not_found');
    return r;
  }

  /**
   * Create a branch: a new database with main's schema (pg_dump --schema-only), optionally its app
   * data (never the platform's: users, keys, sessions, audit), and main's migration history.
   */
  async create(name: string, opts: { withData?: boolean; hours?: number; createdBy: string }) {
    if (!NAME.test(name))
      throw new ApiError(400, 'name: lowercase letters, digits and -, starting with a letter (up to 40)');
    const count = (await this.db.query(`SELECT count(*)::int AS n FROM stopalava.branches WHERE merged_at IS NULL`))
      .rows[0].n;
    if (count >= this.opts.max)
      throw new ApiError(409, `At most ${this.opts.max} branches (BRANCH_MAX); delete one first`, 'too_many');
    if ((await this.db.query(`SELECT 1 FROM stopalava.branches WHERE name = $1`, [name])).rowCount)
      throw new ApiError(409, `Branch ${name} exists`, 'exists');
    const hours = opts.hours ?? this.opts.defaultHours;
    if (!Number.isFinite(hours) || hours < 0 || hours > 24 * 90)
      throw new ApiError(400, 'hours: 0 (never expires) to 2160');
    const main = new URL(this.opts.databaseUrl).pathname.slice(1);
    const database = `${main}_branch_${name.replace(/-/g, '_')}`.slice(0, 63);
    const base = await snapshot(this.db.pool);
    await this.withAdmin((c) => c.query(`CREATE DATABASE "${database.replace(/"/g, '')}"`));
    try {
      const args = [
        '--no-publications',
        '--no-subscriptions',
        ...(opts.withData ? PLATFORM_DATA.map((s) => `--exclude-table-data=${s}.*`) : ['--schema-only']),
        this.opts.databaseUrl,
      ];
      await pipe(toolPath(this.opts.pgBinDir, 'pg_dump'), args, toolPath(this.opts.pgBinDir, 'psql'), [
        '-q',
        '-X',
        '-v',
        'ON_ERROR_STOP=0',
        this.urlFor(database),
      ]);
      // Main's migration history, so the branch knows what it already has.
      const migrations = (
        await this.db.query(`SELECT source, name, checksum, applied_at FROM stopalava.schema_migrations`)
      ).rows;
      await this.onBranch(database, async (c) => {
        for (const m of migrations)
          await c.query(
            `INSERT INTO stopalava.schema_migrations (source, name, checksum, applied_at) VALUES ($1, $2, $3, $4) ON CONFLICT DO NOTHING`,
            [m.source, m.name, m.checksum, m.applied_at],
          );
      });
      await this.db.query(
        `INSERT INTO stopalava.branches (name, database, with_data, base_snapshot, created_by, expires_at)
         VALUES ($1, $2, $3, $4, $5, CASE WHEN $6::int > 0 THEN now() + make_interval(hours => $6::int) END)`,
        [name, database, Boolean(opts.withData), JSON.stringify(base), opts.createdBy, Math.round(hours)],
      );
    } catch (e) {
      await this.withAdmin((c) => c.query(`DROP DATABASE IF EXISTS "${database}" WITH (FORCE)`)).catch(() => {});
      if (/ENOENT/.test((e as Error).message))
        throw new ApiError(409, 'pg_dump and psql are needed for branches (PG_BIN_DIR)', 'tools_missing');
      if (/permission denied to create database/i.test((e as Error).message))
        throw new ApiError(409, 'Branches need the CREATEDB privilege', 'createdb_required');
      throw e;
    }
    return (await this.list()).find((b) => b.name === name)!;
  }

  async remove(name: string) {
    const b = await this.get(name);
    await this.withAdmin((c) => c.query(`DROP DATABASE IF EXISTS "${b.database.replace(/"/g, '')}" WITH (FORCE)`));
    await this.db.query(`DELETE FROM stopalava.branches WHERE name = $1`, [name]);
  }

  /** Branches past their expiry (and merged ones a day after merging) are deleted. */
  async expire(): Promise<string[]> {
    const old = (
      await this.db.query<{ name: string }>(
        `SELECT name FROM stopalava.branches WHERE expires_at < now() OR merged_at < now() - interval '1 day'`,
      )
    ).rows;
    for (const b of old)
      await this.remove(b.name).catch((e) => this.opts.log(`branch ${b.name}: ${(e as Error).message}`));
    return old.map((b) => b.name);
  }

  /**
   * What the branch changed since it was created, what main changed meanwhile, the conflicts
   * (objects changed on both), and the migration that brings the branch's changes to main.
   */
  async compare(name: string) {
    const b = await this.get(name);
    const [branchNow, mainNow] = await Promise.all([
      this.onBranch(b.database, (c) => snapshot(c)),
      snapshot(this.db.pool),
    ]);
    const allBranch = diff(b.branch_base ?? b.base_snapshot, branchNow);
    const mainChanges = diff(b.base_snapshot, mainNow);
    const onMain = new Map(mainChanges.map((c) => [c.object, c]));
    // The same change made on both sides is already on main: neither a conflict nor merged again.
    const branchChanges = allBranch.filter((c) => onMain.get(c.object)?.sql !== c.sql);
    const conflicts = branchChanges
      .filter((c) => onMain.has(c.object))
      .map((c) => ({ object: c.object, branch: c.action, main: onMain.get(c.object)!.action }));
    return {
      branch: name,
      branch_changes: branchChanges,
      main_changes: mainChanges,
      conflicts,
      risk: overallRisk(branchChanges),
      migration: branchChanges.length ? toMigration(branchChanges, `Merge branch ${name}`) : null,
    };
  }

  /** Apply the branch's changes to main as a recorded app migration. */
  async merge(name: string, opts: { migrationName: string; allowDanger?: boolean; appliedBy: string }) {
    if (!MIGRATION_NAME_RE.test(opts.migrationName)) throw new ApiError(400, 'migration_name: NNNN_description.sql');
    const c = await this.compare(name);
    if (!c.migration) throw new ApiError(409, `Branch ${name} has no changes to merge`, 'nothing_to_merge');
    if (c.conflicts.length)
      throw new ApiError(
        409,
        `Changed on both the branch and main: ${c.conflicts.map((x) => x.object).join(', ')}. Resolve on the branch, then merge.`,
        'conflicts',
      );
    if (c.risk === 'danger' && !opts.allowDanger)
      throw new ApiError(
        409,
        `The merge drops data or weakens security: ${c.branch_changes
          .filter((x) => x.risk === 'danger')
          .map((x) => x.object)
          .join(', ')}. Review it, then merge with allow_danger.`,
        'migration_dangerous',
      );
    const applied = new Set(
      (
        await this.db.query<{ name: string }>(`SELECT name FROM stopalava.schema_migrations WHERE source = 'app'`)
      ).rows.map((r) => r.name),
    );
    if (applied.has(opts.migrationName)) throw new ApiError(409, `${opts.migrationName} is already applied`, 'exists');
    const file = {
      name: opts.migrationName,
      sql: c.migration.up,
      checksum: checksumOf(c.migration.up),
      ...(c.migration.down ? { down: c.migration.down } : {}),
    };
    await applyMigrations(this.db.pool, [{ source: 'app', files: [file] }], { appliedBy: opts.appliedBy });
    // Record it on the branch too, so the branch and main agree about history.
    const b = await this.get(name);
    await this.onBranch(b.database, (bc) =>
      bc.query(
        `INSERT INTO stopalava.schema_migrations (source, name, checksum) VALUES ('app', $1, $2) ON CONFLICT DO NOTHING`,
        [file.name, file.checksum],
      ),
    ).catch(() => {});
    // Later comparisons start from the merged state.
    await this.db.query(
      `UPDATE stopalava.branches SET merged_at = now(), merged_as = $2, base_snapshot = $3, branch_base = $4 WHERE name = $1`,
      [
        name,
        opts.migrationName,
        JSON.stringify(await snapshot(this.db.pool)),
        JSON.stringify(await this.onBranch(b.database, (bc) => snapshot(bc))),
      ],
    );
    return {
      merged: name,
      migration: opts.migrationName,
      up: c.migration.up,
      down: c.migration.down,
      changes: c.branch_changes.length,
    };
  }
}

/** producer | consumer: waits for both, and fails when the producer fails. */
function pipe(cmd: string, args: string[], into: string, intoArgs: string[]) {
  return new Promise<void>((resolve, reject) => {
    const env = { ...process.env, PGCONNECT_TIMEOUT: '10' };
    const a = spawn(cmd, args, { env, stdio: ['ignore', 'pipe', 'pipe'] });
    const b = spawn(into, intoArgs, { env, stdio: ['pipe', 'ignore', 'pipe'] });
    let errA = '';
    a.stderr.on('data', (d) => (errA = (errA + d).slice(-4000)));
    b.stderr.resume();
    a.on('error', reject);
    b.on('error', reject);
    b.stdin.on('error', () => {});
    a.stdout.pipe(b.stdin);
    const done = (p: ReturnType<typeof spawn>) => new Promise<number>((r) => p.on('close', (code) => r(code ?? -1)));
    Promise.all([done(a), done(b)]).then(([codeA]) => {
      if (codeA !== 0) reject(new Error(`pg_dump failed: ${errA.trim().split('\n').pop() ?? ''}`));
      else resolve();
    }, reject);
  });
}

export type { Change };
