import { spawn } from 'node:child_process';
import { existsSync, lstatSync, readlinkSync, statSync } from 'node:fs';
import path from 'node:path';
import type { ChildProcess } from 'node:child_process';
import { functionSeccompFilter } from './sandbox-profiles.js';

/**
 * The operating-system sandbox around function processes (M2.8, D-10), in addition to Deno's
 * permissions:
 *
 * - bubblewrap gives each process its own mount, PID, IPC, UTS, cgroup and user namespaces, and
 *   a seccomp filter of its own (functionSeccompFilter): it cannot create namespaces, mount or
 *   change its root. Its
 *   file system holds /usr, the Deno binary, the module cache, the harness and that one function
 *   file, all read-only, plus an empty /tmp. None of the server's files, the other functions, or
 *   the server's processes are there, and there is no /proc at all. The network namespace is shared, because the
 *   process reaches the server's egress gateway on 127.0.0.1; Deno's --allow-net limits it to that.
 * - When the server runs as root, the process runs as another user (FUNCTIONS_SANDBOX_UID, default
 *   65534) with no capabilities. Otherwise it keeps the server's user outside its namespace and is
 *   uid 65534 inside it.
 * - Resource limits (rlimits): open files, file size, no core dumps. Memory is limited by the V8
 *   heap (--max-old-space-size), CPU by the runtime's metering.
 */
export interface SandboxConfig {
  /** auto: bubblewrap when it works here; bubblewrap: required; off: Deno's permissions only. */
  mode: 'auto' | 'bubblewrap' | 'off';
  /** User and group to run as when the server is root (null: 65534). */
  uid: number | null;
  gid: number | null;
  maxOpenFiles: number;
  maxFileSizeMb: number;
}

export interface SandboxState {
  /** Whether function processes run inside bubblewrap. */
  active: boolean;
  mode: SandboxConfig['mode'];
  /** Why it is not active (or null). */
  reason: string | null;
  /** The user id function processes have outside their namespace. */
  uid: number | null;
  rlimits: { open_files: number; file_size_mb: number; core_dumps: false } | null;
}

const NOBODY = 65534;

function which(name: string, env = process.env.PATH ?? '/usr/bin:/bin'): string | null {
  for (const dir of env.split(':')) {
    const p = path.join(dir, name);
    try {
      if (statSync(p).isFile()) return p;
    } catch {
      /* next */
    }
  }
  return null;
}

export class Sandbox {
  state: SandboxState;
  private bwrap: string | null;
  private setpriv: string | null;
  private prlimit: string | null;
  private uid: number | null = null;
  private gid: number | null = null;
  /** The function's own seccomp filter (null on architectures BautaBase has no syscall table for). */
  readonly filter = functionSeccompFilter();

  constructor(private cfg: SandboxConfig) {
    this.bwrap = process.env.BWRAP_PATH || which('bwrap');
    this.setpriv = which('setpriv');
    this.prlimit = which('prlimit');
    this.state = { active: false, mode: cfg.mode, reason: 'not checked yet', uid: null, rlimits: null };
  }

  /**
   * Checks that the sandbox works here by running the Deno binary in it (`deno --version`), with
   * the binds the functions will use. Returns the state; in `bubblewrap` mode a failure is an error.
   */
  async probe(deno: string, readOnly: string[]): Promise<SandboxState> {
    const off = (reason: string): SandboxState => {
      this.state = { active: false, mode: this.cfg.mode, reason, uid: process.getuid?.() ?? null, rlimits: null };
      if (this.cfg.mode === 'bubblewrap') throw new Error(`FUNCTIONS_SANDBOX=bubblewrap: ${reason}`);
      return this.state;
    };
    if (this.cfg.mode === 'off') return off('FUNCTIONS_SANDBOX=off');
    if (process.platform !== 'linux') return off('bubblewrap runs on Linux only');
    if (!this.bwrap) return off('bubblewrap (bwrap) is not installed');
    if (!this.prlimit) return off('prlimit (util-linux) is not installed');
    if (!this.filter) return off(`no seccomp filter for this architecture (${process.arch})`);
    const root = process.getuid?.() === 0;
    if (root) {
      if (!this.setpriv) return off('setpriv (util-linux) is not installed');
      this.uid = this.cfg.uid ?? NOBODY;
      this.gid = this.cfg.gid ?? this.cfg.uid ?? NOBODY;
    } else if (this.cfg.uid !== null) {
      return off('FUNCTIONS_SANDBOX_UID needs the server to run as root (it cannot change user otherwise)');
    }
    const { cmd, args } = this.wrap(deno, ['--version'], readOnly);
    const r = await new Promise<{ code: number | null; out: string }>((resolve) => {
      const c = spawn(cmd, args, { stdio: ['ignore', 'pipe', 'pipe', 'pipe'], env: { PATH: '/usr/bin:/bin' } });
      this.sendFilter(c);
      let out = '';
      c.stdout!.on('data', (d: Buffer) => (out += d.toString()));
      c.stderr!.on('data', (d: Buffer) => (out += d.toString()));
      c.on('error', (e) => resolve({ code: -1, out: e.message }));
      c.on('close', (code) => resolve({ code, out }));
      setTimeout(() => c.kill('SIGKILL'), 15_000).unref();
    });
    if (r.code !== 0 || !/deno \d/.test(r.out))
      return off(
        `bubblewrap could not start Deno here (${r.out.trim().split('\n')[0]?.slice(0, 200) || `exit ${r.code}`}). ` +
          'In Docker, install the BautaBase container profiles (docs/functions.md#in-docker-the-bauta-container-profiles)',
      );
    this.state = {
      active: true,
      mode: this.cfg.mode,
      reason: null,
      uid: root ? this.uid : (process.getuid?.() ?? null),
      rlimits: { open_files: this.cfg.maxOpenFiles, file_size_mb: this.cfg.maxFileSizeMb, core_dumps: false },
    };
    return this.state;
  }

  /**
   * The command line that runs `cmd args` in the sandbox, with `readOnly` paths (files or
   * directories) visible at the same place, read-only. Without an active sandbox (or before the
   * probe), during the probe itself, returns the wrapped command anyway: callers check `state`.
   */
  wrap(cmd: string, args: string[], readOnly: string[]): { cmd: string; args: string[] } {
    const bw: string[] = [
      '--unshare-all',
      '--unshare-user', // required, not "if possible": without a user namespace, no sandbox
      // The function's own seccomp filter, read from file descriptor 3 (see seccompFd): no
      // namespaces, mounts or root changes. The container's profiles allow those for bubblewrap's
      // setup; this keeps them from reaching the code inside (docs/functions.md, "OS sandbox").
      '--seccomp',
      '3',
      '--share-net', // the egress gateway is on 127.0.0.1; Deno's --allow-net limits it to that
      '--die-with-parent',
      '--new-session',
      '--uid',
      String(NOBODY),
      '--gid',
      String(NOBODY),
      '--hostname',
      'function',
      '--ro-bind',
      '/usr',
      '/usr',
    ];
    // Merged-/usr systems link these into /usr; older ones have them as directories.
    for (const d of ['/bin', '/sbin', '/lib', '/lib32', '/lib64', '/libx32']) {
      try {
        const st = lstatSync(d);
        if (st.isSymbolicLink()) bw.push('--symlink', readlinkSync(d), d);
        else if (st.isDirectory()) bw.push('--ro-bind', d, d);
      } catch {
        /* not on this system */
      }
    }
    for (const f of ['/etc/ld.so.cache', '/etc/localtime']) if (existsSync(f)) bw.push('--ro-bind', f, f);
    // No /proc: a function needs none, and inside a container the kernel refuses a new one anyway
    // (Docker hides parts of the container's /proc, which a fresh mount would reveal again).
    bw.push('--dev', '/dev', '--tmpfs', '/tmp');
    for (const p of [...new Set([cmd, ...readOnly])]) bw.push('--ro-bind', p, p);
    bw.push('--chdir', '/tmp', '--', cmd, ...args);

    const limits = [
      `--nofile=${this.cfg.maxOpenFiles}:${this.cfg.maxOpenFiles}`,
      `--fsize=${this.cfg.maxFileSizeMb * 1024 * 1024}:${this.cfg.maxFileSizeMb * 1024 * 1024}`,
      '--core=0:0',
      this.bwrap ?? 'bwrap',
      ...bw,
    ];
    if (this.uid !== null && this.setpriv)
      return {
        cmd: this.setpriv,
        args: [
          `--reuid=${this.uid}`,
          `--regid=${this.gid}`,
          '--clear-groups',
          '--inh-caps=-all',
          '--no-new-privs',
          this.prlimit ?? 'prlimit',
          ...limits,
        ],
      };
    return { cmd: this.prlimit ?? 'prlimit', args: limits };
  }

  /**
   * Hands the function's seccomp filter to bubblewrap: spawn the wrapped command with a pipe as
   * file descriptor 3 (`stdio: [..., 'pipe']`) and call this. The filter is smaller than a pipe's
   * buffer, so writing it never waits for bubblewrap.
   */
  sendFilter(child: ChildProcess) {
    const fd3 = child.stdio[3] as import('node:stream').Writable | null | undefined;
    if (!fd3) return;
    fd3.on('error', () => {});
    fd3.end(this.filter ?? Buffer.alloc(0));
  }

  /** Whether the sandbox user must be able to read the binds (the server runs as root and switches). */
  get switchesUser() {
    return this.state.active && this.uid !== null;
  }
}
