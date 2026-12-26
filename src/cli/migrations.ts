import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, readdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import pg from 'pg';
import {
  applyMigrations,
  coreMigrationsDir,
  listMigrations,
  MIGRATION_NAME_RE,
  type MigrationFile,
} from '../db/migrate.js';
import { ensureDatabase } from './local.js';
import { bold, CliError, dim, green, red, table, yellow, type Io } from './out.js';
import { DIR, localDatabaseUrl, type Project } from './project.js';
import { snapshot, type Snapshot } from '../schema/catalog.js';
import { diff, overallRisk, toMigration, type Change } from '../schema/diff.js';
import type { Target } from './target.js';

async function localFiles(p: Project): Promise<MigrationFile[]> {
  if (!existsSync(p.migrationsDir)) return [];
  // Validates names too: NNNN_description.sql.
  const files = await listMigrations(p.migrationsDir);
  const numbers = new Map<string, string>();
  for (const f of files) {
    const n = MIGRATION_NAME_RE.exec(f.name)![1];
    if (numbers.has(n)) throw new CliError(`Two migrations share the number ${n}: ${numbers.get(n)} and ${f.name}`);
    numbers.set(n, f.name);
  }
  return files;
}

export async function newMigration(io: Io, p: Project, description: string) {
  const slug = description
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 60);
  if (!slug) throw new CliError('Describe the migration, e.g. `bauta migration new add_profiles`');
  await mkdir(p.migrationsDir, { recursive: true });
  const existing = (await readdir(p.migrationsDir)).map((f) => MIGRATION_NAME_RE.exec(f)?.[1]).filter(Boolean);
  const next = Math.max(0, ...existing.map(Number)) + 1;
  const name = `${String(next).padStart(4, '0')}_${slug}.sql`;
  await writeFile(
    path.join(p.migrationsDir, name),
    `-- ${description}\n-- Runs once, in a transaction. Don't edit it after it has been applied anywhere: add a new migration.\n\n`,
  );
  io.out(green(`Created ${DIR}/migrations/${name}`));
}

interface Applied {
  source: string;
  name: string;
  checksum: string;
  applied_at: string;
}

export async function listMigrationStatus(io: Io, t: Target, p: Project) {
  const local = await localFiles(p);
  const applied = (await t.request<Applied[]>('GET', '/admin/v1/migrations')).filter((m) => m.source === 'app');
  const byName = new Map(applied.map((m) => [m.name, m]));
  const names = [...new Set([...local.map((f) => f.name), ...applied.map((m) => m.name)])].sort();
  let pending = 0;
  let problems = 0;
  const rows = names.map((n) => {
    const f = local.find((x) => x.name === n);
    const a = byName.get(n);
    let state: string;
    if (f && a) {
      if (a.checksum === f.checksum) state = green('applied');
      else {
        state = red('modified after it was applied');
        problems++;
      }
    } else if (f) {
      state = yellow('pending');
      pending++;
    } else {
      state = red(`only on ${t.kind} (missing here)`);
      problems++;
    }
    return [n, state, a ? new Date(a.applied_at).toLocaleString() : ''];
  });
  if (!rows.length) return io.out(dim(`No migrations yet. Create one with \`bauta migration new <description>\`.`));
  for (const l of table(rows, ['Migration', `Status (${t.kind})`, 'Applied'])) io.out(l);
  io.out('');
  io.out(
    problems
      ? red(
          `${problems} problem${problems > 1 ? 's' : ''}: the database and ${path.relative(p.root, p.migrationsDir) || p.migrationsDir} disagree.`,
        )
      : pending
        ? yellow(`${pending} pending: apply with \`bauta migration up${t.kind === 'remote' ? ' --remote' : ''}\`.`)
        : green('Up to date.'),
  );
  return { pending, problems };
}

/** Apply pending migrations to the target, or prove they apply (dry run, rolled back). */
export async function migrateUp(
  io: Io,
  t: Target,
  p: Project,
  opts: { dryRun?: boolean; allowDanger?: boolean; failOnBreaking?: boolean },
) {
  const files = (await localFiles(p)) as (MigrationFile & { down?: string })[];
  if (!files.length) return io.out(dim('No migrations.'));
  let r: {
    applied: string[];
    would_apply: string[];
    unchanged: number;
    pending?: { name: string; risk: string; warnings: string[] }[];
    api_impact?: {
      breaking: number;
      types: number;
      additions: number;
      changes: { level: string; object: string; message: string }[];
    };
  };
  try {
    r = await t.request('POST', '/admin/v1/migrations', {
      migrations: files.map((f) => ({ name: f.name, sql: f.sql, ...(f.down !== undefined ? { down: f.down } : {}) })),
      dry_run: Boolean(opts.dryRun),
      allow_danger: Boolean(opts.allowDanger),
    });
  } catch (e) {
    if (/dangerous|migration_dangerous/i.test((e as Error).message))
      throw new CliError(
        `${(e as Error).message}\nReview it, then apply with \`bauta migration up --allow-danger${t.kind === 'remote' ? ' --remote' : ''}\`.`,
      );
    throw e;
  }
  for (const m of r.pending ?? [])
    if (m.risk !== 'safe')
      for (const w of m.warnings) io.out(`${m.risk === 'danger' ? red('!') : yellow('!')} ${m.name}: ${w}`);
  if (opts.dryRun) {
    if (!r.would_apply.length) io.out(green(`Nothing pending on ${t.kind}: ${r.unchanged} already applied.`));
    else {
      io.out(green(`These ${r.would_apply.length} migrations apply cleanly on ${t.kind} (checked, then rolled back):`));
      for (const n of r.would_apply) io.out(`  ${n}`);
    }
    // What the pending migrations do to REST, GraphQL and RPC clients (M6.1).
    const impact = r.api_impact;
    if (impact && impact.changes.length) {
      io.out(
        `API impact: ${impact.breaking} breaking, ${impact.types} changing generated types, ${impact.additions} added`,
      );
      for (const c of impact.changes) {
        const mark = c.level === 'breaking' ? red('✗') : c.level === 'types' ? yellow('~') : green('+');
        io.out(`  ${mark} ${c.object}: ${c.message}`);
      }
    }
    if (opts.failOnBreaking && impact?.breaking)
      throw new CliError(
        `These migrations break API clients (${impact.breaking} breaking change${impact.breaking === 1 ? '' : 's'} above). Ship a compatible change first, or run with --allow-breaking once clients are ready.`,
      );
    return r;
  }
  if (!r.applied.length) io.out(green(`Up to date on ${t.kind} (${r.unchanged} applied).`));
  for (const n of r.applied) io.out(`${green('✓')} applied ${bold(n)} ${dim(`→ ${t.kind}`)}`);
  return r;
}

// ---------------------------------------------------------------------------- drift (diff)

/** Schemas BautaBase manages itself: not compared. */
const SYSTEM_SCHEMAS = ['pg_catalog', 'information_schema', 'auth', 'storage', 'realtime', 'bauta', 'sentinel'];

/**
 * One row, one JSON array: every user-visible schema object as a line of text, so two databases
 * compare as sets. Function bodies and view definitions are compared by hash.
 */
export const INTROSPECT_SQL = `
WITH s AS (
  SELECT oid, nspname FROM pg_namespace
   WHERE nspname NOT IN (${SYSTEM_SCHEMAS.map((x) => `'${x}'`).join(', ')}) AND nspname NOT LIKE 'pg\\_%'
)
SELECT coalesce(jsonb_agg(item ORDER BY item), '[]'::jsonb) AS items FROM (
  SELECT format('table %I.%I', s.nspname, c.relname) AS item
    FROM pg_class c JOIN s ON s.oid = c.relnamespace WHERE c.relkind IN ('r', 'p')
  UNION ALL
  SELECT format('column %I.%I.%I %s%s%s', s.nspname, c.relname, a.attname, format_type(a.atttypid, a.atttypmod),
                CASE WHEN a.attnotnull THEN ' not null' ELSE '' END,
                coalesce(' default ' || pg_get_expr(d.adbin, d.adrelid), ''))
    FROM pg_attribute a JOIN pg_class c ON c.oid = a.attrelid JOIN s ON s.oid = c.relnamespace
    LEFT JOIN pg_attrdef d ON d.adrelid = a.attrelid AND d.adnum = a.attnum
   WHERE a.attnum > 0 AND NOT a.attisdropped AND c.relkind IN ('r', 'p')
  UNION ALL
  SELECT format('row level security %I.%I %s', s.nspname, c.relname, CASE WHEN c.relrowsecurity THEN 'on' ELSE 'off' END)
    FROM pg_class c JOIN s ON s.oid = c.relnamespace WHERE c.relkind IN ('r', 'p')
  UNION ALL
  SELECT format('policy %I.%I %I for %s to %s using (%s) with check (%s)', schemaname, tablename, policyname, cmd,
                array_to_string(roles, ','), coalesce(qual, ''), coalesce(with_check, ''))
    FROM pg_policies WHERE schemaname IN (SELECT nspname FROM s)
  UNION ALL
  SELECT format('index %s', indexdef) FROM pg_indexes WHERE schemaname IN (SELECT nspname FROM s)
  UNION ALL
  SELECT format('constraint %I.%I %I %s', s.nspname, c.relname, con.conname, pg_get_constraintdef(con.oid))
    FROM pg_constraint con JOIN pg_class c ON c.oid = con.conrelid JOIN s ON s.oid = c.relnamespace
  UNION ALL
  SELECT format('view %I.%I (definition %s)', schemaname, viewname, left(md5(definition), 8))
    FROM pg_views WHERE schemaname IN (SELECT nspname FROM s)
  UNION ALL
  SELECT format('function %I.%I(%s) (body %s)', s.nspname, p.proname, pg_get_function_identity_arguments(p.oid),
                left(md5(p.prosrc), 8))
    FROM pg_proc p JOIN s ON s.oid = p.pronamespace
   WHERE p.prokind IN ('f', 'p')
     AND NOT EXISTS (SELECT 1 FROM pg_depend d WHERE d.objid = p.oid AND d.deptype = 'e')
  UNION ALL
  SELECT format('trigger %I.%I %I', s.nspname, c.relname, t.tgname)
    FROM pg_trigger t JOIN pg_class c ON c.oid = t.tgrelid JOIN s ON s.oid = c.relnamespace WHERE NOT t.tgisinternal
  UNION ALL
  SELECT format('type %I.%I enum (%s)', s.nspname, t.typname, string_agg(e.enumlabel, ', ' ORDER BY e.enumsortorder))
    FROM pg_type t JOIN s ON s.oid = t.typnamespace JOIN pg_enum e ON e.enumtypid = t.oid GROUP BY s.nspname, t.typname
  UNION ALL
  SELECT format('extension %I', extname) FROM pg_extension WHERE extname <> 'plpgsql'
) x`;

async function scratchSchema(p: Project, io: Io, files: MigrationFile[]): Promise<string[]> {
  const db = await ensureDatabase(p, io);
  void db;
  const { url } = localDatabaseUrl(p);
  const name = `bauta_diff_${randomBytes(4).toString('hex')}`;
  const admin = new pg.Client({ connectionString: url });
  await admin.connect();
  try {
    await admin.query(`CREATE DATABASE "${name}"`);
  } catch (e) {
    await admin.end();
    throw new CliError(`Cannot create a scratch database on the local server: ${(e as Error).message}`);
  }
  const u = new URL(url);
  u.pathname = `/${name}`;
  const pool = new pg.Pool({ connectionString: u.toString(), max: 2 });
  // Dropping the scratch database WITH (FORCE) may end a connection that is still closing.
  pool.on('error', () => {});
  try {
    await applyMigrations(pool, [
      { source: 'core', files: await listMigrations(coreMigrationsDir()) },
      { source: 'app', files },
    ]).catch((e) => {
      throw new CliError(`Your migrations don't apply to an empty database: ${(e as Error).message}`);
    });
    return (await pool.query(INTROSPECT_SQL)).rows[0].items as string[];
  } finally {
    await pool.end();
    await admin.query(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`).catch(() => {});
    await admin.end();
  }
}

async function targetSchema(t: Target): Promise<string[]> {
  const r = await t.request<{ error?: { message: string }; results?: { rows: unknown[][] }[] }>(
    'POST',
    '/admin/v1/sql',
    {
      query: INTROSPECT_SQL,
      read_only: true,
    },
  );
  if (r.error) throw new CliError(`Reading the schema failed: ${r.error.message}`);
  return r.results![0].rows[0][0] as string[];
}

/**
 * Drift: what the target database has that your migrations don't create (changes made in Studio or
 * the SQL editor), and what your migrations create that the target doesn't have (not applied yet).
 */
export async function diffMigrations(io: Io, t: Target, p: Project) {
  const files = await localFiles(p);
  const [expected, actual] = await Promise.all([scratchSchema(p, io, files), targetSchema(t)]);
  const want = new Set(expected);
  const have = new Set(actual);
  const extra = actual.filter((x) => !want.has(x));
  const missing = expected.filter((x) => !have.has(x));
  if (!extra.length && !missing.length) {
    io.out(green(`No drift: the ${t.kind} database matches ${DIR}/migrations.`));
    return { extra, missing };
  }
  if (extra.length) {
    io.out(bold(yellow(`In the ${t.kind} database but not in your migrations`)) + dim(' (changed in Studio or SQL?)'));
    for (const x of extra) io.out(`  ${yellow('+')} ${x}`);
  }
  if (missing.length) {
    io.out(bold(yellow(`In your migrations but not in the ${t.kind} database`)) + dim(' (pending, or changed there)'));
    for (const x of missing) io.out(`  ${yellow('-')} ${x}`);
  }
  io.out('');
  io.out(dim('Capture changes made outside migrations in a new migration: `bauta migration new <description>`.'));
  return { extra, missing };
}

// ---------------------------------------------------------------------------- structured schema

/** Run `fn` against a fresh scratch database on the local server, dropped afterwards. */
async function withScratch<T>(p: Project, io: Io, fn: (pool: pg.Pool) => Promise<T>): Promise<T> {
  await ensureDatabase(p, io);
  const { url } = localDatabaseUrl(p);
  const name = `bauta_scratch_${randomBytes(4).toString('hex')}`;
  const admin = new pg.Client({ connectionString: url });
  await admin.connect();
  try {
    await admin.query(`CREATE DATABASE "${name}"`);
  } catch (e) {
    await admin.end();
    throw new CliError(`Cannot create a scratch database on the local server: ${(e as Error).message}`);
  }
  const u = new URL(url);
  u.pathname = `/${name}`;
  const pool = new pg.Pool({ connectionString: u.toString(), max: 2 });
  // Dropping the scratch database WITH (FORCE) may end a connection that is still closing.
  pool.on('error', () => {});
  try {
    return await fn(pool);
  } finally {
    await pool.end();
    await admin.query(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`).catch(() => {});
    await admin.end();
  }
}

const core = async () => ({ source: 'core' as const, files: await listMigrations(coreMigrationsDir()) });

/** The schema your migrations produce on an empty database. */
async function migrationsSnapshot(p: Project, io: Io): Promise<Snapshot> {
  const files = await localFiles(p);
  return withScratch(p, io, async (pool) => {
    await applyMigrations(pool, [await core(), { source: 'app', files }]).catch((e) => {
      throw new CliError(`Your migrations don't apply to an empty database: ${(e as Error).message}`);
    });
    return snapshot(pool);
  });
}

/** bauta/schema/*.sql, in name order: the schema as you want it (declarative). */
export async function declaredSnapshot(p: Project, io: Io): Promise<Snapshot> {
  const dir = path.join(p.dir, 'schema');
  if (!existsSync(dir))
    throw new CliError(
      `No ${DIR}/schema folder: describe the schema you want in ${DIR}/schema/*.sql (CREATE TABLE ...).`,
    );
  const names = (await readdir(dir)).filter((f) => f.endsWith('.sql')).sort();
  if (!names.length) throw new CliError(`${DIR}/schema has no .sql files.`);
  return withScratch(p, io, async (pool) => {
    await applyMigrations(pool, [await core()]);
    for (const n of names) {
      try {
        await pool.query(await readFile(path.join(dir, n), 'utf8'));
      } catch (e) {
        throw new CliError(`${DIR}/schema/${n} failed: ${(e as Error).message}`);
      }
    }
    return snapshot(pool);
  });
}

const remoteSnapshot = (t: Target) => t.request<Snapshot>('GET', '/admin/v1/database/snapshot');

const riskMark = (c: Change) => (c.risk === 'danger' ? red('!!') : c.risk === 'caution' ? yellow('! ') : green('+ '));

function printChanges(io: Io, changes: Change[]) {
  for (const c of changes) {
    io.out(`${riskMark(c)} ${c.action} ${bold(c.object)}`);
    for (const r of c.reasons) io.out(`     ${dim(r)}`);
  }
}

async function writeMigration(io: Io, p: Project, description: string, changes: Change[]) {
  const slug = description
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 60);
  if (!slug) throw new CliError('Describe the migration, e.g. `bauta migration pull add_profiles`');
  await mkdir(p.migrationsDir, { recursive: true });
  const existing = (await readdir(p.migrationsDir)).map((f) => MIGRATION_NAME_RE.exec(f)?.[1]).filter(Boolean);
  const next = String(Math.max(0, ...existing.map(Number)) + 1).padStart(4, '0');
  const name = `${next}_${slug}.sql`;
  const m = toMigration(changes, description);
  await writeFile(path.join(p.migrationsDir, name), m.up);
  io.out(
    green(`Created ${DIR}/migrations/${name}`) + dim(` (${changes.length} change${changes.length === 1 ? '' : 's'})`),
  );
  if (m.down) {
    await writeFile(path.join(p.migrationsDir, name.replace(/\.sql$/, '.down.sql')), m.down);
    io.out(green(`Created ${DIR}/migrations/${name.replace(/\.sql$/, '.down.sql')}`) + dim(' (rolls it back)'));
  } else io.out(dim('No down migration: some changes cannot be undone automatically (dropped data).'));
  const risk = overallRisk(changes);
  if (risk !== 'safe') {
    io.out('');
    io.out((risk === 'danger' ? red : yellow)(`Risk: ${risk}. Review the migration before applying it:`));
    for (const c of changes.filter((x) => x.risk !== 'safe'))
      io.out(`  ${riskMark(c)} ${c.object}: ${c.reasons.join('; ')}`);
  }
  return name;
}

/** Structured drift: the changes that would turn your migrations' schema into the target's. */
export async function schemaDiff(io: Io, t: Target, p: Project, opts: { declared?: boolean } = {}) {
  const [from, to] = await Promise.all([
    migrationsSnapshot(p, io),
    opts.declared ? declaredSnapshot(p, io) : remoteSnapshot(t),
  ]);
  const changes = diff(from, to);
  const where = opts.declared ? `${DIR}/schema` : `the ${t.kind} database`;
  if (!changes.length) {
    io.out(green(`No differences: ${where} matches ${DIR}/migrations.`));
    return changes;
  }
  io.out(bold(`${where} differs from ${DIR}/migrations:`));
  printChanges(io, changes);
  io.out('');
  io.out(dim(`Capture it in a migration: \`bauta migration ${opts.declared ? 'generate' : 'pull'} <description>\`.`));
  return changes;
}

/**
 * `migration pull`: turn changes made in Studio or the SQL editor (on the local stack, or the
 * linked project with --remote) into a migration file, with its down migration.
 */
export async function pullMigration(io: Io, t: Target, p: Project, description: string) {
  const files = await localFiles(p);
  const applied = new Set(
    (await t.request<{ source: string; name: string }[]>('GET', '/admin/v1/migrations'))
      .filter((m) => m.source === 'app')
      .map((m) => m.name),
  );
  const pending = files.filter((f) => !applied.has(f.name)).map((f) => f.name);
  if (pending.length)
    throw new CliError(
      `Apply pending migrations first (${pending.join(', ')}): otherwise the pulled migration would undo them.`,
      `Run \`bauta migration up${t.kind === 'remote' ? ' --remote' : ''}\`.`,
    );
  const changes = diff(await migrationsSnapshot(p, io), await remoteSnapshot(t));
  if (!changes.length) return io.out(green(`Nothing to pull: the ${t.kind} database matches ${DIR}/migrations.`));
  const name = await writeMigration(io, p, description, changes);
  // Its changes are already in that database: record it there as applied, without running it.
  const written = (await localFiles(p)) as (MigrationFile & { down?: string })[];
  await t.request('POST', '/admin/v1/migrations', {
    migrations: written.map((f) => ({ name: f.name, sql: f.sql, ...(f.down !== undefined ? { down: f.down } : {}) })),
    record_only: [name],
  });
  io.out(dim(`Recorded ${name} as applied on ${t.kind} (its changes are already there).`));
  return name;
}

/** `migration generate`: a migration from bauta/schema/*.sql (the schema as you want it). */
export async function generateMigration(io: Io, p: Project, description: string) {
  const [from, to] = await Promise.all([migrationsSnapshot(p, io), declaredSnapshot(p, io)]);
  const changes = diff(from, to);
  if (!changes.length) return io.out(green(`Nothing to generate: ${DIR}/schema matches ${DIR}/migrations.`));
  return writeMigration(io, p, description, changes);
}

/** `migration down`: roll back the last applied migration with its down migration. */
export async function migrateDown(io: Io, t: Target, opts: { yes?: boolean }) {
  const applied = (
    await t.request<{ source: string; name: string; has_down?: boolean }[]>('GET', '/admin/v1/migrations')
  )
    .filter((m) => m.source === 'app')
    .sort((a, b) => (a.name < b.name ? 1 : -1));
  const last = applied[0];
  if (!last) return io.out(dim(`No migration has been applied on ${t.kind}.`));
  if (!last.has_down)
    throw new CliError(
      `${last.name} has no down migration: add ${last.name.replace(/\.sql$/, '.down.sql')} before applying it next time.`,
    );
  if (!opts.yes) throw new CliError(`This rolls back ${last.name} on ${t.kind}. Run again with --yes to confirm.`);
  const r = await t.request<{ rolled_back: string; duration_ms: number }>('POST', '/admin/v1/migrations/rollback', {
    name: last.name,
    confirm: last.name,
  });
  io.out(`${green('✓')} rolled back ${bold(r.rolled_back)} ${dim(`on ${t.kind} in ${r.duration_ms} ms`)}`);
  return r;
}

/** `schema export`: documentation of the target's schema. */
export async function schemaExport(io: Io, t: Target, format: string, out?: string) {
  if (!['markdown', 'mermaid', 'dbml', 'json'].includes(format))
    throw new CliError('--format must be markdown, mermaid, dbml or json');
  const r = await t.request<unknown>('GET', `/admin/v1/database/export?format=${format}`);
  const text = typeof r === 'string' ? r : `${JSON.stringify(r, null, 2)}\n`;
  if (out) {
    await writeFile(out, text);
    io.out(green(`Wrote ${out}`));
  } else io.out(text.replace(/\n$/, ''));
}
