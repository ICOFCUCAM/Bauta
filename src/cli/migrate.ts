import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import {
  buildPlan,
  copyDatabase,
  copyObjectMetadata,
  extensionActions,
  inspect,
  planText,
  readState,
  saveState,
  setupStorage,
  targetFacts,
  validate,
  type Inventory,
  type MigrationState,
  type TargetFacts,
} from '../ops/supabase-migrate.js';
import { bold, CliError, dim, green, red, table, yellow, type Io } from './out.js';
import type { Target } from './target.js';
import { importSupabaseUsers } from './users.js';

/**
 * `bauta migrate`: a guided move from a Supabase project, step by step:
 * inspect → plan → auth → database → storage → validate → cutover. The Supabase project is read
 * only (every session on it is read-only); state, the plan and the dump stay in --dir.
 */

export interface MigrateOptions {
  source?: string;
  targetDb?: string;
  dir?: string;
  json?: boolean;
  allowGaps?: boolean;
  dryRun?: boolean;
  sessions?: boolean;
  s3Endpoint?: string;
  s3Region?: string;
  s3AccessKeyId?: string;
  s3SecretAccessKey?: string;
  replaceStoragePolicies?: boolean;
  keepTargetPolicies?: boolean;
}

export interface MigrateDeps {
  /** The BautaBase API (local stack or --remote). */
  target: () => Promise<Target>;
  /** The BautaBase project's database URL (for the database and storage steps). */
  targetDb: () => Promise<string>;
  sleep?: (ms: number) => Promise<void>;
}

const USAGE = 'migrate inspect | plan | auth | database | storage | validate | cutover  [--source postgres://…]';

function sourceOf(o: MigrateOptions) {
  const url = o.source ?? process.env.SUPABASE_DB_URL;
  if (!url)
    throw new CliError(
      'The Supabase database is needed: --source postgres://… or SUPABASE_DB_URL',
      'Supabase → Connect → Session pooler gives the connection string.',
    );
  return url;
}

/** Returns the exit code. */
export async function migrateCommand(io: Io, deps: MigrateDeps, sub: string | undefined, o: MigrateOptions) {
  const dir = path.resolve(o.dir ?? 'supabase-migration');
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  switch (sub) {
    case 'inspect': {
      const inv = await inspect(sourceOf(o));
      let facts: TargetFacts | undefined;
      try {
        facts = await targetFacts(await deps.targetDb(), sourceOf(o), inv);
      } catch {
        facts = undefined; // inspect works without a BautaBase database
      }
      if (o.json) io.out(JSON.stringify({ ...inv, extension_actions: extensionActions(inv, facts) }, null, 2));
      else printInventory(io, inv, facts);
      return 0;
    }
    case 'plan': {
      const { plan } = await planFor(o, deps);
      await mkdir(dir, { recursive: true });
      await writeFile(path.join(dir, 'plan.json'), JSON.stringify(plan, null, 2) + '\n');
      await writeFile(path.join(dir, 'plan.txt'), planText(plan));
      if (o.json) io.out(JSON.stringify(plan, null, 2));
      else for (const l of planText(plan).trimEnd().split('\n')) io.out(l);
      io.err(dim(`Wrote ${path.join(dir, 'plan.json')} and plan.txt`));
      return plan.blockers.length ? 1 : 0;
    }
    case 'auth': {
      const job = await importSupabaseUsers(io, await deps.target(), sourceOf(o), {
        sessions: o.sessions,
        dryRun: o.dryRun,
        json: o.json,
      });
      if (!o.dryRun) await mark(dir, 'auth', job.status);
      return job.status === 'done' ? 0 : 1;
    }
    case 'database': {
      const { inv, facts, plan } = await planFor(o, deps);
      const hard = plan.blockers.filter((b) => b.step === 'database' && !b.override);
      if (hard.length) {
        io.err(red(`The database can't be copied yet (nothing was written):`));
        for (const b of hard) io.err(`  ${b.message}`);
        return 1;
      }
      const r = await copyDatabase(sourceOf(o), await deps.targetDb(), inv, facts, {
        dir,
        allowGaps: o.allowGaps,
        dryRun: o.dryRun,
        log: (l) => io.err(dim(l)),
      });
      if (o.json) io.out(JSON.stringify(r, null, 2));
      if (r.gaps.length) {
        io.out(
          yellow(
            `${r.gaps.length} item(s) not reproduced on BautaBase${o.allowGaps ? ' (accepted with --allow-gaps)' : ''}:`,
          ),
        );
        for (const g of r.gaps) io.out(`  ${g.kind} ${g.name}: ${dim(g.reason)}`);
      }
      if (r.status === 'copied') {
        io.out(green(`Copied ${r.tables} table(s) and ${r.rows} row(s) with their policies, grants and functions.`));
        await mark(dir, 'database', r.gaps.length ? 'copied_with_gaps' : 'copied');
        io.out(dim('Next: bauta migrate storage, then bauta migrate validate.'));
        return 0;
      }
      if (r.status === 'dry_run') {
        io.out(green(`Dry run: the restore of ${r.tables} table(s) worked and was rolled back.`));
        return r.gaps.length ? 1 : 0;
      }
      io.err(red(`Error: ${r.error}`));
      if (r.status === 'stopped')
        io.err(
          dim('Fix them on Supabase or BautaBase, or pass --allow-gaps to copy without them (they stay reported).'),
        );
      return 1;
    }
    case 'storage':
      return storageStep(io, deps, o, dir, sleep);
    case 'validate': {
      const r = await validate(sourceOf(o), await deps.targetDb());
      if (o.json) io.out(JSON.stringify(r, null, 2));
      else printValidation(io, r);
      return r.ok ? 0 : 1;
    }
    case 'cutover':
      return cutover(io, deps, o);
    default:
      throw new CliError(`Usage: bauta ${USAGE}`);
  }
}

async function planFor(o: MigrateOptions, deps: MigrateDeps) {
  const src = sourceOf(o);
  const inv = await inspect(src);
  const facts = await targetFacts(await deps.targetDb(), src, inv);
  return { inv, facts, plan: buildPlan(inv, facts) };
}

async function mark(dir: string, step: string, status: string) {
  const st = await readState(dir);
  st.steps[step] = { at: new Date().toISOString(), status };
  await saveState(dir, st);
}

interface StorageJob {
  status: string;
  error: string | null;
  progress: { files: number; skipped: number; failed: number; errors: string[] };
}

async function storageStep(
  io: Io,
  deps: MigrateDeps,
  o: MigrateOptions,
  dir: string,
  sleep: (ms: number) => Promise<void>,
) {
  const src = sourceOf(o);
  const { inv, facts } = await planFor(o, deps);
  if (!inv.storage.present) {
    io.out('The source has no storage schema: nothing to copy.');
    return 0;
  }
  const targetDb = await deps.targetDb();
  const setup = await setupStorage(targetDb, inv, facts, {
    allowGaps: o.allowGaps,
    replacePolicies: o.replaceStoragePolicies,
    keepTargetPolicies: o.keepTargetPolicies,
  });
  for (const g of setup.gaps) io.out(yellow(`  not reproduced: ${g.name}: ${g.reason}`));
  if (setup.status !== 'done') {
    io.err(red(`Error: ${setup.error}`));
    return 1;
  }
  io.out(
    `Buckets: ${setup.buckets_created.length} created, ${setup.buckets_updated.length} updated. ` +
      `Storage policies: ${setup.policies_created.length} created${setup.policies_dropped.length ? `, ${setup.policies_dropped.length} dropped (${setup.policies_dropped.join(', ')})` : ''}.`,
  );
  const endpoint = o.s3Endpoint ?? process.env.SUPABASE_S3_ENDPOINT;
  const keyId = o.s3AccessKeyId ?? process.env.SUPABASE_S3_ACCESS_KEY_ID;
  const secret = o.s3SecretAccessKey ?? process.env.SUPABASE_S3_SECRET_ACCESS_KEY;
  const withFiles = inv.storage.buckets.filter((b) => b.objects > 0);
  if (!withFiles.length) {
    await mark(dir, 'storage', 'done');
    return 0;
  }
  if (!endpoint || !keyId || !secret) {
    io.out(
      yellow(
        `Files not copied: ${withFiles.reduce((n, b) => n + b.objects, 0)} file(s) need the Supabase S3 endpoint and keys`,
      ),
    );
    io.out(
      dim(
        'Supabase → Storage → S3 Connection: --s3-endpoint https://<ref>.supabase.co/storage/v1/s3 --s3-access-key-id … and SUPABASE_S3_SECRET_ACCESS_KEY',
      ),
    );
    return 1;
  }
  const t = await deps.target();
  const st: MigrationState = await readState(dir);
  let failed = 0;
  for (const b of withFiles) {
    if (st.buckets[b.id]?.status === 'done') {
      io.out(dim(`  ${b.id}: copied by an earlier run (delete ${path.join(dir, 'state.json')} to check again)`));
      continue;
    }
    io.err(dim(`  ${b.id}: copying ${b.objects} file(s)…`));
    const started = await t.request<{ id: string }>('POST', '/admin/v1/storage/imports', {
      type: 's3',
      endpoint,
      region: o.s3Region ?? process.env.SUPABASE_S3_REGION ?? 'us-east-1',
      bucket: b.id,
      access_key_id: keyId,
      secret_access_key: secret,
      force_path_style: true,
      target_bucket: b.id,
    });
    let job: StorageJob;
    for (;;) {
      job = await t.request<StorageJob>('GET', `/admin/v1/storage/imports/${started.id}`);
      if (job.status !== 'running') break;
      await sleep(500);
    }
    const fixed = await copyObjectMetadata(src, targetDb, b.id);
    const ok = job.status === 'completed';
    if (!ok) failed++;
    st.buckets[b.id] = {
      status: ok ? 'done' : 'failed',
      files: job.progress.files,
      skipped: job.progress.skipped,
      at: new Date().toISOString(),
    };
    await saveState(dir, st);
    io.out(
      `  ${b.id}: ${job.progress.files} copied, ${job.progress.skipped} already there, ${job.progress.failed} failed; ${fixed} file(s) given their owner and type`,
    );
    for (const e of job.progress.errors.slice(0, 10)) io.out(red(`    ${e}`));
  }
  st.steps.storage = { at: new Date().toISOString(), status: failed ? 'failed' : 'done' };
  await saveState(dir, st);
  if (failed) {
    io.err(red(`Error: ${failed} bucket(s) had files that failed; run the step again to retry them.`));
    return 1;
  }
  return 0;
}

function printInventory(io: Io, inv: Inventory, facts?: TargetFacts) {
  io.out(bold(`Supabase ${inv.source.host}/${inv.source.database} (PostgreSQL ${inv.source.version})`));
  io.out(`App schemas: ${inv.schemas.join(', ') || 'none'}`);
  io.out('');
  for (const l of table(
    inv.tables.map((t) => [
      `${t.schema}.${t.name}`,
      String(t.rows),
      t.rls ? (t.force_rls ? 'forced' : 'on') : red('off'),
      String(inv.policies.filter((p) => p.schema === t.schema && p.table === t.name).length),
    ]),
    ['Table', 'Rows', 'RLS', 'Policies'],
  ))
    io.out(l);
  io.out('');
  io.out(
    `${inv.functions.length} function(s), ${inv.triggers.length} trigger(s), ${inv.views} view(s), ${inv.sequences} sequence(s), ${inv.grants.length} grant(s)`,
  );
  for (const t of inv.internal_triggers)
    io.out(
      yellow(
        `Trigger ${t.name} on ${t.schema}.${t.table} calls ${t.function}(): not copied (BautaBase has its own ${t.schema})`,
      ),
    );
  io.out('');
  for (const l of table(
    extensionActions(inv, facts).map((e) => {
      const ext = inv.extensions.find((x) => x.name === e.name)!;
      const flag =
        e.action === 'missing' ? red("can't host") : e.action === 'skip' ? dim('not copied') : green(e.action);
      return [e.name, ext.version, e.schema, String(ext.used_by), flag, dim(e.note)];
    }),
    ['Extension', 'Version', 'Schema', 'Used by', 'BautaBase', ''],
  ))
    io.out(l);
  io.out('');
  if (inv.storage.present) {
    for (const l of table(
      inv.storage.buckets.map((b) => [b.id, b.public ? 'public' : 'private', String(b.objects), String(b.bytes)]),
      ['Bucket', 'Access', 'Files', 'Bytes'],
    ))
      io.out(l);
    io.out(`${inv.storage.policies.length} storage policies`);
  } else io.out('No storage schema');
  io.out(
    inv.auth.present
      ? `Auth: ${inv.auth.users} user(s) (${inv.auth.deleted_users} deleted), ${inv.auth.identities} identities`
      : 'No auth schema',
  );
  if (!facts) io.out(dim('Not checked against a BautaBase database (--target-db): extensions show as unchecked.'));
}

function printValidation(io: Io, r: Awaited<ReturnType<typeof validate>>) {
  const areas = [...new Set(r.checks.map((c) => c.area))];
  for (const l of table(
    areas.map((a) => {
      const all = r.checks.filter((c) => c.area === a);
      const bad = all.filter((c) => !c.ok).length;
      return [a, String(all.length), bad ? red(`${bad} differ`) : green('match')];
    }),
    ['Compared', 'Items', 'Result'],
  ))
    io.out(l);
  const bad = r.checks.filter((c) => !c.ok);
  if (bad.length) {
    io.out('');
    for (const l of table(
      bad.slice(0, 200).map((c) => [c.area, c.name, c.source, c.target]),
      ['Area', 'Item', 'Supabase', 'BautaBase'],
    ))
      io.out(l);
  }
  io.out('');
  io.out(r.ok ? green('Everything matches.') : red(`${bad.length} difference(s).`));
}

/** The Supabase project ref, from db.<ref>.supabase.co or a pooler user postgres.<ref>. */
function projectRef(url: string): string | null {
  const u = new URL(url);
  return (
    /^db\.([a-z0-9]{20})\.supabase\.co$/.exec(u.hostname)?.[1] ??
    /^postgres\.([a-z0-9]{20})$/.exec(decodeURIComponent(u.username))?.[1] ??
    null
  );
}

async function cutover(io: Io, deps: MigrateDeps, o: MigrateOptions) {
  const src = sourceOf(o);
  const ref = projectRef(src);
  const old = ref ? `https://${ref}.supabase.co` : '<your Supabase project URL>';
  const t = await deps.target();
  const info = await t
    .request<{ api_url: string; anon_key: string; database?: { direct?: string } }>('GET', '/admin/v1/connect')
    .catch(() => null);
  const api = info?.api_url ?? (t.url || '<your BautaBase URL>');
  io.out(bold('Cutover checklist (this command reads only; Supabase is not changed)'));
  io.out('');
  io.out(bold('1. Final delta'));
  io.out('   Stop writes on Supabase first (maintenance mode in your app), then compare:');
  const r = await validate(src, await deps.targetDb());
  const bad = r.checks.filter((c) => !c.ok);
  if (!bad.length) io.out(green('   Everything matches: no delta left.'));
  else {
    for (const c of bad.slice(0, 50))
      io.out(`   ${yellow('≠')} ${c.area} ${c.name}: Supabase ${c.source}, BautaBase ${c.target}`);
    if (bad.some((c) => c.area === 'auth'))
      io.out('   Users: run `bauta migrate auth` again (users already copied are skipped).');
    if (bad.some((c) => c.area === 'files' || c.area === 'bytes'))
      io.out(
        '   Files: delete the bucket entries in state.json and run `bauta migrate storage` again (copied files are skipped).',
      );
    if (bad.some((c) => c.area === 'rows'))
      io.out(
        '   Rows: the database copy is not incremental; copy the changed rows yourself or repeat the copy into a fresh BautaBase database.',
      );
  }
  io.out('');
  io.out(bold('2. Switch your app'));
  for (const l of table(
    [
      ['SUPABASE_URL (createClient URL)', old, api],
      ['Anon / publishable key', 'Supabase anon key', info?.anon_key ?? '`bauta keys` or Studio → API'],
      ['Service role key (servers only)', 'Supabase service_role key', 'Studio → API (never in a browser app)'],
      ['Public file URLs', `${old}/storage/v1/object/public/…`, `${api}/storage/v1/object/public/…`],
      ['OAuth callback at each provider', `${old}/auth/v1/callback`, `${api}/auth/v1/callback`],
      ['Direct database connections', 'Supabase connection string', info?.database?.direct ?? 'Studio → Connect'],
    ],
    ['Setting', 'Now', 'Change to'],
  ))
    io.out(`   ${l}`);
  io.out('');
  io.out(bold('3. Also'));
  io.out('   - Site URL and redirect URLs: set them in BautaBase’s auth settings (Studio → Authentication).');
  io.out('   - Apps that verify JWTs themselves: use BautaBase’s signing key, not Supabase’s JWT secret.');
  io.out('   - Edge Functions: `bauta compat` lists what they use; deploy them with `bauta functions deploy`.');
  io.out(
    '   - Keep the Supabase project read-only until `bauta migrate validate` passes and the app works on BautaBase.',
  );
  return bad.length ? 1 : 0;
}
