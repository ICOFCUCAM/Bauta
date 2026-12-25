import { spawn } from 'node:child_process';
import pg from 'pg';
import type { Database } from '../db/index.js';
import { applyMigrations, checksumOf, MIGRATION_NAME_RE } from '../db/migrate.js';
import { ApiError } from '../rest/query.js';
import { snapshot, type Snapshot } from '../schema/catalog.js';
import { apiImpact } from '../schema/api-impact.js';
import { diff, overallRisk, toMigration, type Change } from '../schema/diff.js';
import { toolPath } from '../schema/risk.js';
import { applyMasks, listMasks, NOT_COPIED, type Masked } from './masking.js';
import type { BranchAssets, Fingerprints } from './assets.js';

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
  review_state: 'open' | 'closed' | 'merged' | null;
  review_title: string | null;
  review_notes: string | null;
  review_opened_by: string | null;
  review_opened_at: string | null;
  synced_at: string | null;
  reset_at: string | null;
  /** What the masking rules replaced in this branch's copy of the data (M6.7). */
  masked: Masked[] | null;
}

const PLATFORM_DATA = NOT_COPIED;
const NAME = /^[a-z][a-z0-9-]{0,39}$/;

export class Branches {
  private timer?: NodeJS.Timeout;
  /** Edge Functions, function secrets and settings carried by each branch (set by the server). */
  assets?: BranchAssets;
  /** Called when a branch's database is dropped or replaced (Studio's switcher closes its connections). */
  onReplaced?: (name: string) => Promise<void> | void;

  constructor(
    private db: Database,
    private opts: {
      databaseUrl: string;
      pgBinDir?: string;
      max: number;
      defaultHours: number;
      log: (m: string) => void;
      /** The schemas served by the API, for the API impact of a merge (M6.1). */
      apiSchemas?: string[];
    },
  ) {}

  /** Set by the server: with several servers, only the leader deletes expired branches (src/coordination.ts). */
  runsHere: () => boolean = () => true;

  /** Expired branches are deleted every 10 minutes, by the leader. */
  start() {
    this.timer = setInterval(
      () =>
        void (this.runsHere() ? this.expire() : Promise.resolve()).catch((e) =>
          this.opts.log(`branch expiry: ${(e as Error).message}`),
        ),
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

  async onBranch<T>(database: string, fn: (c: pg.Client) => Promise<T>) {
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
                b.review_state, b.review_title, b.review_notes, b.review_opened_by, b.review_opened_at,
                b.synced_at, b.reset_at, b.masked,
                (SELECT pg_database_size(d.oid) FROM pg_database d WHERE d.datname = b.database) AS bytes
           FROM bauta.branches b ORDER BY b.created_at DESC`,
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
      await this.db.query<
        BranchRow & {
          base_snapshot: Snapshot;
          branch_base: Snapshot | null;
          assets_base: Fingerprints | null;
          assets_branch_base: Fingerprints | null;
        }
      >(`SELECT * FROM bauta.branches WHERE name = $1`, [name])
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
    const count = (await this.db.query(`SELECT count(*)::int AS n FROM bauta.branches WHERE merged_at IS NULL`)).rows[0]
      .n;
    if (count >= this.opts.max)
      throw new ApiError(409, `At most ${this.opts.max} branches (BRANCH_MAX); delete one first`, 'too_many');
    if ((await this.db.query(`SELECT 1 FROM bauta.branches WHERE name = $1`, [name])).rowCount)
      throw new ApiError(409, `Branch ${name} exists`, 'exists');
    const hours = opts.hours ?? this.opts.defaultHours;
    if (!Number.isFinite(hours) || hours < 0 || hours > 24 * 90)
      throw new ApiError(400, 'hours: 0 (never expires) to 2160');
    const main = new URL(this.opts.databaseUrl).pathname.slice(1);
    const database = `${main}_branch_${name.replace(/-/g, '_')}`.slice(0, 63);
    await this.populate(database, Boolean(opts.withData), (base, assets) =>
      this.db.query(
        `INSERT INTO bauta.branches (name, database, with_data, base_snapshot, created_by, expires_at, assets_base)
         VALUES ($1, $2, $3, $4, $5, CASE WHEN $6::int > 0 THEN now() + make_interval(hours => $6::int) END, $7)`,
        [
          name,
          database,
          Boolean(opts.withData),
          JSON.stringify(base),
          opts.createdBy,
          Math.round(hours),
          assets && JSON.stringify(assets),
        ],
      ),
    );
    return (await this.list()).find((b) => b.name === name)!;
  }

  /**
   * Make `database` a fresh copy of main: its schema (pg_dump --schema-only), optionally its app
   * data (never the platform's: users, keys, sessions, audit), main's migration history, and its
   * Edge Functions, function secrets and stored settings; then `record` the snapshot and the
   * fingerprints it was made from. On failure the database is dropped.
   */
  private async populate(
    database: string,
    withData: boolean,
    record: (base: Snapshot, assets: Fingerprints | null) => Promise<unknown>,
  ) {
    const base = await snapshot(this.db.pool);
    await this.withAdmin((c) => c.query(`CREATE DATABASE "${database.replace(/"/g, '')}"`));
    try {
      const args = [
        '--no-publications',
        '--no-subscriptions',
        ...(withData ? PLATFORM_DATA.map((s) => `--exclude-table-data=${s}.*`) : ['--schema-only']),
        this.opts.databaseUrl,
      ];
      await pipe(toolPath(this.opts.pgBinDir, 'pg_dump'), args, toolPath(this.opts.pgBinDir, 'psql'), [
        '-q',
        '-X',
        '-v',
        'ON_ERROR_STOP=0',
        this.urlFor(database),
      ]);
      // Mask before anything else can reach the copy (M6.7); a failure drops the branch below.
      const masked = withData
        ? await this.onBranch(database, async (c) => applyMasks(c, await listMasks(this.db)))
        : null;
      await this.copyHistory(database);
      const assets = this.assets ? await this.onBranch(database, (c) => this.assets!.copyInto(c)) : null;
      await record(base, assets);
      await this.db.query(`UPDATE bauta.branches SET masked = $2 WHERE database = $1`, [
        database,
        masked && JSON.stringify(masked),
      ]);
    } catch (e) {
      await this.withAdmin((c) => c.query(`DROP DATABASE IF EXISTS "${database}" WITH (FORCE)`)).catch(() => {});
      if (/ENOENT/.test((e as Error).message))
        throw new ApiError(409, 'pg_dump and psql are needed for branches (PG_BIN_DIR)', 'tools_missing');
      if (/^Masking /.test((e as Error).message))
        throw new ApiError(
          409,
          `${(e as Error).message}. The branch was not created; change the masking rules first.`,
          'masking_failed',
        );
      if (/permission denied to create database/i.test((e as Error).message))
        throw new ApiError(409, 'Branches need the CREATEDB privilege', 'createdb_required');
      throw e;
    }
  }

  /** Apply migration files to a branch's database, as they would be applied to main. */
  async applyOn(name: string, files: Parameters<typeof applyMigrations>[1][number]['files'], appliedBy: string) {
    const b = await this.get(name);
    const pool = new pg.Pool({ connectionString: this.urlFor(b.database), max: 1 });
    pool.on('error', () => {});
    try {
      return await applyMigrations(pool, [{ source: 'app', files }], { appliedBy });
    } finally {
      await pool.end().catch(() => {});
    }
  }

  /** Main's migration history, so the branch knows what it already has. */
  private async copyHistory(database: string) {
    const migrations = (await this.db.query(`SELECT source, name, checksum, applied_at FROM bauta.schema_migrations`))
      .rows;
    await this.onBranch(database, async (c) => {
      for (const m of migrations)
        await c.query(
          `INSERT INTO bauta.schema_migrations (source, name, checksum, applied_at) VALUES ($1, $2, $3, $4) ON CONFLICT DO NOTHING`,
          [m.source, m.name, m.checksum, m.applied_at],
        );
    });
  }

  /**
   * Throw the branch away and make it again from main as it is now: same name, database, data
   * choice and expiry. Its changes (and any merge request) are discarded.
   */
  async reset(name: string) {
    const b = await this.get(name);
    await this.onReplaced?.(name);
    await this.withAdmin((c) => c.query(`DROP DATABASE IF EXISTS "${b.database.replace(/"/g, '')}" WITH (FORCE)`));
    await this.populate(b.database, b.with_data, (base, assets) =>
      this.db.query(
        `UPDATE bauta.branches SET base_snapshot = $2, branch_base = NULL, merged_at = NULL, merged_as = NULL,
                review_state = CASE WHEN review_state = 'open' THEN 'closed' ELSE review_state END,
                synced_at = NULL, reset_at = now(), assets_base = $3, assets_branch_base = NULL
          WHERE name = $1`,
        [name, JSON.stringify(base), assets && JSON.stringify(assets)],
      ),
    );
    return (await this.list()).find((x) => x.name === name)!;
  }

  /**
   * Bring what changed on main since the branch was made (or last synced or merged) into the
   * branch, keeping the branch's own changes: a rebase. An object changed on both sides is a
   * conflict, and nothing is applied until it is resolved.
   */
  async sync(name: string) {
    const b = await this.get(name);
    const c = await this.compare(name);
    if (c.conflicts.length)
      throw new ApiError(
        409,
        `Changed on both the branch and main: ${c.conflicts.map((x) => x.object).join(', ')}. Undo it on the branch (or reset the branch), then sync.`,
        'conflicts',
      );
    const branchNow = await this.onBranch(b.database, (bc) => snapshot(bc));
    // Changes main made that the branch already has (the same SQL) are skipped.
    const already = new Set(diff(b.branch_base ?? b.base_snapshot, branchNow).map((x) => `${x.object}\n${x.sql}`));
    const todo = c.main_changes.filter((x) => !already.has(`${x.object}\n${x.sql}`));
    if (todo.some((x) => x.nonTransactional))
      throw new ApiError(
        409,
        `Main has a change that can't run in a transaction (${todo.find((x) => x.nonTransactional)!.object}); reset the branch instead.`,
        'not_transactional',
      );
    const mainNow = await snapshot(this.db.pool);
    if (todo.length)
      await this.onBranch(b.database, async (bc) => {
        await bc.query('BEGIN');
        try {
          for (const x of todo) await bc.query(x.sql);
          await bc.query('COMMIT');
        } catch (e) {
          await bc.query('ROLLBACK').catch(() => {});
          throw new ApiError(
            409,
            `Applying main's change failed on the branch: ${(e as Error).message}`,
            'sync_failed',
          );
        }
      });
    await this.copyHistory(b.database);
    // Main's new and changed functions, secrets and settings come in as main has them.
    const assetsFrom = c.assets.main_changes.map((x) => `${x.kind}:${x.name}`);
    const assetsBase = this.assets
      ? await this.onBranch(b.database, (bc) => this.assets!.pull(bc, assetsFrom))
      : b.assets_base;
    // Main as it is now is the new common ancestor: the branch's own changes are measured from it.
    await this.db.query(
      `UPDATE bauta.branches SET base_snapshot = $2, branch_base = NULL, synced_at = now(),
              assets_base = $3, assets_branch_base = NULL WHERE name = $1`,
      [name, JSON.stringify(mainNow), assetsBase && JSON.stringify(assetsBase)],
    );
    await this.onReplaced?.(name);
    return {
      synced: name,
      applied: [
        ...todo.map((x) => ({ action: x.action, object: x.object })),
        ...c.assets.main_changes.map((x) => ({ action: x.action, object: `${x.kind} ${x.name}` })),
      ],
      branch_changes: c.branch_changes.length + c.assets.branch_changes.length,
    };
  }

  /** Put the branch up for review (a merge request), or update the open one. */
  async openReview(name: string, opts: { title: string; notes?: string | null; by: string }) {
    await this.get(name);
    await this.db.query(
      `UPDATE bauta.branches SET review_title = $2, review_notes = $3,
              review_opened_by = CASE WHEN review_state = 'open' THEN review_opened_by ELSE $4 END,
              review_opened_at = CASE WHEN review_state = 'open' THEN review_opened_at ELSE now() END,
              review_state = 'open'
        WHERE name = $1`,
      [name, opts.title, opts.notes ?? null, opts.by],
    );
    return (await this.list()).find((x) => x.name === name)!;
  }

  async closeReview(name: string) {
    const b = await this.get(name);
    if (b.review_state !== 'open') throw new ApiError(409, `Branch ${name} has no open merge request`, 'no_review');
    await this.db.query(`UPDATE bauta.branches SET review_state = 'closed' WHERE name = $1`, [name]);
  }

  /** How to connect to the branch's database directly. */
  async connection(name: string) {
    const b = await this.get(name);
    const u = new URL(this.opts.databaseUrl);
    const user = decodeURIComponent(u.username) || 'postgres';
    const host = u.hostname;
    const port = Number(u.port || 5432);
    const ssl = u.searchParams.get('sslmode');
    const uri = `postgresql://${user}:[YOUR-PASSWORD]@${host}:${port}/${b.database}${ssl ? `?sslmode=${ssl}` : ''}`;
    return {
      branch: name,
      host,
      port,
      database: b.database,
      user,
      sslmode: ssl,
      uri,
      psql: `psql "${uri}"`,
      env: { DATABASE_URL: uri, PGHOST: host, PGPORT: String(port), PGDATABASE: b.database, PGUSER: user },
    };
  }

  async remove(name: string) {
    const b = await this.get(name);
    await this.onReplaced?.(name);
    await this.withAdmin((c) => c.query(`DROP DATABASE IF EXISTS "${b.database.replace(/"/g, '')}" WITH (FORCE)`));
    await this.db.query(`DELETE FROM bauta.branches WHERE name = $1`, [name]);
  }

  /** Branches past their expiry (and merged ones a day after merging) are deleted. */
  async expire(): Promise<string[]> {
    const old = (
      await this.db.query<{ name: string }>(
        `SELECT name FROM bauta.branches WHERE expires_at < now() OR merged_at < now() - interval '1 day'`,
      )
    ).rows;
    for (const b of old)
      await this.remove(b.name).catch((e) => this.opts.log(`branch ${b.name}: ${(e as Error).message}`));
    return old.map((b) => b.name);
  }

  /** Functions, secrets and settings compared, with the items themselves (for sync and merge). */
  private async assetsCompare(b: Awaited<ReturnType<Branches['get']>>) {
    if (!this.assets) return null;
    return this.onBranch(b.database, (c) => this.assets!.compare(c, b.assets_base, b.assets_branch_base));
  }

  /**
   * What the branch changed since it was created, what main changed meanwhile, the conflicts
   * (objects changed on both), and the migration that brings the branch's changes to main; and
   * the same for its Edge Functions, function secrets and settings (`assets`).
   */
  async compare(name: string) {
    const b = await this.get(name);
    const [branchNow, mainNow, a] = await Promise.all([
      this.onBranch(b.database, (c) => snapshot(c)),
      snapshot(this.db.pool),
      this.assetsCompare(b),
    ]);
    const allBranch = diff(b.branch_base ?? b.base_snapshot, branchNow);
    const mainChanges = diff(b.base_snapshot, mainNow);
    const onMain = new Map(mainChanges.map((c) => [c.object, c]));
    // The same change made on both sides is already on main: neither a conflict nor merged again.
    const branchChanges = allBranch.filter((c) => onMain.get(c.object)?.sql !== c.sql);
    const conflicts = branchChanges
      .filter((c) => onMain.has(c.object))
      .map((c) => ({ object: c.object, branch: c.action, main: onMain.get(c.object)!.action }));
    const assets = {
      branch_changes: a?.branch_changes ?? [],
      main_changes: a?.main_changes ?? [],
      conflicts: a?.conflicts ?? [],
    };
    // Removing a function or a secret from main is as consequential as dropping a table.
    const assetDanger = assets.branch_changes.filter((x) => x.action === 'delete' && x.kind !== 'setting');
    const dbRisk = overallRisk(branchChanges);
    return {
      branch: name,
      branch_changes: branchChanges,
      main_changes: mainChanges,
      conflicts: [...conflicts, ...assets.conflicts.map((x) => ({ object: x.object, branch: x.branch, main: x.main }))],
      risk: assetDanger.length ? 'danger' : dbRisk,
      // What merging does to API clients of main (M6.1): the branch's schema changes, as seen by the API.
      api_impact: apiImpact(b.branch_base ?? b.base_snapshot, branchNow, this.opts.apiSchemas),
      migration: branchChanges.length ? toMigration(branchChanges, `Merge branch ${name}`) : null,
      assets,
    };
  }

  /**
   * Apply the branch's changes to main: the schema as a recorded app migration, then its Edge
   * Functions, function secrets and settings through `applyAssets` (main's own admin API, so its
   * checks, versions, audit and reloads apply). Everything is checked before anything is applied.
   */
  async merge(
    name: string,
    opts: {
      migrationName?: string;
      allowDanger?: boolean;
      appliedBy: string;
      applyAssets?: (calls: ReturnType<BranchAssets['plan']>) => Promise<void>;
    },
  ) {
    const c = await this.compare(name);
    let b = await this.get(name);
    const raw = await this.assetsCompare(b);
    const calls = raw && this.assets ? this.assets.plan(raw) : [];
    if (!c.migration && !calls.length)
      throw new ApiError(409, `Branch ${name} has no changes to merge`, 'nothing_to_merge');
    if (c.migration && (!opts.migrationName || !MIGRATION_NAME_RE.test(opts.migrationName)))
      throw new ApiError(400, 'migration_name: NNNN_description.sql');
    if (c.conflicts.length)
      throw new ApiError(
        409,
        `Changed on both the branch and main: ${c.conflicts.map((x) => x.object).join(', ')}. Resolve on the branch, then merge.`,
        'conflicts',
      );
    if (c.risk === 'danger' && !opts.allowDanger)
      throw new ApiError(
        409,
        `The merge drops data or weakens security: ${[
          ...c.branch_changes.filter((x) => x.risk === 'danger').map((x) => x.object),
          ...c.assets.branch_changes
            .filter((x) => x.action === 'delete' && x.kind !== 'setting')
            .map((x) => `${x.kind} ${x.name} (deleted)`),
        ].join(', ')}. Review it, then merge with allow_danger.`,
        'migration_dangerous',
      );
    if (raw && this.assets) {
      const problems = this.assets.checkSettings(raw);
      if (problems.length)
        throw new ApiError(422, `The branch's settings don't work on main: ${problems.join('; ')}`, 'invalid_settings');
      await this.assets.prepareMerge(raw);
    }
    if (calls.length && !opts.applyAssets)
      throw new ApiError(409, 'Merging functions, secrets and settings needs the admin API', 'not_supported');
    let file: { name: string; sql: string; checksum: string; down?: string } | null = null;
    if (c.migration) {
      const applied = new Set(
        (
          await this.db.query<{ name: string }>(`SELECT name FROM bauta.schema_migrations WHERE source = 'app'`)
        ).rows.map((r) => r.name),
      );
      if (applied.has(opts.migrationName!))
        throw new ApiError(409, `${opts.migrationName} is already applied`, 'exists');
      file = {
        name: opts.migrationName!,
        sql: c.migration.up,
        checksum: checksumOf(c.migration.up),
        ...(c.migration.down ? { down: c.migration.down } : {}),
      };
      await applyMigrations(this.db.pool, [{ source: 'app', files: [file] }], { appliedBy: opts.appliedBy });
      // Record it on the branch too, so the branch and main agree about history.
      const f = file;
      await this.onBranch(b.database, (bc) =>
        bc.query(
          `INSERT INTO bauta.schema_migrations (source, name, checksum) VALUES ('app', $1, $2) ON CONFLICT DO NOTHING`,
          [f.name, f.checksum],
        ),
      ).catch(() => {});
      // Later comparisons start from the merged state.
      await this.db.query(
        `UPDATE bauta.branches SET merged_at = now(), merged_as = $2, base_snapshot = $3, branch_base = $4,
                review_state = CASE WHEN review_state = 'open' THEN 'merged' ELSE review_state END
          WHERE name = $1`,
        [
          name,
          opts.migrationName,
          JSON.stringify(await snapshot(this.db.pool)),
          JSON.stringify(await this.onBranch(b.database, (bc) => snapshot(bc))),
        ],
      );
    }
    if (calls.length && this.assets) {
      // A failure part-way leaves the fingerprints as they were: merging again finishes the rest,
      // since what already reached main no longer counts as a change.
      await opts.applyAssets!(calls);
      b = await this.get(name);
      const mainFp = await this.assets.fingerprintsOf(this.db);
      const branchFp = await this.onBranch(b.database, (bc) => this.assets!.fingerprintsOf(bc));
      await this.db.query(
        `UPDATE bauta.branches SET merged_at = now(), assets_base = $2, assets_branch_base = $3,
                review_state = CASE WHEN review_state = 'open' THEN 'merged' ELSE review_state END
          WHERE name = $1`,
        [name, JSON.stringify(mainFp), JSON.stringify(branchFp)],
      );
    }
    return {
      merged: name,
      migration: file?.name ?? null,
      up: c.migration?.up ?? null,
      down: c.migration?.down ?? null,
      changes: c.branch_changes.length,
      asset_changes: c.assets.branch_changes.map((x) => ({ kind: x.kind, name: x.name, action: x.action })),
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
