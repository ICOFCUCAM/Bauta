import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * The Bauta container's own security profiles (docs/functions.md, "OS sandbox"): Docker's defaults,
 * plus only what bubblewrap needs to build an Edge Function's sandbox. They apply to the Bauta
 * container alone, never to the database, Caddy or anything else on the server, and the host's
 * `kernel.apparmor_restrict_unprivileged_userns` setting stays as it is.
 *
 * Docker's default seccomp profile allows namespaces and mounts only to containers with
 * CAP_SYS_ADMIN (which the Bauta container must never have) and pivot_root to none; its default
 * AppArmor profile denies every mount and, on Ubuntu 24.04, user namespaces. bubblewrap needs those
 * calls to give each function its own namespaces and file system. The kernel still requires the
 * caller to hold CAP_SYS_ADMIN in the namespace it changes, which an unprivileged process has only
 * in a user namespace it just created: the container's own mounts and namespaces stay out of reach.
 * Inside the sandbox, the function's own filter (functionSeccompFilter) takes all of that away again.
 */

/** The AppArmor profile's name, as Docker's `security_opt: apparmor=...` refers to it. */
export const APPARMOR_PROFILE = 'bauta-container';

const CLONE_NEWNS = 0x00020000;
const CLONE_NEWCGROUP = 0x02000000;
const CLONE_NEWUTS = 0x04000000;
const CLONE_NEWIPC = 0x08000000;
const CLONE_NEWUSER = 0x10000000;
const CLONE_NEWPID = 0x20000000;
const CLONE_NEWNET = 0x40000000;
/** Every namespace flag clone(2) takes: Docker's default profile allows clone only with none of them. */
const NAMESPACE_FLAGS =
  CLONE_NEWNS | CLONE_NEWCGROUP | CLONE_NEWUTS | CLONE_NEWIPC | CLONE_NEWUSER | CLONE_NEWPID | CLONE_NEWNET;
/** The namespaces bubblewrap creates for a function (`--unshare-all --share-net`): no new network. */
const BWRAP_NAMESPACES = CLONE_NEWNS | CLONE_NEWUTS | CLONE_NEWIPC | CLONE_NEWUSER | CLONE_NEWPID;

interface SeccompRule {
  names: string[];
  action: 'SCMP_ACT_ALLOW';
  args?: { index: number; value: number; valueTwo?: number; op: string }[];
  excludes?: { arches?: string[] };
  comment: string;
}

/**
 * Everything added to Docker's default seccomp profile, and why. Nothing is removed from it. The
 * unit test checks that the generated profile is Docker's plus exactly these.
 */
export const SECCOMP_ADDITIONS: SeccompRule[] = [
  {
    names: ['clone'],
    action: 'SCMP_ACT_ALLOW',
    // Masked comparison on the flags: exactly bubblewrap's namespaces, with or without a cgroup
    // namespace (it adds one where the kernel has them). Never CLONE_NEWNET: functions share the
    // container's network, limited by Deno to the egress gateway.
    args: [
      { index: 0, value: NAMESPACE_FLAGS, valueTwo: BWRAP_NAMESPACES | CLONE_NEWCGROUP, op: 'SCMP_CMP_MASKED_EQ' },
    ],
    excludes: { arches: ['s390', 's390x'] },
    comment: "bubblewrap: a function's process in new user, mount, PID, IPC, UTS and cgroup namespaces",
  },
  {
    names: ['clone'],
    action: 'SCMP_ACT_ALLOW',
    args: [{ index: 0, value: NAMESPACE_FLAGS, valueTwo: BWRAP_NAMESPACES, op: 'SCMP_CMP_MASKED_EQ' }],
    excludes: { arches: ['s390', 's390x'] },
    comment: 'bubblewrap: the same, on kernels without cgroup namespaces',
  },
  {
    names: ['unshare'],
    action: 'SCMP_ACT_ALLOW',
    args: [{ index: 0, value: CLONE_NEWUSER, op: 'SCMP_CMP_EQ' }],
    comment: "bubblewrap: a second user namespace for the function's user id, without capabilities",
  },
  {
    names: ['mount'],
    action: 'SCMP_ACT_ALLOW',
    comment:
      "bubblewrap: the function's file system (tmpfs, proc, devpts, read-only binds). The kernel allows it only in a mount namespace the caller's own user namespace owns",
  },
  {
    names: ['umount2'],
    action: 'SCMP_ACT_ALLOW',
    comment: "bubblewrap: detaching the container's file system from the function's",
  },
  {
    names: ['pivot_root'],
    action: 'SCMP_ACT_ALLOW',
    comment: "bubblewrap: switching to the function's root file system",
  },
  {
    names: ['sethostname'],
    action: 'SCMP_ACT_ALLOW',
    comment: 'bubblewrap: the hostname "function", in its own UTS namespace',
  },
];

const here = path.dirname(fileURLToPath(import.meta.url));
/** Docker's default seccomp profile, vendored unchanged (runtime/sandbox/NOTICE). */
export const dockerDefaultSeccompPath = () =>
  path.resolve(here, '..', '..', 'runtime', 'sandbox', 'docker-default-seccomp.json');

/** The Bauta container's seccomp profile: Docker's default, plus SECCOMP_ADDITIONS. */
export function seccompProfile(): Record<string, unknown> & { syscalls: unknown[] } {
  const base = JSON.parse(readFileSync(dockerDefaultSeccompPath(), 'utf8')) as Record<string, unknown> & {
    syscalls: unknown[];
  };
  return { ...base, syscalls: [...base.syscalls, ...SECCOMP_ADDITIONS] };
}

/**
 * The Bauta container's AppArmor profile: Docker's default profile (moby/profiles/apparmor v0.3.1),
 * with the changes marked "Bauta:". ABI 4.0 (AppArmor 4, Ubuntu 24.04), because only it has the
 * `userns` rule; under it `network` no longer covers unix sockets, io_uring and message queues, so
 * they are allowed explicitly to keep what Docker's ABI 3.0 profile allows.
 */
export function apparmorProfile(name = APPARMOR_PROFILE): string {
  if (!/^[a-z][a-z0-9-]{0,62}$/.test(name)) throw new Error('profile name: lowercase letters, digits and dashes');
  return `# Bauta container profile (docs/functions.md, "OS sandbox"): Docker's default AppArmor profile
# (github.com/moby/profiles/apparmor v0.3.1, Apache-2.0, Copyright The Moby Authors), with the
# changes marked "Bauta:" so bubblewrap can build each Edge Function's sandbox. Applied to the
# Bauta container only. Printed by \`bauta sandbox profile apparmor\`; do not edit.
abi <abi/4.0>,
#include <tunables/global>

profile ${name} flags=(attach_disconnected,mediate_deleted) {
  #include <abstractions/base>

  network,
  # Bauta: ABI 4.0 no longer includes these in "network" or leaves them unmediated; Docker's
  # profile (ABI 3.0) allows them.
  unix,
  io_uring,
  mqueue,
  # Disallow obsolete socket families removed from the Linux kernel.
  deny network ax25,
  deny network ipx,
  deny network appletalk,
  deny network netrom,
  deny network rose,
  deny network econet,
  deny network atmsvc,
  deny network irda,
  deny network wanpipe,
  deny network isdn,
  deny network caif,
  # Disallow AF_ALG (Linux kernel crypto API).
  deny network alg,
  # Disallow AF_VSOCK to prevent host/guest communication.
  deny network vsock,
  capability,
  file,
  umount,

  # Bauta: bubblewrap creates user namespaces (the host's kernel.apparmor_restrict_unprivileged_userns
  # stays on; this profile is what allows them, for this container only).
  userns,

  # Bauta: only the mounts bubblewrap makes to build a function's root, instead of Docker's
  # "deny mount". The kernel allows them only in the mount namespace bubblewrap just created.
  mount options in (rw, rslave, silent) -> /,
  mount options in (rw, rprivate, silent) -> /oldroot/,
  # bubblewrap 0.10 and later: the container's /proc, inside bubblewrap's own scratch root only
  # (never the function's), to reach the new root through /proc/self/fd while building it.
  mount options in (rw, bind, rbind, silent) /oldroot/proc/ -> /proc/,
  mount options in (rw, bind, rbind, silent) /tmp/newroot/ -> /tmp/newroot/,
  mount fstype=tmpfs options in (rw, nosuid, nodev, silent) tmpfs -> /tmp/,
  mount fstype=tmpfs options in (rw, nosuid, nodev, silent) tmpfs -> /newroot/{,**},
  mount fstype=devpts options in (rw, nosuid, noexec, silent) devpts -> /newroot/dev/pts/,
  mount options in (rw, bind, rbind, silent) /oldroot/** -> /newroot/{,**},
  mount options in (rw, bind, rbind, silent) /newroot/{,**} -> /newroot/{,**},
  mount options in (ro, rw, remount, bind, nosuid, nodev, noexec, relatime, silent) -> /newroot/{,**},
  pivot_root oldroot=/tmp/oldroot/ /tmp/,
  pivot_root oldroot=/newroot/ /newroot/,

  deny @{PROC}/* w,   # deny write for all files directly in /proc (not in a subdir)
  # deny write to files not in /proc/<number>/** or /proc/sys/**
  deny @{PROC}/{[^1-9/],[^1-9/][^0-9/],[^1-9s/][^0-9y/][^0-9s/],[^1-9/][^0-9/][^0-9/][^0-9/]*}/** w,
  deny @{PROC}/sys/[^k]** w,  # deny /proc/sys except /proc/sys/k* (effectively /proc/sys/kernel)
  deny @{PROC}/sys/kernel/{?,??,[^s][^h][^m]**} w,  # deny everything except shm* in /proc/sys/kernel/
  deny @{PROC}/sysrq-trigger rwklx,
  deny @{PROC}/kcore rwklx,

  deny /sys/[^f]*/** wklx,
  deny /sys/f[^s]*/** wklx,
  deny /sys/fs/[^c]*/** wklx,
  deny /sys/fs/c[^g]*/** wklx,
  deny /sys/fs/cg[^r]*/** wklx,
  deny /sys/firmware/** rwklx,
  deny /sys/devices/virtual/powercap/** rwklx,
  deny /sys/kernel/security/** rwklx,

  # Host (privileged) processes may send signals to container processes.
  signal (receive) peer=unconfined,
  # runc may send signals to container processes (for "docker stop").
  signal (receive) peer=runc,
  # crun may send signals to container processes (for "docker stop").
  signal (receive) peer=crun,
  # Container processes may send signals amongst themselves.
  signal (send,receive) peer=${name},
  signal (send,receive) peer="${name}//&unconfined",
  # allow processes within the container to trace each other, provided all other LSM and yama settings allow it.
  ptrace (trace,tracedby,read,readby) peer=${name},
  ptrace (trace,tracedby,read,readby) peer="${name}//&unconfined",
}
`;
}

/**
 * The filter bubblewrap installs on the function itself, just before Deno starts (`bwrap
 * --seccomp`). Filters only ever add up, so this narrows whatever the container allows: the
 * function cannot create namespaces, mount, or change its root, even though bubblewrap could. With
 * it, the namespace permissions in SECCOMP_ADDITIONS reach bubblewrap's own setup and nothing after.
 */
export const FUNCTION_DENIED_SYSCALLS = [
  'unshare',
  'setns',
  'mount',
  'umount2',
  'pivot_root',
  'chroot',
  'open_tree',
  'move_mount',
  'fsopen',
  'fsconfig',
  'fsmount',
  'fspick',
  'mount_setattr',
] as const;

const SYSCALLS: Record<'x64' | 'arm64', { arch: number; nr: Record<string, number> }> = {
  x64: {
    arch: 0xc000003e, // AUDIT_ARCH_X86_64
    nr: {
      clone: 56,
      clone3: 435,
      unshare: 272,
      setns: 308,
      mount: 165,
      umount2: 166,
      pivot_root: 155,
      chroot: 161,
      open_tree: 428,
      move_mount: 429,
      fsopen: 430,
      fsconfig: 431,
      fsmount: 432,
      fspick: 433,
      mount_setattr: 442,
    },
  },
  arm64: {
    arch: 0xc00000b7, // AUDIT_ARCH_AARCH64
    nr: {
      clone: 220,
      clone3: 435,
      unshare: 97,
      setns: 268,
      mount: 40,
      umount2: 39,
      pivot_root: 41,
      chroot: 51,
      open_tree: 428,
      move_mount: 429,
      fsopen: 430,
      fsconfig: 431,
      fsmount: 432,
      fspick: 433,
      mount_setattr: 442,
    },
  },
};

const EPERM = 1;
const ENOSYS = 38;
const RET_ALLOW = 0x7fff0000;
const RET_ERRNO = (e: number) => 0x00050000 | e;
const RET_KILL_PROCESS = 0x80000000;

/**
 * The function's seccomp filter as a classic BPF program (struct sock_filter[], little-endian), for
 * this machine's architecture; null where Bauta has no syscall table (only x86-64 and arm64).
 */
export function functionSeccompFilter(arch: string = process.arch): Buffer | null {
  const t = SYSCALLS[arch as 'x64' | 'arm64'];
  if (!t) return null;
  type Ins = { code: number; k: number; jt?: string; jf?: string; label?: string };
  const LD = 0x20; // BPF_LD | BPF_W | BPF_ABS
  const JEQ = 0x15; // BPF_JMP | BPF_JEQ | BPF_K
  const JGE = 0x35; // BPF_JMP | BPF_JGE | BPF_K
  const JSET = 0x45; // BPF_JMP | BPF_JSET | BPF_K
  const RET = 0x06; // BPF_RET | BPF_K
  const prog: Ins[] = [
    { code: LD, k: 4 }, // seccomp_data.arch
    { code: JEQ, k: t.arch, jf: 'kill' },
    { code: LD, k: 0 }, // seccomp_data.nr
  ];
  // x32 system calls on x86-64 (the same calls under other numbers): refused outright.
  if (arch === 'x64') prog.push({ code: JGE, k: 0x40000000, jt: 'eperm' });
  for (const name of FUNCTION_DENIED_SYSCALLS) prog.push({ code: JEQ, k: t.nr[name], jt: 'eperm' });
  // clone3 passes its flags in memory, out of a filter's reach: "not implemented" makes the C
  // library fall back to clone, whose flags are checked below.
  prog.push({ code: JEQ, k: t.nr.clone3, jt: 'enosys' });
  prog.push({ code: JEQ, k: t.nr.clone, jf: 'allow' });
  prog.push({ code: LD, k: 16 }); // the low 32 bits of args[0]: clone's flags
  prog.push({ code: JSET, k: NAMESPACE_FLAGS, jt: 'eperm' });
  prog.push({ code: RET, k: RET_ALLOW, label: 'allow' });
  prog.push({ code: RET, k: RET_ERRNO(EPERM), label: 'eperm' });
  prog.push({ code: RET, k: RET_ERRNO(ENOSYS), label: 'enosys' });
  prog.push({ code: RET, k: RET_KILL_PROCESS, label: 'kill' });
  const at = new Map(prog.flatMap((p, i) => (p.label ? [[p.label, i] as const] : [])));
  const out = Buffer.alloc(prog.length * 8);
  prog.forEach((p, i) => {
    const rel = (l?: string) => {
      if (!l) return 0;
      const d = at.get(l)! - (i + 1);
      if (d < 0 || d > 255) throw new Error('seccomp filter: jump out of range');
      return d;
    };
    out.writeUInt16LE(p.code, i * 8);
    out.writeUInt8(rel(p.jt), i * 8 + 2);
    out.writeUInt8(rel(p.jf), i * 8 + 3);
    out.writeUInt32LE(p.k >>> 0, i * 8 + 4);
  });
  return out;
}
