import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, realpathSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { findDeno } from '../functions/runtime.js';
import { Sandbox } from '../functions/sandbox.js';
import { APPARMOR_PROFILE, apparmorProfile, seccompProfile } from '../functions/sandbox-profiles.js';
import { bold, CliError, dim, green, red, yellow, type Io } from './out.js';

const USAGE =
  'Usage: bauta sandbox profile <apparmor|seccomp>  Print a BautaBase container profile, for the host to install\n' +
  '       bauta sandbox verify [--json]             Inside the BautaBase container: check the profiles and the function sandbox';

/** The exact contents of each profile file, as `bauta sandbox profile` prints it. */
export function profileFile(kind: 'apparmor' | 'seccomp'): string {
  return kind === 'apparmor' ? apparmorProfile() : JSON.stringify(seccompProfile(), null, 2) + '\n';
}

export const profileSha256 = (kind: 'apparmor' | 'seccomp') =>
  createHash('sha256').update(profileFile(kind)).digest('hex');

export interface Check {
  name: string;
  ok: boolean;
  detail: string;
  /** A failed warning doesn't fail the verification. */
  warn?: boolean;
}

const read = (f: string) => {
  try {
    return readFileSync(f, 'utf8').trim();
  } catch {
    return null;
  }
};
const statusField = (name: string) =>
  new RegExp(`^${name}:\\s*(.+)$`, 'm').exec(read('/proc/self/status') ?? '')?.[1]?.trim() ?? null;

/** What the container itself runs under: the profiles, no privileges, no Docker socket. */
export function containerChecks(): Check[] {
  const label = (read('/proc/self/attr/apparmor/current') ?? read('/proc/self/attr/current') ?? '').replace(/\0/g, '');
  const restrict = read('/proc/sys/kernel/apparmor_restrict_unprivileged_userns');
  const uid = process.getuid?.() ?? -1;
  const capEff = statusField('CapEff');
  const sockets = ['/var/run/docker.sock', '/run/docker.sock', '/run/containerd/containerd.sock'].filter((s) =>
    existsSync(s),
  );
  return [
    {
      name: 'AppArmor profile',
      ok: label === `${APPARMOR_PROFILE} (enforce)`,
      detail: label || 'AppArmor is not active in this container',
    },
    {
      name: 'seccomp filter',
      ok: statusField('Seccomp') === '2',
      detail: statusField('Seccomp') === '2' ? 'filtering' : `Seccomp: ${statusField('Seccomp') ?? 'unknown'}`,
    },
    {
      name: 'no new privileges',
      ok: statusField('NoNewPrivs') === '1',
      detail: `NoNewPrivs: ${statusField('NoNewPrivs')}`,
    },
    { name: 'not root', ok: uid !== 0, detail: `uid ${uid}` },
    { name: 'no capabilities', ok: /^0+$/.test(capEff ?? ''), detail: `CapEff: ${capEff}` },
    { name: 'no Docker socket', ok: sockets.length === 0, detail: sockets.join(', ') || 'none mounted' },
    {
      name: "host's user-namespace restriction",
      ok: restrict === '1',
      warn: true,
      detail:
        restrict === null
          ? 'not an Ubuntu kernel with this setting'
          : `kernel.apparmor_restrict_unprivileged_userns = ${restrict}${restrict === '1' ? ' (kept on)' : ''}`,
    },
  ];
}

/** Each line: "<name>\t<ok|LEAK>\t<detail>". Run by /bin/sh in exactly the sandbox a function gets. */
export function isolationScript(o: { serverPid: number; secretPaths: string[] }) {
  const lines = [
    `t() { if eval "$2" >/dev/null 2>&1; then printf '%s\\tLEAK\\t%s\\n' "$1" "$3"; else printf '%s\\tok\\t%s\\n' "$1" "$4"; fi; }`,
    `[ "$(id -u)" = 65534 ] && printf 'user\\tok\\tuid 65534 (nobody)\\n' || printf 'user\\tLEAK\\tuid %s\\n' "$(id -u)"`,
    `t 'no /proc' 'test -e /proc/1' "/proc/1 is visible" 'no processes of the container or host are visible'`,
    `t "server's environment" 'cat /proc/${o.serverPid}/environ' "read the server's environment" 'unreadable'`,
    ...o.secretPaths.map(
      (p) => `t ${JSON.stringify(`no ${p}`)} ${JSON.stringify(`test -e ${p}`)} "${p} is visible" 'not there'`,
    ),
    `t 'no Docker socket' 'test -e /var/run/docker.sock || test -e /run/docker.sock' 'a Docker socket is visible' 'not there'`,
    `t '/usr read-only' 'touch /usr/.bauta-probe' 'wrote to /usr' 'read-only'`,
    `t 'no user namespaces' 'unshare -U true' 'created a user namespace' 'refused'`,
    `t 'no network namespace' 'unshare -n true' 'created a network namespace' 'refused'`,
    `t 'no mounts' 'mount -t tmpfs none /tmp' 'mounted a file system' 'refused'`,
    `t 'no chroot' 'chroot /tmp true' 'changed root' 'refused'`,
    `[ "$(hostname)" = function ] && printf 'own hostname\\tok\\tfunction\\n' || printf 'own hostname\\tLEAK\\t%s\\n' "$(hostname)"`,
  ];
  return lines.join('\n');
}

/** Runs the isolation script in the function sandbox; null when the sandbox doesn't start here. */
export async function sandboxChecks(sandbox: Sandbox, binds: string[], serverPid: number, secretPaths: string[]) {
  // The shell's real path: /bin is a link into /usr on most systems, and a bind can't go on a link.
  const sh = realpathSync('/bin/sh');
  const { cmd, args } = sandbox.wrap(sh, ['-c', isolationScript({ serverPid, secretPaths })], binds);
  const r = await new Promise<{ code: number | null; out: string }>((resolve) => {
    const c = spawn(cmd, args, { stdio: ['ignore', 'pipe', 'pipe', 'pipe'], env: { PATH: '/usr/bin:/bin' } });
    sandbox.sendFilter(c);
    let out = '';
    c.stdout!.on('data', (d: Buffer) => (out += d.toString()));
    c.stderr!.on('data', (d: Buffer) => (out += d.toString()));
    c.on('error', (e) => resolve({ code: -1, out: e.message }));
    c.on('close', (code) => resolve({ code, out }));
  });
  const checks: Check[] = [];
  for (const line of r.out.split('\n')) {
    const [name, res, detail] = line.split('\t');
    if (detail !== undefined) checks.push({ name: `function: ${name}`, ok: res === 'ok', detail });
  }
  if (!checks.length) checks.push({ name: 'function sandbox', ok: false, detail: r.out.trim().slice(0, 300) });
  return checks;
}

async function verify(io: Io, json: boolean | undefined): Promise<number> {
  const checks = containerChecks();
  const deno = findDeno();
  const fnDir = path.resolve(process.env.FUNCTIONS_DIR ?? './functions-data');
  const harnessDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', 'runtime');
  const appDir = path.resolve(harnessDir, '..');
  // What a function would reach if the sandbox let it: other functions' code, the server's data,
  // its code and configuration, and the container's users.
  const secretPaths = [
    ...new Set([
      path.join(fnDir, 'code'),
      path.resolve(process.env.STORAGE_DIR ?? '/data/storage'),
      '/data/backups',
      path.join(appDir, 'dist'),
      path.join(appDir, 'package.json'),
      '/etc/passwd',
      '/root',
    ]),
  ];
  if (!deno) checks.push({ name: 'function sandbox', ok: false, detail: 'Deno is not installed here' });
  else {
    const sandbox = new Sandbox({ mode: 'bubblewrap', uid: null, gid: null, maxOpenFiles: 256, maxFileSizeMb: 16 });
    const binds = [harnessDir, ...[path.join(fnDir, 'deno')].filter((d) => existsSync(d))];
    try {
      await sandbox.probe(deno, binds);
      checks.push({ name: 'function sandbox starts', ok: true, detail: 'bubblewrap ran Deno' });
      checks.push(...(await sandboxChecks(sandbox, [...binds, deno], process.pid, secretPaths)));
    } catch (e) {
      checks.push({ name: 'function sandbox starts', ok: false, detail: (e as Error).message.slice(0, 300) });
    }
  }
  const failed = checks.filter((c) => !c.ok && !c.warn);
  if (json) io.out(JSON.stringify({ ok: failed.length === 0, checks }, null, 2));
  else {
    for (const c of checks)
      io.out(`${c.ok ? green('✓') : c.warn ? yellow('!') : red('✗')} ${bold(c.name)}  ${dim(c.detail)}`);
    io.out(
      failed.length === 0
        ? green('The function sandbox is working under the BautaBase container profiles.')
        : red(
            `${failed.length} check${failed.length === 1 ? '' : 's'} failed: functions are not sandboxed as documented.`,
          ),
    );
  }
  return failed.length === 0 ? 0 : 1;
}

export async function sandboxCommand(io: Io, sub: string | undefined, rest: string[], o: { json?: boolean }) {
  if (sub === 'profile') {
    // Only prints: loading the AppArmor profile is a command the operator runs as root after
    // checking its hash (docs/functions.md#os-sandbox), so nothing from a container runs as root.
    const kind = rest[0];
    if (kind !== 'apparmor' && kind !== 'seccomp') throw new CliError(USAGE);
    io.out(profileFile(kind).replace(/\n$/, ''));
    return 0;
  }
  if (sub === 'verify') return verify(io, o.json);
  throw new CliError(USAGE);
}
