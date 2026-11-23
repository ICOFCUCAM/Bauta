import { ConfigError, loadConfig } from '../config.js';
import { Database } from '../db/index.js';
import { VERSION } from '../version.js';
import { diagnoseEnv, type Check } from './diagnostics.js';

/**
 * Commands of the server binary, for operators and for `stopalava upgrade` (design 04):
 *
 *   node dist/index.js migrate               apply pending migrations and exit
 *   node dist/index.js check                 diagnose the installation (exit 1 on failures)
 *   node dist/index.js invite-owner <email>  print a one-time invitation for the first owner
 *   node dist/index.js restore-backup <id>   replace the database with a backup, exactly (last-resort rollback)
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
          ? `${applied.length} migrations applied (Stopalava ${VERSION})`
          : `Up to date (Stopalava ${VERSION})`,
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
      const backups = new BackupService(cfg, db, silentLog);
      // Exact: everything created after the backup is gone; the replaced database is kept, renamed.
      const r = await backups.replaceDatabase(id);
      out(`Restored ${id} in ${Math.round(r.duration_ms / 1000)} s. The replaced database is kept as ${r.previous}.`);
      return 0;
    }
    err(`Unknown command: ${command}. Commands: migrate, check, invite-owner <email>, restore-backup <id>, version.`);
    return 2;
  } catch (e) {
    err(`${command} failed: ${(e as Error).message}`);
    return 1;
  } finally {
    await db.close();
  }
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
