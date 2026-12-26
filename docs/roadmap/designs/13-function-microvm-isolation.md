# Design 13: MicroVM isolation for untrusted function tenants (evaluation)

Status: **evaluation only, nothing built.** Adopting either option adds a new runtime to BautaBase and needs the owner's approval. The guide for what exists today is [functions.md](../../functions.md#security-model).

## What we have

Every invocation is its own Deno process with no file, environment, subprocess, FFI or network permissions; outbound `fetch` goes through the egress gateway (SSRF checks, per-function [outbound policy](../../functions.md#outbound-policy)); the heap is capped (`memory_mb`), wall-clock time is capped (`timeout_ms`) and CPU time is measured and capped ([CPU limits](../../functions.md#cpu-limits)). This is strong enough for code written by the project's own team, the case BautaBase is built for.

What it does not give is a **separate kernel**. All functions share the host kernel with the BautaBase server. A bug in V8 or in Deno's permission checks, followed by a Linux kernel exploit, would reach the server. For a deployment that runs code from **untrusted tenants** (a platform where strangers deploy functions), that is the boundary that matters, and it is where microVMs come in.

## Options

### gVisor (`runsc`)

A user-space kernel that intercepts the sandboxed process's system calls, so the process talks to gVisor, not to the host kernel.

- **What changes:** each invocation (or each warm process) is started with `runsc` around the Deno process, from a minimal OCI bundle (Deno binary, the function's cached code, read-only). The runtime's `spawn` becomes "start a sandbox"; stdin/stdout framing and the egress gateway stay as they are, with the gateway reached through a socket mounted into the sandbox instead of a loopback port.
- **Costs:** about 50–150 ms extra start-up per sandbox and slower system calls (the function's I/O is all `fetch` and stdout, so this matters less than for databases); 15–30 MB extra memory per sandbox. Warm instances hide most of the start-up cost. CPU measurement moves from `/proc/<pid>/stat` to the sandbox's cgroup (`cpu.stat`), which is also how a hard limit (`cpu.max`) could be set.
- **Operations:** a static binary, no hardware virtualization needed, so it works on ordinary cloud VMs. Needs root or rootless setup with user namespaces, and a seccomp-capable kernel.

### Firecracker

A minimal virtual machine monitor (KVM) that boots a small Linux guest per microVM.

- **What changes:** a guest image (kernel plus a root filesystem with Deno), a small agent inside the guest that receives the code and the request over vsock, and a pool of pre-booted (or snapshot-restored) microVMs in place of warm processes. The egress gateway is reached over vsock or a tap device with a firewall.
- **Costs:** about 125 ms to boot, or a few milliseconds from a snapshot; at least 5 MB of VMM memory plus the guest's memory (realistically 64–128 MB per microVM); a second kernel image and root filesystem to build, patch and ship.
- **Operations:** needs `/dev/kvm`, so bare metal or cloud instances with nested virtualization; most small VPS plans don't have it. Jailer setup, cgroups, networking and snapshot management are substantial new operational work.

## Comparison

|                      | Today (process + Deno permissions) | gVisor                     | Firecracker                      |
| -------------------- | ---------------------------------- | -------------------------- | -------------------------------- |
| Kernel boundary      | shared host kernel                 | user-space kernel          | separate guest kernel (KVM)      |
| Extra start-up       | –                                  | ~50–150 ms                 | ~125 ms (ms from a snapshot)     |
| Extra memory per run | –                                  | ~15–30 MB                  | guest memory, 64 MB or more      |
| Host requirements    | none                               | seccomp, user namespaces   | `/dev/kvm`                       |
| New things to ship   | –                                  | `runsc` binary, OCI bundle | VMM, guest kernel, rootfs, agent |

## Recommendation

Keep process isolation as the default. If BautaBase is offered to untrusted tenants, add **gVisor as an opt-in runtime** first (`FUNCTIONS_SANDBOX=gvisor`): it runs on the same hosts, keeps the runtime's protocol, and its cost is mostly hidden by warm instances. Firecracker gives the strongest boundary but needs KVM hosts and a guest image pipeline; consider it only for a hosted multi-tenant service on bare metal.

## Why this needs the owner's approval

- It is a **new runtime dependency** outside npm (a system binary, and for Firecracker a kernel and root filesystem), which the project's rules don't allow without approval, and which the Docker image and `deploy init` would have to install and keep patched.
- It changes the **host requirements** (user namespaces or KVM) and so which servers BautaBase supports.
- It changes **performance and memory budgets** for every function, and the tests and benchmarks that document them.
- It adds a **security-critical component** whose updates BautaBase would have to follow.
