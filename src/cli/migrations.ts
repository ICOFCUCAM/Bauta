import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, readdir, writeFile } from 'node:fs/promises';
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
  if (!slug) throw new CliError('Describe the migration, e.g. `stopalava migration new add_profiles`');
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
  if (!rows.length) return io.out(dim(`No migrations yet. Create one with \`stopalava migration new <description>\`.`));
  for (const l of table(rows, ['Migration', `Status (${t.kind})`, 'Applied'])) io.out(l);
  io.out('');
  io.out(
    problems
      ? red(`${problems} problem${problems > 1 ? 's' : ''}: the database and ${DIR}/migrations disagree.`)
      : pending
        ? yellow(`${pending} pending: apply with \`stopalava migration up${t.kind === 'remote' ? ' --remote' : ''}\`.`)
        : green('Up to date.'),
  );
  return { pending, problems };
}

/** Apply pending migrations to the target, or prove they apply (dry run, rolled back). */
export async function migrateUp(io: Io, t: Target, p: Project, opts: { dryRun?: boolean }) {
  const files = await localFiles(p);
  if (!files.length) return io.out(dim('No migrations.'));
  const r = await t.request<{ applied: string[]; would_apply: string[]; unchanged: number }>(
    'POST',
    '/admin/v1/migrations',
    { migrations: files.map((f) => ({ name: f.name, sql: f.sql })), dry_run: Boolean(opts.dryRun) },
  );
  if (opts.dryRun) {
    if (!r.would_apply.length) io.out(green(`Nothing pending on ${t.kind}: ${r.unchanged} already applied.`));
    else {
      io.out(green(`These ${r.would_apply.length} migrations apply cleanly on ${t.kind} (checked, then rolled back):`));
      for (const n of r.would_apply) io.out(`  ${n}`);
    }
    return r;
  }
  if (!r.applied.length) io.out(green(`Up to date on ${t.kind} (${r.unchanged} applied).`));
  for (const n of r.applied) io.out(`${green('✓')} applied ${bold(n)} ${dim(`→ ${t.kind}`)}`);
  return r;
}

// ---------------------------------------------------------------------------- drift (diff)

/** Schemas Stopalava manages itself: not compared. */
const SYSTEM_SCHEMAS = ['pg_catalog', 'information_schema', 'auth', 'storage', 'realtime', 'stopalava', 'sentinel'];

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
  const name = `stopalava_diff_${randomBytes(4).toString('hex')}`;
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
  io.out(dim('Capture changes made outside migrations in a new migration: `stopalava migration new <description>`.'));
  return { extra, missing };
}
