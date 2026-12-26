import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import {
  APPARMOR_PROFILE,
  apparmorProfile,
  dockerDefaultSeccompPath,
  FUNCTION_DENIED_SYSCALLS,
  functionSeccompFilter,
  SECCOMP_ADDITIONS,
  seccompProfile,
} from '../../src/functions/sandbox-profiles.js';
import { profileSha256 } from '../../src/cli/sandbox.js';

test("the container's seccomp profile is Docker's default plus exactly the documented additions", () => {
  const docker = JSON.parse(readFileSync(dockerDefaultSeccompPath(), 'utf8')) as Record<string, unknown> & {
    syscalls: unknown[];
  };
  const ours = seccompProfile();
  // Nothing of Docker's is changed or removed: the same default action, architectures and rules.
  assert.equal(ours.defaultAction, 'SCMP_ACT_ERRNO');
  for (const k of Object.keys(docker)) if (k !== 'syscalls') assert.deepEqual(ours[k], docker[k], k);
  assert.deepEqual(ours.syscalls.slice(0, docker.syscalls.length), docker.syscalls);
  assert.deepEqual(ours.syscalls.slice(docker.syscalls.length), SECCOMP_ADDITIONS);
  // The additions, by name: what docs/functions.md lists.
  assert.deepEqual(
    SECCOMP_ADDITIONS.map((r) => r.names.join()),
    ['clone', 'clone', 'unshare', 'mount', 'umount2', 'pivot_root', 'sethostname'],
  );
  // clone: only bubblewrap's namespaces, never a network namespace.
  const CLONE_NEWNET = 0x40000000;
  for (const r of SECCOMP_ADDITIONS.filter((x) => x.names[0] === 'clone')) {
    const [arg] = r.args!;
    assert.equal(arg.op, 'SCMP_CMP_MASKED_EQ');
    assert.equal(arg.value & CLONE_NEWNET, CLONE_NEWNET, 'the mask covers CLONE_NEWNET');
    assert.equal(arg.valueTwo! & CLONE_NEWNET, 0, 'and requires it to be unset');
  }
  assert.deepEqual(SECCOMP_ADDITIONS.find((r) => r.names[0] === 'unshare')!.args, [
    { index: 0, value: 0x10000000, op: 'SCMP_CMP_EQ' }, // CLONE_NEWUSER alone
  ]);
});

test("Docker's profile is vendored unchanged (runtime/sandbox/NOTICE)", () => {
  const sum = createHash('sha256').update(readFileSync(dockerDefaultSeccompPath())).digest('hex');
  assert.match(readFileSync(new URL('../../runtime/sandbox/NOTICE', import.meta.url), 'utf8'), new RegExp(sum));
});

test("the AppArmor profile keeps Docker's rules and changes only what bubblewrap needs", () => {
  const p = apparmorProfile();
  assert.match(p, new RegExp(`^profile ${APPARMOR_PROFILE} flags=\\(attach_disconnected,mediate_deleted\\) \\{$`, 'm'));
  // Docker's default profile (moby/profiles/apparmor v0.3.1), rule for rule.
  for (const rule of [
    'network,',
    'capability,',
    'file,',
    'umount,',
    'deny network alg,',
    'deny network vsock,',
    'deny @{PROC}/* w,',
    'deny @{PROC}/{[^1-9/],[^1-9/][^0-9/],[^1-9s/][^0-9y/][^0-9s/],[^1-9/][^0-9/][^0-9/][^0-9/]*}/** w,',
    'deny @{PROC}/sys/[^k]** w,',
    'deny @{PROC}/sys/kernel/{?,??,[^s][^h][^m]**} w,',
    'deny @{PROC}/sysrq-trigger rwklx,',
    'deny @{PROC}/kcore rwklx,',
    'deny /sys/[^f]*/** wklx,',
    'deny /sys/firmware/** rwklx,',
    'deny /sys/devices/virtual/powercap/** rwklx,',
    'deny /sys/kernel/security/** rwklx,',
    'signal (receive) peer=unconfined,',
    `signal (send,receive) peer=${APPARMOR_PROFILE},`,
    `ptrace (trace,tracedby,read,readby) peer=${APPARMOR_PROFILE},`,
  ])
    assert.ok(
      p.split('\n').some((l) => l.replace(/\s+#.*$/, '') === `  ${rule}`),
      rule,
    );
  // The changes: user namespaces, and bubblewrap's mounts in place of "deny mount".
  assert.ok(p.includes('  userns,\n'));
  assert.doesNotMatch(p, /^\s*deny mount/m);
  // Exactly these mount and root-change rules, each for one step of bubblewrap's setup and limited to
  // /, /tmp, /proc, /newroot and /oldroot in the mount namespace it has just created: adding or
  // widening one has to change this list.
  const mounts = p
    .split('\n')
    .filter((l) => /^\s+(mount|pivot_root)\b/.test(l))
    .map((l) => l.trim());
  assert.deepEqual(mounts, [
    'mount options in (rw, rslave, silent) -> /,',
    'mount options in (rw, rprivate, silent) -> /oldroot/,',
    'mount options in (rw, bind, rbind, silent) /oldroot/proc/ -> /proc/,',
    'mount options in (rw, bind, rbind, silent) /tmp/newroot/ -> /tmp/newroot/,',
    'mount fstype=tmpfs options in (rw, nosuid, nodev, silent) tmpfs -> /tmp/,',
    'mount fstype=tmpfs options in (rw, nosuid, nodev, silent) tmpfs -> /newroot/{,**},',
    'mount fstype=devpts options in (rw, nosuid, noexec, silent) devpts -> /newroot/dev/pts/,',
    'mount options in (rw, bind, rbind, silent) /oldroot/** -> /newroot/{,**},',
    'mount options in (rw, bind, rbind, silent) /newroot/{,**} -> /newroot/{,**},',
    'mount options in (ro, rw, remount, bind, nosuid, nodev, noexec, relatime, silent) -> /newroot/{,**},',
    'pivot_root oldroot=/tmp/oldroot/ /tmp/,',
    'pivot_root oldroot=/newroot/ /newroot/,',
  ]);
  assert.throws(() => apparmorProfile('Bad Name'));
});

test('docs/functions.md lists every seccomp addition and holds the complete AppArmor profile', () => {
  const doc = readFileSync(new URL('../../docs/functions.md', import.meta.url), 'utf8');
  assert.ok(doc.includes(apparmorProfile()), 'the profile in the docs is the one BautaBase writes');
  for (const name of ['clone', 'unshare', 'mount', 'umount2', 'pivot_root', 'sethostname'])
    assert.match(doc, new RegExp(`\\| \`${name}\``), name);
  for (const name of FUNCTION_DENIED_SYSCALLS) assert.ok(doc.includes(`\`${name}\``), name);
  // The install command checks each file against the hash of what this release prints.
  for (const kind of ['apparmor', 'seccomp'] as const)
    assert.ok(doc.includes(`${profileSha256(kind)} `), `${kind} hash in the install command`);
});

// A classic-BPF interpreter for the function's filter: just the instructions it uses.
const ARCH = { x64: 0xc000003e, arm64: 0xc00000b7 };
function run(prog: Buffer, data: { arch: number; nr: number; arg0?: number }) {
  const word = (off: number) =>
    off === 0 ? data.nr : off === 4 ? data.arch : off === 16 ? (data.arg0 ?? 0) >>> 0 : assert.fail(`load ${off}`);
  let acc = 0;
  for (let pc = 0; pc < prog.length / 8; pc++) {
    const code = prog.readUInt16LE(pc * 8);
    const jt = prog.readUInt8(pc * 8 + 2);
    const jf = prog.readUInt8(pc * 8 + 3);
    const k = prog.readUInt32LE(pc * 8 + 4);
    if (code === 0x20) acc = word(k);
    else if (code === 0x15) pc += acc === k ? jt : jf;
    else if (code === 0x35) pc += acc >= k ? jt : jf;
    else if (code === 0x45) pc += (acc & k) !== 0 ? jt : jf;
    else if (code === 0x06) return k;
    else assert.fail(`opcode ${code}`);
  }
  return assert.fail('fell off the end');
}
const ALLOW = 0x7fff0000;
const EPERM = 0x00050001;
const ENOSYS = 0x00050026;
const KILL = 0x80000000;

test("the function's own filter: no namespaces, mounts or root changes; everything else as before", () => {
  const nr = {
    x64: { read: 0, clone: 56, clone3: 435, unshare: 272, mount: 165, pivot_root: 155, setns: 308, mount_setattr: 442 },
    arm64: {
      read: 63,
      clone: 220,
      clone3: 435,
      unshare: 97,
      mount: 40,
      pivot_root: 41,
      setns: 268,
      mount_setattr: 442,
    },
  };
  const THREAD = 0x003d0f00; // glibc's pthread_create flags (CLONE_VM|CLONE_FS|CLONE_FILES|...)
  for (const arch of ['x64', 'arm64'] as const) {
    const prog = functionSeccompFilter(arch)!;
    const t = (n: number, arg0?: number) => run(prog, { arch: ARCH[arch], nr: n, arg0 });
    const n = nr[arch];
    assert.equal(t(n.read), ALLOW, `${arch} read`);
    assert.equal(t(n.clone, THREAD), ALLOW, `${arch} threads`);
    assert.equal(t(n.clone, 0x11 /* SIGCHLD: fork */), ALLOW, `${arch} fork`);
    for (const flag of [0x00020000, 0x02000000, 0x04000000, 0x08000000, 0x10000000, 0x20000000, 0x40000000])
      assert.equal(t(n.clone, 0x11 | flag), EPERM, `${arch} clone with namespace 0x${flag.toString(16)}`);
    assert.equal(t(n.clone3), ENOSYS, `${arch} clone3 falls back to clone`);
    for (const s of ['unshare', 'mount', 'pivot_root', 'setns', 'mount_setattr'] as const)
      assert.equal(t(n[s]), EPERM, `${arch} ${s}`);
    // Another architecture's calls (e.g. 32-bit) are not allowed in through the back door.
    assert.equal(run(prog, { arch: 0x40000003, nr: n.read }), KILL, `${arch} foreign arch`);
  }
  // x32 calls on x86-64 are refused outright.
  assert.equal(run(functionSeccompFilter('x64')!, { arch: ARCH.x64, nr: 0x40000000 + 272 }), EPERM);
  assert.equal(functionSeccompFilter('ia32'), null);
});
