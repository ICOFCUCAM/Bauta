import { ConfigError, loadConfig, type Config } from '../config.js';
import { Database } from '../db/index.js';
import { VERSION } from '../version.js';
import { diagnoseEnv, type Check } from './diagnostics.js';

/**
 * Commands of the server binary, for operators and for `bauta upgrade` (design 04):
 *
 *   node dist/index.js migrate               apply pending migrations and exit
 *   node dist/index.js check                 diagnose the installation (exit 1 on failures)
 *   node dist/index.js invite-owner <email>  print a one-time invitation for the first owner
 *   node dist/index.js restore-backup <id>   replace the database with a backup, exactly (last-resort rollback)
 *   node dist/index.js copy-storage <fs|s3> <fs|s3>  copy every stored file between backends (design 05)
 *   node dist/index.js rotate-jwt-secret [--dry-run|--status]  re-seal stored secrets after changing BAUTA_JWT_SECRET
 *   node dist/index.js pg-upgrade --to <url> [--check] [--keep-writable]  copy everything to a newer PostgreSQL server
 *   node dist/index.js pg-upgrade --data-dir <dir> --new-data-dir <dir> [--link|--clone] [--check]  pg_upgrade in place
 *   node dist/index.js licence <status|installation-id|activate <file|->|deactivate>  the BautaBase licence, offline
 */
export async function runServerCommand(
  command: string,
  args: string[],
  io: { out: (s: string) => void; err: (s: string) => void } = {
    out: (s) => process.stdout.write(`${s}\n`),
    err: (s) => process.stderr.write(`${s}\n`),
  },
): Promise<number> {
  const { out, err } = io;
  if (command === 'version') {
    out(VERSION);
    return 0;
  }
  if (command === 'check') {
    const checks = await diagnoseEnv(process.env);
    printChecks(checks, out);
    return checks.some((c) => c.status === 'fail') ? 1 : 0;
  }
  let cfg;
  try {
    cfg = loadConfig();
  } catch (e) {
    if (e instanceof ConfigError) {
      err(e.message);
      return 78;
    }
    throw e;
  }
  const db = new Database(cfg.databaseUrl, 2);
  try {
    if (command === 'migrate') {
      const applied = await db.migrate(cfg.migrationsDir);
      for (const m of applied) out(`applied ${m.source}/${m.name}`);
      out(
        applied.length
          ? `${applied.length} migrations applied (BautaBase ${VERSION})`
          : `Up to date (BautaBase ${VERSION})`,
      );
      return 0;
    }
    if (command === 'invite-owner') {
      const email = args[0];
      if (!email) {
        err('Usage: invite-owner <email>');
        return 2;
      }
      await db.migrate(cfg.migrationsDir);
      const { AccessService, SERVICE_KEY_ACTOR } = await import('../admin/access.js');
      const { MemberService } = await import('../admin/members.js');
      const { Sentinel } = await import('../sentinel/index.js');
      const access = new AccessService(db, silentLog, cfg);
      const members = new MemberService(db, cfg, access, new Sentinel(db, cfg.sentinel, () => {}));
      const { member, invite_url } = await members.invite(email, 'owner', {
        ...SERVICE_KEY_ACTOR,
        label: 'server-command',
      });
      out(`Invitation for ${member.email} (owner), valid for 7 days, usable once:`);
      out(invite_url);
      return 0;
    }
    if (command === 'restore-backup') {
      const id = args[0];
      if (!id) {
        err('Usage: restore-backup <backup id>   (replaces the database; the current one is kept, renamed)');
        return 2;
      }
      const { BackupService } = await import('../backup/service.js');
      const { createBackend } = await import('../storage/backends.js');
      const backups = new BackupService(cfg, db, silentLog, createBackend(cfg));
      // Exact: everything created after the backup is gone; the replaced database is kept, renamed.
      const r = await backups.replaceDatabase(id);
      out(`Restored ${id} in ${Math.round(r.duration_ms / 1000)} s. The replaced database is kept as ${r.previous}.`);
      // A tolerant restore goes on past errors (as pg_restore does): never hide them.
      if (r.errors)
        err(
          `Warning: the restore reported ${r.errors} ignored errors; check the restored data. The first: ${r.first_errors}`,
        );
      return 0;
    }
    if (command === 'licence' || command === 'license') {
      const [sub, file] = args;
      await db.migrate(cfg.migrationsDir);
      const { LicenceService } = await import('../licensing/service.js');
      const licences = new LicenceService(db, silentLog);
      const print = (r: Awaited<ReturnType<typeof licences.report>>) => {
        out(`Installation id: ${r.installation_id}`);
        out(`Status:          ${r.state}${r.licence ? '' : ' (no licence activated)'}`);
        if (r.licence) {
          out(`Licence:         ${r.licence.id} (${r.licence.plan}, ${r.licence.edition}) for ${r.licence.licensee}`);
          out(
            `Valid:           ${r.licence.starts_at.slice(0, 10)} to ${r.licence.expires_at.slice(0, 10)}, grace ${r.licence.grace_days} days`,
          );
          out(`Updates:         ${r.updates_authorised ? 'authorised' : 'not authorised'}`);
        }
        for (const w of r.warnings) out(`Note: ${w}`);
      };
      if (!sub || sub === 'status') {
        print(await licences.report());
        return 0;
      }
      if (sub === 'installation-id') {
        out(await licences.installationId());
        return 0;
      }
      if (sub === 'activate') {
        if (!file) {
          err('Usage: licence activate <licence file>   (or - to read it from standard input)');
          return 2;
        }
        const { readFile } = await import('node:fs/promises');
        const text = file === '-' ? await readStdin() : await readFile(file, 'utf8');
        print(await licences.activate(text, 'server-command'));
        return 0;
      }
      if (sub === 'deactivate') {
        print(await licences.deactivate('server-command'));
        return 0;
      }
      err('Usage: licence <status|installation-id|activate <file|->|deactivate>');
      return 2;
    }
    if (command === 'copy-storage') {
      const [fromKind, toKind] = args;
      const kinds = ['fs', 's3'];
      if (!kinds.includes(fromKind) || !kinds.includes(toKind) || fromKind === toKind) {
        err('Usage: copy-storage <fs|s3> <fs|s3>   e.g. copy-storage fs s3 (uses STORAGE_DIR and the S3_* settings)');
        return 2;
      }
      const { createBackend } = await import('../storage/backends.js');
      const { copyStorage } = await import('../storage/migrate.js');
      const backend = (kind: string) =>
        createBackend({ ...cfg, storage: { ...cfg.storage, backend: kind as 'fs' | 's3' } });
      const from = backend(fromKind);
      const to = backend(toKind);
      if (toKind === 's3' && !cfg.storage.s3.bucket) {
        err('Set S3_ENDPOINT, S3_BUCKET, S3_ACCESS_KEY_ID and S3_SECRET_ACCESS_KEY first.');
        return 2;
      }
      await from.check();
      await to.check();
      out(`Copying stored files from ${from.description} to ${to.description}…`);
      let last = 0;
      const r = await copyStorage(db.pool, from, to, (done, total) => {
        if (done === total || Date.now() - last > 5000) {
          last = Date.now();
          out(`  ${done}/${total}`);
        }
      });
      out(
        `${r.copied} copied (${(r.bytes / 1024 ** 2).toFixed(1)} MB), ${r.skipped} already there, of ${r.objects} files.`,
      );
      for (const m of r.missing) err(`missing from the source: ${m}`);
      for (const c of r.corrupt) err(`contents don't match the upload checksum (not copied): ${c}`);
      if (r.missing.length || r.corrupt.length) return 1;
      out(`Done. Set STORAGE_BACKEND=${toKind} and restart to use ${to.description}. The source was not changed.`);
      return 0;
    }
    if (command === 'rotate-jwt-secret') {
      return await rotateJwtSecretCommand(cfg, db, args, out, err);
    }
    if (command === 'pg-upgrade') {
      return await pgUpgradeCommand(cfg, args, out, err);
    }
    err(
      `Unknown command: ${command}. Commands: migrate, check, invite-owner <email>, restore-backup <id>, copy-storage <from> <to>, rotate-jwt-secret [--dry-run|--status], pg-upgrade, licence, version.`,
    );
    return 2;
  } catch (e) {
    err(`${command} failed: ${(e as Error).message}`);
    return 1;
  } finally {
    await db.close();
  }
}

async function readStdin(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const c of process.stdin) chunks.push(c as Buffer);
  return Buffer.concat(chunks).toString('utf8');
}

const silentLog = {
  info() {},
  warn() {},
  error() {},
  debug() {},
  trace() {},
  fatal() {},
  child() {
    return silentLog;
  },
  level: 'silent',
  silent() {},
} as unknown as import('fastify').FastifyBaseLogger;

const MARK = { ok: '✓', warn: '!', fail: '✗' } as const;
export function printChecks(checks: Check[], out: (s: string) => void) {
  let area = '';
  for (const c of checks) {
    if (c.area !== area) {
      area = c.area;
      out(`\n${area[0].toUpperCase()}${area.slice(1)}`);
    }
    out(`  ${MARK[c.status]} ${c.title}`);
    if (c.status !== 'ok' && c.detail) out(`      ${c.detail}`);
    if (c.status !== 'ok' && c.fix) out(`      Fix: ${c.fix}`);
  }
  const fails = checks.filter((c) => c.status === 'fail').length;
  const warns = checks.filter((c) => c.status === 'warn').length;
  out(`\n${fails} failed, ${warns} warnings, ${checks.length - fails - warns} passed`);
}

const PG_UPGRADE_USAGE = [
  'Usage:',
  '  pg-upgrade --to <postgres://… newer, empty server> [--check] [--keep-writable]',
  '      Copy roles, the database and its branches to the newer server, then compare every table.',
  '  pg-upgrade --data-dir <old cluster> --new-data-dir <new cluster> [--old-bin <dir>] [--new-bin <dir>]',
  '             [--link | --clone] [--locale <locale>] [--check]',
  '      pg_upgrade in place, with PostgreSQL stopped. Run it as the user that owns the data directory.',
].join('\n');

async function pgUpgradeCommand(
  cfg: Config,
  args: string[],
  out: (s: string) => void,
  err: (s: string) => void,
): Promise<number> {
  const { PgUpgrader, PgUpgradeError } = await import('./pg-upgrade.js');
  const opt = (name: string) => {
    const i = args.indexOf(name);
    return i >= 0 ? args[i + 1] : undefined;
  };
  const flag = (name: string) => args.includes(name);
  const known = new Set([
    '--to',
    '--check',
    '--keep-writable',
    '--data-dir',
    '--new-data-dir',
    '--old-bin',
    '--new-bin',
    '--link',
    '--clone',
    '--locale',
  ]);
  if (args.some((a) => a.startsWith('--') && !known.has(a)) || (!opt('--to') && !opt('--data-dir'))) {
    err(PG_UPGRADE_USAGE);
    return 2;
  }
  const up = new PgUpgrader(cfg);
  const level = { ok: '✓', info: '·', warn: '!', block: '✗' } as const;
  try {
    const to = opt('--to');
    if (to) {
      const { checks } = await up.check(to);
      for (const c of checks) out(`  ${level[c.level]} ${c.title}${c.detail ? `\n      ${c.detail}` : ''}`);
      if (checks.some((c) => c.level === 'block')) {
        err('The upgrade cannot start (✗ above).');
        return 1;
      }
      if (flag('--check')) {
        out('Ready. Run again without --check to copy.');
        return 0;
      }
      const job = await up.startCopy({ targetUrl: to, readOnly: !flag('--keep-writable'), by: 'cli' });
      let from = 0;
      for (;;) {
        const log = await up.logOf(job.id, from);
        if (log.text) out(log.text.trimEnd());
        from = log.next;
        const now = await up.get(job.id);
        if (now.status !== 'running' && from >= log.size) {
          for (const w of now.warnings) out(`! ${w}`);
          return now.status === 'succeeded' ? 0 : 1;
        }
        await new Promise((r) => setTimeout(r, 500));
      }
    }
    const dataDir = opt('--data-dir')!;
    const newDataDir = opt('--new-data-dir');
    if (!newDataDir) {
      err(PG_UPGRADE_USAGE);
      return 2;
    }
    const { readFile } = await import('node:fs/promises');
    const oldMajor = (await readFile(`${dataDir}/PG_VERSION`, 'utf8').catch(() => '')).trim();
    const servers = await up.installedServers();
    const newest = servers.filter((v) => v.pg_upgrade).at(-1);
    const job = await up.inPlace({
      oldDataDir: dataDir,
      newDataDir,
      oldBinDir: opt('--old-bin') ?? `/usr/lib/postgresql/${oldMajor}/bin`,
      newBinDir: opt('--new-bin') ?? newest?.bin ?? '',
      mode: flag('--link') ? 'link' : flag('--clone') ? 'clone' : 'copy',
      check: flag('--check'),
      locale: opt('--locale'),
      by: 'cli',
      print: out,
    });
    return job.status === 'succeeded' ? 0 : 1;
  } catch (e) {
    if (e instanceof PgUpgradeError) {
      err(e.message);
      return 1;
    }
    throw e;
  }
}

const ROTATE_USAGE = 'Usage: rotate-jwt-secret [--dry-run] [--grace-days <1-90>] [--force] | --status';

async function rotateJwtSecretCommand(
  cfg: Config,
  db: Database,
  args: string[],
  out: (s: string) => void,
  err: (s: string) => void,
): Promise<number> {
  const { rotateSecrets, pendingReseal, RotationError, DERIVED_FROM_SECRET } = await import('./secret-rotation.js');
  const flags = new Set(args.filter((a) => a.startsWith('--')));
  const gi = args.indexOf('--grace-days');
  const graceDays = gi >= 0 ? Number(args[gi + 1]) : 7;
  const known = new Set(['--dry-run', '--grace-days', '--force', '--status']);
  if ([...flags].some((f) => !known.has(f)) || !Number.isInteger(graceDays) || graceDays < 1 || graceDays > 90) {
    err(ROTATE_USAGE);
    return 2;
  }
  await db.migrate(cfg.migrationsDir);
  if (flags.has('--status')) {
    const last = (
      await db.query(`SELECT rotated_at, grace_until, actor FROM bauta.secret_rotations ORDER BY id DESC LIMIT 1`)
    ).rows[0];
    out(
      last
        ? `Last rotation: ${new Date(last.rotated_at).toISOString()} by ${last.actor}; grace period until ${new Date(last.grace_until).toISOString()}`
        : 'No rotation has been run',
    );
    out(`BAUTA_JWT_SECRET_PREVIOUS: ${cfg.jwtSecretPrevious ? 'set' : 'not set'}`);
    if (!cfg.jwtSecretPrevious && !cfg.vaultKeyPrevious) return 0;
    const pending = await pendingReseal(cfg);
    if (!pending.length) out('Every stored value opens with the current key.');
    for (const p of pending) out(`  still sealed with the previous key: ${p.label}: ${p.pending}`);
    if (last && new Date(last.grace_until) < new Date() && !pending.length)
      out('The grace period is over: remove BAUTA_JWT_SECRET_PREVIOUS and restart.');
    return pending.length ? 1 : 0;
  }
  const dryRun = flags.has('--dry-run');
  let report;
  try {
    report = await rotateSecrets(cfg, {
      dryRun,
      graceDays,
      actor: `operator:${process.env.USER ?? 'cli'}`,
      force: flags.has('--force'),
    });
  } catch (e) {
    if (e instanceof RotationError) {
      err(e.message);
      return 1;
    }
    throw e;
  }
  out(dryRun ? 'Dry run: every change below was made and rolled back.' : 'Re-sealed with the current key:');
  for (const d of report.databases) {
    out(`${d.database}:`);
    for (const s of d.stores)
      if (s.rows)
        out(
          `  ${s.label} (${s.table}.${s.column}): ${s.resealed} of ${s.rows} re-sealed${s.unreadable ? `, ${s.unreadable} unreadable (left as they are)` : ''}`,
        );
    if (d.vault !== null) out(`  Vault secrets: ${d.vault} re-sealed`);
  }
  for (const f of report.failed) err(`  ${f.database}: not re-sealed: ${f.error}`);
  out('Changed with the secret (not stored):');
  for (const line of DERIVED_FROM_SECRET) out(`  - ${line}`);
  if (dryRun) out('Run again without --dry-run to commit.');
  else
    out(
      `Keep BAUTA_JWT_SECRET_PREVIOUS set until ${report.graceUntil.toISOString()} (the grace period), then remove it and restart. Check with: rotate-jwt-secret --status`,
    );
  return report.failed.length ? 1 : 0;
}
