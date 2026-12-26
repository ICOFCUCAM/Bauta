# Security review: the Bauta container profiles for the Edge Functions sandbox, December 2026

**Status: implemented, tested locally and passing in CI on Ubuntu 24.04 with AppArmor enforcing;
not yet verified on the production server.** The sandbox must not be reported as active on
bautabase.no until `bauta sandbox verify` passes there (see
[Verification still required](#verification-still-required)).

## The problem

On bautabase.no (Ubuntu 24.04, Docker, `kernel.apparmor_restrict_unprivileged_userns = 1`), Studio
shows "bwrap: No permissions to create a new namespace": Edge Functions run with Deno's permissions
only, without the OS sandbox around each process. Two things stop bubblewrap in the Bauta container:

1. **Docker's default seccomp profile** allows `clone` with namespace flags, `unshare`, `mount`,
   `umount2` and `sethostname` only to containers with `CAP_SYS_ADMIN`, and `pivot_root` to none.
   Reproduced locally: the same error under Docker's default profile, and none under Bauta's.
2. **Docker's default AppArmor profile** denies every mount and, on Ubuntu 24.04 with the host
   restriction on, user namespaces.

## Decision (owner-approved option A)

A dedicated profile pair for the Bauta container only, each Docker's default plus what bubblewrap
needs. Rejected: turning off `kernel.apparmor_restrict_unprivileged_userns` host-wide (weakens every
workload on the server, FlyttGo included), `seccomp=unconfined` or `apparmor=unconfined` (removes
far more than needed), `CAP_SYS_ADMIN` or `--privileged` (gives the container the host's mounts),
and `systempaths=unconfined` (unhides `/proc` paths for the whole container).

## What changes

| Layer                                              | Before                                                                                                                                              | After                                                                                                                                                                                                                                                                        |
| -------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Host                                               | `apparmor_restrict_unprivileged_userns = 1`                                                                                                         | Unchanged. Two files added: `/etc/apparmor.d/bauta-container`, `/etc/bauta/sandbox/bauta-seccomp.json`.                                                                                                                                                                      |
| Docker daemon                                      | Default seccomp and AppArmor                                                                                                                        | Unchanged.                                                                                                                                                                                                                                                                   |
| Database, Caddy, FlyttGo and every other container | `docker-default`, built-in seccomp                                                                                                                  | Unchanged: the profiles are named only in the Bauta service, and only when the operator sets `BAUTA_APPARMOR_PROFILE` and `BAUTA_SECCOMP_PROFILE`. With them unset, the compose files resolve to `apparmor=docker-default` and `seccomp=builtin`, Docker's defaults.         |
| Bauta container                                    | `docker-default`, built-in seccomp, no new privileges, non-root (`node`), no capabilities (`cap_drop: ALL` in `bauta deploy` files), read-only root | The same, except: seccomp also allows the six calls below; AppArmor also allows user namespaces and the mounts listed in the profile.                                                                                                                                        |
| Each function process                              | Deno permissions only (the sandbox didn't start)                                                                                                    | Deno permissions, plus bubblewrap: its own namespaces, a file system of `/usr`, Deno, the harness and its own file (read-only) and an empty `/tmp`, **no `/proc`**, uid 65534, rlimits, and **its own seccomp filter** with no namespaces, mounts, root changes or `chroot`. |

### The six seccomp additions (and only these)

| Call          | Condition                                                                                                                   | Purpose                                                     |
| ------------- | --------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------- |
| `clone`       | flags masked with all seven namespace flags equal user + mount + PID + IPC + UTS (± cgroup); never `CLONE_NEWNET`; not s390 | the function's namespaces                                   |
| `unshare`     | flags exactly `CLONE_NEWUSER`                                                                                               | a second user namespace for uid 65534, without capabilities |
| `mount`       | none (kernel: only in a mount namespace owned by the caller's user namespace)                                               | the function's file system                                  |
| `umount2`     | none (same kernel rule)                                                                                                     | detach the container's file system                          |
| `pivot_root`  | none (same kernel rule)                                                                                                     | switch to the function's root                               |
| `sethostname` | none (own UTS namespace only)                                                                                               | hostname `function`                                         |

Docker's profile is vendored byte-for-byte (`runtime/sandbox/docker-default-seccomp.json`, SHA-256
recorded in `runtime/sandbox/NOTICE`, excluded from formatting); a unit test checks that Bauta's
profile is that file with exactly these rules appended, nothing changed or removed. The calls were
taken from an `strace` of bubblewrap 0.8/0.9 building the sandbox exactly as Bauta invokes it.

### The AppArmor profile

`bauta-container`, printed in full in [docs/functions.md](../functions.md#in-docker-the-bauta-container-profiles)
(a unit test checks the docs hold exactly what Bauta prints). Docker's `docker-default` rule for
rule (moby/profiles/apparmor v0.3.1), plus: `userns,`; twelve `mount`/`pivot_root` rules in place
of `deny mount`, each limited to bubblewrap's flags and to `/`, `/tmp`, `/newroot` and `/oldroot`
inside its fresh mount namespace; and `unix`, `io_uring` and `mqueue`, which ABI 4.0 (needed for
`userns`) no longer includes in `network`, to keep what Docker's ABI 3.0 profile allows. Every
`/proc`, `/sys`, `sysrq-trigger`, `kcore`, signal and ptrace rule of Docker's is kept.

### Two changes to the sandbox itself

- **No `/proc` in the sandbox.** Inside a container the kernel refuses a fresh `proc` mount (Docker
  hides parts of the container's `/proc`; a new mount would reveal them). Rather than unhide them
  (`systempaths=unconfined`), functions get no `/proc`: no process of the container or the host is
  visible at all. Deno and all 23 function integration tests work without it
  (`Deno.memoryUsage().rss` reads 0).
- **The function's own seccomp filter** (`functionSeccompFilter`, classic BPF, x86-64 and arm64),
  passed to `bwrap --seccomp` on file descriptor 3. Filters stack, so the permissions above reach
  bubblewrap's setup and nothing after: the function cannot use `unshare`, `setns`, `mount`,
  `umount2`, `pivot_root`, `chroot`, the new mount API, or `clone` with any namespace flag; `clone3`
  answers "not implemented" so the C library falls back to `clone`; another architecture's calls
  kill the process; x32 calls are refused. (bubblewrap's `--disable-userns` was tried first and
  does not work in a container: it writes `/proc/sys/user/max_user_namespaces`, which Docker mounts
  read-only.) On architectures without a syscall table the sandbox reports itself unavailable
  rather than run without the filter.

## Threat analysis

| Threat                                                                | Mitigation                                                                                                                                                             | Test                                                                                                                                                      |
| --------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------- |
| A function escapes Deno and reads the server's files, secrets or code | Not in its mount namespace; no `/proc`, so no `/proc/<server>/environ`                                                                                                 | `function-sandbox` escape test; `sandbox verify`                                                                                                          |
| …reads another function's code or another project's data              | Only its own file is bound; each project is its own container and directories                                                                                          | `function-sandbox`, `function-sandbox-tenants` (two projects: code, files, secret, database, API)                                                         |
| …reaches the Docker socket                                            | Not mounted in the container; checked from both the container and the sandbox                                                                                          | `sandbox verify`                                                                                                                                          |
| …gains privileges                                                     | uid 65534, no capabilities, `no_new_privs`; container non-root without capabilities                                                                                    | `function-sandbox`; `sandbox verify`                                                                                                                      |
| …uses user namespaces or mounts as kernel attack surface              | The function's own filter refuses them                                                                                                                                 | `function-sandbox` seccomp test; unit BPF interpreter                                                                                                     |
| The new permissions are used outside bubblewrap                       | Only processes in the Bauta container have them, and the kernel limits mounts to namespaces they own                                                                   | Docker test: in the container itself, `unshare -n`, `unshare -m`, `mount` and a mount from a new user namespace onto the container's file system all fail |
| Other workloads weakened                                              | Profiles named only in the Bauta service; host setting untouched                                                                                                       | CI job compares the database's and Caddy's profiles, the sysctl, Docker's security options and the loaded AppArmor profiles before and after              |
| A profile is tampered with between container and host                 | The host checks both files against SHA-256 hashes published in the docs (and tested to match the code) before loading                                                  | Install command (`sha256sum -c`)                                                                                                                          |
| A profile fails to load                                               | Docker refuses to start the container (fails closed). With `FUNCTIONS_SANDBOX=bubblewrap`, a sandbox that doesn't start makes functions unavailable, never unsandboxed | CI job; stand-in container under Docker's default seccomp: `verify` exits 1 and the sandbox is refused                                                    |

## Residual risks

1. **Kernel attack surface for the Bauta server process.** Processes in the Bauta container (the
   Node server, not functions) can now create user namespaces and mount inside them. Exploiting
   that needs code execution in the server first, and the kernel's user-namespace code is the same
   surface any unprivileged process has on a host without the Ubuntu restriction. Keep the kernel
   patched.
2. **Network isolation of a function is Deno's alone.** The sandbox shares the container's network
   namespace (the egress gateway is on `127.0.0.1`). A function that escaped Deno could open
   connections the container can, for example to its own project's database (whose password it
   does not have). Moving functions into their own network namespace, with the gateway over a Unix
   socket, is the next step.
3. **No cgroup limits** on the number of processes or non-heap memory per function (unchanged).
4. **The profile's mount rules are path-based**, written from bubblewrap's behaviour today. A
   bubblewrap upgrade that changes its scratch paths would make the sandbox refuse to start (fail
   closed), not loosen anything. CI catches it.
5. **AppArmor ABI 4.0** requires AppArmor 4 (Ubuntu 24.04 and later). On hosts without AppArmor,
   Docker ignores `apparmor=`; seccomp and the function filter still apply.

## Tests and results

Local (this machine has seccomp but no AppArmor):

| Test                                                                                                                                                                                                                | Result                                                                     |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------- |
| Unit: `test/unit/sandbox-profiles.test.ts` (seccomp = Docker + exactly six rules; vendored hash; Docker's AppArmor rules kept; docs hold the full profile, syscall list and hashes; BPF filter on x86-64 and arm64) | 5/5 pass                                                                   |
| Unit: whole suite                                                                                                                                                                                                   | 333/333 pass                                                               |
| Integration: `function-sandbox` (isolation, nested namespaces/mounts/chroot refused, rlimits, fail-closed mode)                                                                                                     | 5/5 pass                                                                   |
| Integration: `function-sandbox-tenants` (two projects; Deno and OS layers)                                                                                                                                          | 3/3 pass                                                                   |
| Integration: `functions` (every function feature, now sandboxed with no `/proc` and the filter)                                                                                                                     | 23/23 pass                                                                 |
| Integration: `deploy`, `deploy-projects`, `platform` (compose files, OpenAPI)                                                                                                                                       | 11/11, 5/5, 3/3 pass                                                       |
| Docker 29 with Docker's default seccomp, no-new-privileges: bubblewrap                                                                                                                                              | refused: "No permissions to create a new namespace" (the production error) |
| Docker 29 with Bauta's seccomp, no-new-privileges, `--read-only`, `--cap-drop ALL`, user `node`, `node:22-bookworm-slim` + bubblewrap: `bauta sandbox verify`                                                       | every check passes except "AppArmor profile" (no AppArmor here)            |
| Same container, Docker's default seccomp: `bauta sandbox verify`                                                                                                                                                    | exit 1; the sandbox is refused (fails closed)                              |
| `apparmor_parser -Q -K` (AppArmor 4.0.1 userspace)                                                                                                                                                                  | the profile compiles                                                       |

First CI run (head `0354437`) on Ubuntu 24.04 with AppArmor enforcing: the default profiles refused
the sandbox as expected; command 1 installed the profiles; the container ran under
`bauta-container (enforce)` and only it had the profile. But AppArmor denied one mount: bubblewrap
0.12.0 (the version in the image, newer than the 0.9.0 traced locally) bind-mounts the container's
`/proc` at `/proc` inside its own scratch root while building the function's root. The sandbox
did not start, and functions were refused (fail closed). The step reported success anyway, because
`verify | tee` hid the exit code. Fixed: one rule for that mount (it reaches only bubblewrap's
scratch root, which is detached before the function runs), and every step of the job now runs with
`pipefail`.

Second run (head `e98d81b`): with that rule, `bauta sandbox verify` passed every check under
`bauta-container (enforce)` and the kernel logged no AppArmor denials. The next step failed with
401: `bauta deploy init` turns the old `service_role` key off, and the test used it. The job's
throwaway deployment now turns it back on (`API_LEGACY_KEYS_ENABLED=true`); production defaults are
unchanged.

Third run (head `eb7a334`, re-run once after the runner's port 443 was taken when Caddy started):
every step of the `functions-sandbox-profiles` job passed, and every other CI job passed:

| Step (GitHub Actions, `ubuntu-24.04`, AppArmor enforcing, `kernel.apparmor_restrict_unprivileged_userns = 1`) | Result                                                                                                                                                                                                                                                                                                                                                                               |
| ------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Docker's default profiles                                                                                     | `verify` exits 1: `AppArmor profile docker-default (enforce)` and `bwrap: No permissions to create a new namespace` (the production error); functions are refused                                                                                                                                                                                                                    |
| Command 1 from the docs                                                                                       | both hashes `OK`; `aa-status` lists `bauta-container`                                                                                                                                                                                                                                                                                                                                |
| Command 2 from the docs                                                                                       | `verify`: all 25 checks pass, including `AppArmor profile bauta-container (enforce)`, `function: user uid 65534 (nobody)`, no `/proc`, the server's environment unreadable, no function code, storage, backups, app files, `/etc/passwd`, `/root` or Docker socket, `/usr` read-only, user namespaces, network namespaces, mounts and `chroot` refused; the host sysctl is still `1` |
| Only Bauta has the profiles                                                                                   | `bauta-bauta-1 apparmor=bauta-container` with the Bauta seccomp; `bauta-db-1` and `bauta-caddy-1` `apparmor=docker-default` with no security options changed                                                                                                                                                                                                                         |
| Bauta keeps working                                                                                           | health and readiness, `bauta check` (17 pass, 2 warnings, 0 failed), the admin API reports `sandbox.active`, a function is deployed and invoked: `{"ok":true,"f":"NotCapable"}` (it could not read `/etc/passwd`)                                                                                                                                                                    |
| AppArmor profile unloaded                                                                                     | Docker refuses to start Bauta: `unable to apply apparmor profile`                                                                                                                                                                                                                                                                                                                    |
| Seccomp file missing                                                                                          | Docker refuses to start Bauta: `opening seccomp profile (/etc/bauta/sandbox/bauta-seccomp.json) failed: no such file or directory`                                                                                                                                                                                                                                                   |
| Restored                                                                                                      | `verify` passes all checks again                                                                                                                                                                                                                                                                                                                                                     |
| Rollback from the docs                                                                                        | while in use: `A container still uses bauta-container ...` and nothing is removed; after the settings are removed and Bauta redeployed: `Rolled back`, the profile unloaded, both files gone, the sysctl still `1`, Docker's security options identical to before                                                                                                                    |

## Verification still required

Passing CI does not show that the profile works on the production host. Before the sandbox is
declared operational on bautabase.no, run command 2's check on vmi3870045 and keep its output:
every line must pass, the AppArmor line must read `bauta-container (enforce)`, only Bauta's
container may list `bauta-container`, and `kernel.apparmor_restrict_unprivileged_userns` must
still be `1`.
