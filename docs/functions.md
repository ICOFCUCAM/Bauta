# Edge Functions

![Edge Functions run behind Sentinel and reach PostgreSQL through the same APIs and rules as your app](images/architecture/functions.svg)

Edge Functions run your own server-side TypeScript or JavaScript on BautaBase: payment webhooks, emails, calls to third-party APIs, and anything else that shouldn't run in a browser. They're written exactly like Supabase Edge Functions:

```ts
Deno.serve(async (req) => {
  const { name } = await req.json();
  return Response.json({ message: `Hello, ${name}!` });
});
```

`export default { fetch(req) { … } }` works too.

## Deploying

From **Studio → Edge Functions**: create a function, edit it, click **Deploy**, and try it from the **Test** panel. Or use the API with the service key:

```bash
curl -X PUT http://localhost:8000/admin/v1/functions/hello \
  -H "apikey: $SERVICE_ROLE_KEY" -H 'content-type: application/json' \
  -d '{"source": "Deno.serve(() => new Response(\"hi\"))"}'
```

| Setting             | Default   |                                                                                                                                                                                                                     |
| ------------------- | --------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `verify_jwt`        | `true`    | Require the anon key, the service key, or a user's access token. Set it to `false` for public endpoints such as incoming webhooks from Stripe or GitHub, and verify those requests' signatures inside the function. |
| `timeout_ms`        | `10000`   | 100 ms – 150 s, covering the whole request including a streamed response. The process is killed when the time runs out.                                                                                             |
| `memory_mb`         | `128`     | 32 – 1024 MB heap                                                                                                                                                                                                   |
| `egress`            | `default` | Outbound policy: `default` (the project default, see [Outbound policy](#outbound-policy)), `none` (only this project's API) or `allow_list` (only `allowed_hosts`)                                                  |
| `allowed_hosts`     | `null`    | The hosts an `allow_list` function may call, e.g. `["api.stripe.com", "*.sendgrid.net"]`. `null` is the project default and `[]` is the same as `egress: "none"`.                                                   |
| `cpu_ms`            | `null`    | CPU time one invocation may use, 10 – 150000 ms. `null` uses `FUNCTIONS_CPU_MS` (default 2000). See [CPU limits](#cpu-limits).                                                                                      |
| `cpu_ms_per_minute` | `null`    | CPU time all of the function's invocations may use per minute on one server, 0 – 3600000 ms. `null` uses `FUNCTIONS_CPU_MS_PER_MINUTE` (default 0, no budget); `0` turns the budget off for this function.          |
| `warm_instances`    | `0`       | 0 – 10 processes kept started and loaded while the function is in use. See [Warm instances](#warm-instances).                                                                                                       |
| `service_key`       | `false`   | Inject `BAUTA_SERVICE_ROLE_KEY`. It bypasses RLS, so enable it only for functions that need admin access. Deploying or changing such a function needs `functions:privileged` (owners and admins).                   |

Dependencies come from `npm:` and `jsr:` specifiers or the allowed registries (`FUNCTIONS_IMPORT_HOSTS`: jsr.io, deno.land, esm.sh and cdn.jsdelivr.net by default). They're **downloaded at deploy time**, and a deploy fails if the code doesn't parse or a dependency can't be fetched.

## Invoking

```ts
const { data, error } = await bauta.functions.invoke('hello', { body: { name: 'Ada' } });
```

or `POST /functions/v1/hello`, with any method, sub-paths (`/functions/v1/hello/items/42`) and query strings. The function receives the caller's `Authorization` header, so it can call the API as that user.

Inside a function:

| Variable                 |                                                                                                                                   |
| ------------------------ | --------------------------------------------------------------------------------------------------------------------------------- |
| `BAUTA_URL`              | This project's API URL                                                                                                            |
| `BAUTA_ANON_KEY`         | The anon key                                                                                                                      |
| `BAUTA_SERVICE_ROLE_KEY` | Only when `service_key` is enabled                                                                                                |
| Your secrets             | Set them in Studio or with `PUT /admin/v1/function-secrets/NAME {"value": "…"}`. They're encrypted at rest and never shown again. |
| Your variables           | Plain configuration: `PUT /admin/v1/function-variables/NAME {"value": "…"}`. Stored and shown in clear (see below).               |

## Warm instances

Starting a process takes a few tens of milliseconds. Set `warm_instances` to keep that many processes started, with your code already loaded, waiting for requests. In our benchmark a trivial function answered in about 9 ms warm against 34 ms cold.

Warm processes are still **single-use**: each one serves exactly one request and then exits, and a fresh one takes its place. Nothing (module variables, caches, memory) is shared between requests, so one user's request can never see another's data. The trade-off is that you can't cache things in module scope across requests. Use the database or Storage for that.

Processes are kept warm only while the function is being called. After `FUNCTIONS_WARM_IDLE_SECONDS` (default 10 minutes) without calls they're stopped. A redeploy or a secret change replaces them, and `FUNCTIONS_MAX_WARM` (default 16) caps the total per server.

## Streaming responses

Responses are streamed: each chunk reaches the caller as soon as the function produces it. That works for Server-Sent Events, progress updates and AI-style text output:

```ts
Deno.serve(() => {
  const enc = new TextEncoder();
  const body = new ReadableStream({
    async start(c) {
      for (const word of ['Hello', 'from', 'a', 'stream']) {
        c.enqueue(enc.encode(`data: ${word}\n\n`));
        await new Promise((r) => setTimeout(r, 200));
      }
      c.close();
    },
  });
  return new Response(body, { headers: { 'content-type': 'text/event-stream' } });
});
```

The function's `timeout_ms` covers the whole stream. If the time runs out mid-stream, the response is cut off and the log records why. If the caller disconnects, the function is stopped.

## WebSockets

A function can accept a WebSocket with `Deno.upgradeWebSocket`, as in Supabase. The function's process lives as long as the connection does, and only that connection uses it.

```ts
Deno.serve((req) => {
  if (req.headers.get('upgrade') !== 'websocket') return new Response('Expected a WebSocket', { status: 426 });
  const { socket, response } = Deno.upgradeWebSocket(req);
  socket.onmessage = (e) => socket.send(`echo: ${e.data}`);
  return response;
});
```

Connect to `wss://<your server>/functions/v1/<name>`. Browsers can't set headers on a WebSocket, so for a function that requires a key, pass it in the URL: `?apikey=<publishable key>` or `?access_token=<user token>`. The function runs before the connection is upgraded, so it can refuse one by returning an ordinary response (a 401 or 403, for example), which the client receives as the handshake's answer.

Text and binary messages work both ways (`binaryType` `blob` or `arraybuffer`), up to 1 MB each. A connection stays open for at most 15 minutes and counts as one running function towards the concurrency limit. The function's logs show one entry per connection, with status 101, its duration and its `console` output.

## Scheduled runs

Run a function on a timer from **Studio → Edge Functions → (function) → Schedules**, or with the API:

```bash
curl -X POST http://localhost:8000/admin/v1/functions/report/schedules \
  -H "apikey: $SERVICE_ROLE_KEY" -H 'content-type: application/json' \
  -d '{"name": "nightly", "cron": "0 2 * * *", "body": {"kind": "daily"}}'
```

- `cron` uses the standard 5 fields (minute, hour, day of month, month, day of week) in **UTC**: `*/15 * * * *` means every 15 minutes, `0 2 * * *` every night at 02:00, and `30 9 * * mon-fri` weekdays at 09:30. `@hourly`, `@daily`, `@weekly`, `@monthly` and `@yearly` also work.
- Each run is a `POST` (or the `method` you set) with `body` as JSON and an `x-bauta-schedule: <name>` header. The platform sets that header and strips it from outside requests, so a function can trust it. Scheduled runs don't need an API key, even when `verify_jwt` is on.
- **One server runs each job.** When you run several BautaBase servers, each due run is claimed in the database (`FOR UPDATE SKIP LOCKED`), so exactly one of them runs it. Runs missed while every server was down happen once at start-up, not once per missed slot.
- Each run appears in the function's logs, marked as scheduled. The schedule shows its last status and next run time. **Run now** triggers it immediately, and schedules can be paused.
- **Retries.** A run that fails (status 400 or above, or an error) is tried again when the schedule has `max_retries` (0–10, default 0): after `retry_backoff_sec` (default 30), then twice as long each time, up to a day. Every attempt of one occurrence gets the same `idempotency-key: <schedule id>:<scheduled time>` header, and `x-bauta-attempt: <n>`, so a function can skip work an earlier attempt finished. When the next occurrence comes due, it replaces a retry still waiting. Each run records its attempt and whether it was scheduled, a retry or run by hand.
- A run cut short by its server stopping is not run again; the next occurrence runs as usual. See [Delivery guarantees](#delivery-guarantees).
- Every schedule on the project (SQL cron, functions, workflows and BautaBase's own) is in one list: `GET /admin/v1/schedules`, and **Database → Cron → Every schedule** in Studio.
- Set `FUNCTIONS_SCHEDULER_ENABLED=false` on servers that shouldn't run schedules.

## Security model

Every invocation runs in **its own Deno process with no permissions**, which is never reused for another request:

| A function cannot                                                            | Because                                                                                                                                                                                                                                                                                                        |
| ---------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Read or write files (including other functions' code or the server's config) | No filesystem permission. It runs from an empty working directory, with read access to its own source file only.                                                                                                                                                                                               |
| Read environment variables                                                   | Only the variables listed above are visible; any other name reads as unset (SDKs that look for optional variables keep working)                                                                                                                                                                                |
| Run programs, load native code or open ports                                 | No subprocess, FFI or listen permission                                                                                                                                                                                                                                                                        |
| Reach the database, cloud metadata or anything on your internal network      | Direct network access is denied. `fetch` goes through BautaBase's egress gateway, which refuses private, loopback, link-local and metadata addresses in every notation, re-checks DNS at connection time (defeating DNS rebinding), and enforces `allowed_hosts`. Calls to this project's own API are allowed. |
| Load code at runtime                                                         | Runs `--cached-only`, so only dependencies resolved at deploy time load                                                                                                                                                                                                                                        |
| Leak credentials through redirects                                           | Redirects are followed one validated hop at a time, and `Authorization` and `Cookie` are dropped when the origin changes                                                                                                                                                                                       |
| Forge its result or crash the server                                         | Results are framed with a per-invocation secret. Crashes, `Deno.exit`, timeouts and out-of-memory errors are contained to the function's own process.                                                                                                                                                          |
| Hide what it contacted                                                       | The gateway, not the function, records every outbound request in the invocation log. Blocked attempts raise Sentinel security events.                                                                                                                                                                          |

The test suite deploys a function that tries 15 of these escapes and requires every one to fail (`test/integration/functions.test.ts`).

**Limits:** CPU time per invocation (see [CPU limits](#cpu-limits)), at most 50 outbound requests and 20 MB of outbound traffic (request and response bodies together) per invocation, request bodies up to 2 MB, response bodies up to 50 MB, and `FUNCTIONS_MAX_CONCURRENCY` (default 8) simultaneous invocations per server, with excess requests queued.

### OS sandbox

Deno's permissions are one wall. BautaBase puts a second one around each function process, so a flaw in Deno would not give a function the server:

- **bubblewrap.** Each process gets its own mount, PID, IPC, UTS, cgroup and user namespaces. Its file system holds `/usr`, the Deno binary, the module cache, the harness and its own source file, all read-only, and an empty `/tmp`. The server's files, other functions' code, `/etc` and the server's processes are not there, and there is no `/proc` at all. The network namespace is shared because the process reaches BautaBase's egress gateway on `127.0.0.1`; Deno's `--allow-net` limits it to that address.
- **Its own seccomp filter.** bubblewrap installs it just before Deno starts. The function cannot create namespaces, mount or unmount anything, or change its root: `unshare`, `setns`, `mount`, `umount2`, `pivot_root`, `chroot`, `open_tree`, `move_mount`, `fsopen`, `fsconfig`, `fsmount`, `fspick` and `mount_setattr` fail with "operation not permitted", as does `clone` with any namespace flag. `clone3` reports "not implemented", so the C library falls back to `clone`, whose flags the filter can check. Filters only add up, so this narrows whatever the host or container allows.
- **Another user.** When the server runs as root, functions run as `FUNCTIONS_SANDBOX_UID` (default `65534`, nobody) with no capabilities. Otherwise they keep the server's user outside their namespace (uid 65534 inside it): the server's files are still out of reach, because they are not in the sandbox.
- **Limits:** at most `FUNCTIONS_MAX_OPEN_FILES` open files (256), files up to `FUNCTIONS_MAX_FILE_SIZE_MB` (16), no core dumps. Memory is limited by the V8 heap (the function's `memory_mb`), CPU by [CPU limits](#cpu-limits). The number of processes and memory outside the V8 heap are not limited (that needs cgroups).

`FUNCTIONS_SANDBOX` chooses: `auto` (default) uses bubblewrap when it works here, `bubblewrap` requires it (functions are unavailable if it does not work), `off` uses Deno's permissions only. At start, BautaBase runs Deno in the sandbox once to check; the result is in `GET /admin/v1/functions` (`sandbox`) and in the log. When functions run without it, the posture audit says so (`functions-unsandboxed`, high in production).

`test/integration/function-sandbox.test.ts` runs a shell in exactly the sandbox a function gets, so it tests this wall by itself: it cannot read the repository, other functions' code or `/etc`, cannot see any process, cannot write outside `/tmp`, cannot create namespaces or mount, and has the limits above. It also checks that a real function's process runs as the sandbox user. `test/integration/function-sandbox-tenants.test.ts` runs two projects side by side and checks that a function of one cannot reach the other's code, files, secrets, database or API, through Deno or below it.

#### In Docker: the Bauta container profiles

The Docker image includes bubblewrap, but Docker's default profiles stop it: its seccomp profile allows namespaces and mounts only to containers with `CAP_SYS_ADMIN` (which the BautaBase container must never have), and on Ubuntu 24.04 hosts (`kernel.apparmor_restrict_unprivileged_userns=1`) its AppArmor profile does not allow user namespaces. Studio then shows "bwrap: No permissions to create a new namespace" and functions run with Deno's permissions only.

BautaBase has its own two profiles for its container. Each is Docker's default plus only what bubblewrap needs to build a function's sandbox. They apply to the BautaBase container alone: the database, Caddy and every other container on the server keep Docker's defaults, and the host's `kernel.apparmor_restrict_unprivileged_userns` setting stays on. The kernel still lets an unprivileged process mount only inside a user and mount namespace it has just created, so the container's own file systems and namespaces stay out of reach; and the function's own filter (above) takes these calls away again before any function code runs.

**seccomp: what is added to Docker's default profile.** Nothing is removed; Docker's profile is vendored unchanged in `runtime/sandbox/docker-default-seccomp.json` (moby/profiles v0.3.0, Apache-2.0, see `runtime/sandbox/NOTICE`), and a unit test checks that BautaBase's profile is that file plus exactly these rules:

| System call   | Allowed when                                                                                                                                                             | Why bubblewrap needs it                                                                                            |
| ------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------ |
| `clone`       | its flags include exactly new user, mount, PID, IPC and UTS namespaces (with or without a cgroup namespace), and never a network namespace (`CLONE_NEWNET`); not on s390 | Starts the function's process in its own namespaces. Without namespace flags `clone` is already allowed by Docker. |
| `unshare`     | its only flag is `CLONE_NEWUSER`                                                                                                                                         | A second user namespace for the function's user id, without capabilities.                                          |
| `mount`       | always (the kernel allows it only in a mount namespace owned by the caller's own user namespace)                                                                         | The function's file system: a tmpfs root, read-only binds of `/usr`, Deno and the function's file, `/dev`, `/tmp`. |
| `umount2`     | always (same kernel rule)                                                                                                                                                | Detaches the container's file system from the function's.                                                          |
| `pivot_root`  | always (same kernel rule)                                                                                                                                                | Switches to the function's root file system.                                                                       |
| `sethostname` | always (only its own UTS namespace)                                                                                                                                      | Sets the hostname `function`.                                                                                      |

`setns`, `clone3` with namespaces, `open_tree`, `move_mount`, `fsopen`, `fsconfig`, `fsmount`, `fspick`, `mount_setattr`, `keyctl`, `bpf`, `ptrace` beyond Docker's rule and every other call keep Docker's default.

**AppArmor: the complete `bauta-container` profile.** Docker's default profile (moby/profiles/apparmor v0.3.1), with the changes marked `Bauta:`: user namespaces (`userns`), and instead of Docker's `deny mount`, only the mounts and root changes bubblewrap makes, all inside its fresh `/tmp`, `/newroot` and `/oldroot`. It uses ABI 4.0, the first with the `userns` rule, so it needs AppArmor 4 (Ubuntu 24.04); `unix`, `io_uring` and `mqueue` are allowed explicitly because ABI 4.0 no longer includes them in `network`.

```
# Bauta container profile (docs/functions.md, "OS sandbox"): Docker's default AppArmor profile
# (github.com/moby/profiles/apparmor v0.3.1, Apache-2.0, Copyright The Moby Authors), with the
# changes marked "Bauta:" so bubblewrap can build each Edge Function's sandbox. Applied to the
# Bauta container only. Printed by `bauta sandbox profile apparmor`; do not edit.
abi <abi/4.0>,
#include <tunables/global>

profile bauta-container flags=(attach_disconnected,mediate_deleted) {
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
  signal (send,receive) peer=bauta-container,
  signal (send,receive) peer="bauta-container//&unconfined",
  # allow processes within the container to trace each other, provided all other LSM and yama settings allow it.
  ptrace (trace,tracedby,read,readby) peer=bauta-container,
  ptrace (trace,tracedby,read,readby) peer="bauta-container//&unconfined",
}
```

**Installing.** On the server, as root, with the BautaBase container running. Neither command changes the host's AppArmor setting, Docker's daemon or any other container.

1. Install the profiles on the host. The container only prints them; the host writes them, checks each against the hash below (published with the release, so a changed profile is never loaded unnoticed), and loads the AppArmor profile, which also loads at every boot from `/etc/apparmor.d`:

   ```bash
   C=$(docker ps -qf label=com.docker.compose.service=bauta | head -1) && install -d -m 755 /etc/bauta/sandbox && docker exec "$C" node dist/cli/bin.js sandbox profile seccomp > /etc/bauta/sandbox/bauta-seccomp.json && docker exec "$C" node dist/cli/bin.js sandbox profile apparmor > /etc/bauta/sandbox/bauta-container && printf '%s  %s\n' 87dd9bbe09ee8977051ba2932cbb8e4d803bddd33c440a926ca257d61be7d397 /etc/bauta/sandbox/bauta-seccomp.json a3f0f59617b5044ab139a54c38db8aa29f8b41668068e5ab11f9f4800347f19a /etc/bauta/sandbox/bauta-container | sha256sum -c && install -m 644 /etc/bauta/sandbox/bauta-container /etc/apparmor.d/bauta-container && apparmor_parser -r -W /etc/apparmor.d/bauta-container && aa-status | grep -w bauta-container
   ```

2. Turn them on for the BautaBase container only, then check. Add these three settings to the BautaBase deployment's `.env` (with DeployPro, its environment settings), and redeploy BautaBase (with DeployPro, **Deploy**; with Compose, `docker compose up -d bauta`):

   ```
   BAUTA_APPARMOR_PROFILE=bauta-container
   BAUTA_SECCOMP_PROFILE=/etc/bauta/sandbox/bauta-seccomp.json
   FUNCTIONS_SANDBOX=bubblewrap
   ```

   Then:

   ```bash
   C=$(docker ps -qf label=com.docker.compose.service=bauta | head -1) && docker exec "$C" node dist/cli/bin.js sandbox verify && docker inspect --format '{{.Name}}  apparmor={{.AppArmorProfile}}  {{.HostConfig.SecurityOpt}}' $(docker ps -q) && sysctl kernel.apparmor_restrict_unprivileged_userns
   ```

   `sandbox verify` exits 0 only when the container runs under `bauta-container (enforce)` with a seccomp filter, no new privileges, no capabilities, not as root and without a Docker socket, and the sandbox starts Deno and holds: user 65534, no `/proc`, none of the server's files, data, other functions' code or a Docker socket, read-only `/usr`, and no namespaces, mounts or `chroot`. The second part lists every container's profile: only BautaBase's says `bauta-container`. The last line must still say `= 1`. Studio's Edge Functions page then no longer shows the warning.

**Rolling back.** Remove the three settings and redeploy BautaBase first, which brings back Docker's own profiles (and `FUNCTIONS_SANDBOX=auto`, so functions run with Deno's permissions as before). Then, as root:

```bash
if docker inspect --format '{{.AppArmorProfile}}' $(docker ps -aq) | grep -qx bauta-container; then echo 'A container still uses bauta-container: remove the three settings and redeploy Bauta first.'; else apparmor_parser -R /etc/apparmor.d/bauta-container && rm -f /etc/apparmor.d/bauta-container && rm -rf /etc/bauta/sandbox && echo 'Rolled back: the host is as before.'; fi
```

It refuses while any container still uses the profile, because unloading a profile in use would leave that container unconfined.

**If a profile cannot be loaded.** Both fail closed, never open:

- _The AppArmor profile is not loaded_ (not installed, or removed): Docker refuses to start the BautaBase container ("AppArmor profile bauta-container not found" or similar). BautaBase is down, not unconfined; install it again (command 1) or roll back.
- _The seccomp file is missing or invalid_: Docker refuses to start the BautaBase container ("opening seccomp profile failed"). The same.
- _The profiles load but bubblewrap still cannot build the sandbox_ (for example a kernel that refuses it): with `FUNCTIONS_SANDBOX=bubblewrap`, functions are unavailable (`503`) and Studio shows why; they never run outside the sandbox. The rest of BautaBase (database, API, auth, storage, realtime) keeps working.
- _The host has no AppArmor_ (not Ubuntu or Debian): Docker ignores `apparmor=`; the seccomp profile and the function's own filter still apply.

`bauta sandbox profile apparmor` and `bauta sandbox profile seccomp` print the two files (`bauta deploy` deployments have the same three settings in `.env` and `bauta.env`).

## Outbound policy

Each function has an explicit outbound policy (`egress`), set on deploy, shown and edited in Studio under the function's **Settings**, shown in the functions list, and recorded with every version, so a rollback restores it:

| `egress`     | The function may call                                                                                      |
| ------------ | ---------------------------------------------------------------------------------------------------------- |
| `default`    | What `FUNCTIONS_DEFAULT_OUTBOUND` allows: any public host (`any`) or only this project's API (`none`)      |
| `none`       | Only this project's own API                                                                                |
| `allow_list` | Only the hosts in `allowed_hosts` (exact names, or `*.example.com` for subdomains), and this project's API |

```bash
curl -X PUT http://localhost:8000/admin/v1/functions/payments \
  -H "apikey: $SERVICE_ROLE_KEY" -H 'content-type: application/json' \
  -d '{"source": "…", "egress": "allow_list", "allowed_hosts": ["api.stripe.com"]}'
```

The policy is stored as `allowed_hosts`: `null` for `default`, `[]` for `none`, and the list for `allow_list`. Deploys that only send `allowed_hosts` keep working. Whatever the policy, private, loopback, link-local and metadata addresses stay blocked (unless `WEBHOOK_ALLOW_PRIVATE_NETWORKS` is on). A blocked call fails inside the function with the reason, and appears in the invocation log and as a Sentinel `function_egress_blocked` event. `test/integration/function-limits.test.ts` deploys functions under each policy and checks that they can't reach a host they aren't allowed.

`FUNCTIONS_DEFAULT_OUTBOUND` is `any` by default outside production. In production (and with any `SECURITY_PROFILE` other than `standard`) it is `none`, so a `default` function can reach only this project's own API until you give it an allow-list.

## CPU limits

`timeout_ms` limits how long a request may take. `cpu_ms` limits how much processor time it may use, so a function that spins in a loop is stopped long before its timeout, and can't hold a CPU core for the whole of it.

- **Per invocation.** The function's process is measured every 50 ms (user and system time of all its threads, from `/proc/<pid>/stat`). Counting starts when the request is handed to the function, so loading the code doesn't count (that is bounded by `timeout_ms`). A run that goes over `cpu_ms` (by default `FUNCTIONS_CPU_MS`, 2000 ms) is killed: the caller gets `546` with `{"code": "function_cpu_limit", "message": "CPU time limit exceeded: used 2010 ms of 2000 ms"}`, or the stream is cut off if the response had started. A WebSocket's process counts for the whole connection.
- **Per function per minute (optional).** With `cpu_ms_per_minute` (or `FUNCTIONS_CPU_MS_PER_MINUTE`) set, the CPU time of all the function's invocations is added up in one-minute windows. When it goes over, the runs in progress are stopped with `546` ("CPU budget exceeded"), and new calls get `429 function_cpu_quota_exceeded` with `Retry-After` until the minute is over. Each server counts its own usage, so with several servers the budget applies on each.
- **What you see.** Every invocation is logged with its `cpu_ms`. The function's page in Studio shows the CPU time of each invocation, total and 95th-percentile CPU time, a CPU chart, how many runs were stopped at the limit, and the CPU used in the current minute against the budget. `GET /admin/v1/functions/<name>/stats` returns the same totals (`cpu_ms`, `p95_cpu_ms`, `cpu_limited`), and `GET /admin/v1/functions/<name>` returns `effective_cpu_ms`, `effective_cpu_ms_per_minute` and `cpu_used_this_minute_ms`. Each stopped run raises a Sentinel `function_cpu_limit` event with the function, the limit and the CPU time used.

- **Memory.** Each invocation also records `memory_kb`, the peak resident memory of the function's processes, read with the CPU time (every 50 ms and at the end, so a shorter spike can be missed). Stats return `avg_memory_kb` and `max_memory_kb`, and the series a `max_memory_kb` per step; `memory_mb` remains the limit.
- **Cold and warm.** Stats split durations by whether the run started its process (`p95_cold_ms`, `avg_cold_ms`) or used a [warm instance](#warm-instances) (`p95_warm_ms`, `avg_warm_ms`); Studio shows both.

CPU time is read from `/proc`, so it is measured and enforced on Linux, which is what the Docker image and every supported deployment run. On other systems (such as a macOS development machine) `cpu_ms` is recorded as empty and only `timeout_ms` applies.

## Dependencies are locked

At deploy, dependencies (`npm:`, `jsr:`, URL imports) are resolved and recorded in a Deno lockfile with their integrity hashes. Every other server, and every rollback, installs exactly those versions, and a package whose content doesn't match fails the deploy (`422 function_integrity_mismatch`), so a compromised or republished package can't slip in. Send your own `deno.lock` with the deploy (`lockfile`) to pin what you tested locally. `GET /admin/v1/functions/<name>/dependencies` lists them; Studio shows them on the function's page.

## Previews and tests

- **Preview:** `POST /admin/v1/functions/<name>/previews {source, …settings}` builds new code beside production. It runs only for requests with the header `x-bauta-preview: <id>` (the function's key requirement still applies), for 24 hours by default (`expires_in_hours`, up to 168). Production is untouched.
- **Tests:** `PUT /admin/v1/functions/<name>/tests {cases}` saves request-level tests; `POST …/tests/run {preview?}` runs them in the real sandbox against production or a preview. A case is `{name, method?, path?, headers?, body?, expect: {status?, body_includes?, json?}}`, where `json` must be contained in the response.
- **Promote:** `POST …/previews/<id>/promote` runs the saved tests against the preview first and refuses (`409 tests_failed`, with the results) if any fail; `skip_tests: true` skips them. Promotion is a normal deploy, so it becomes a new version.

## Secrets

They are sealed with `FUNCTION_SECRETS_KEY` when it is set (`bauta deploy init` generates one), and otherwise with a key derived from `BAUTA_JWT_SECRET`. With a key of their own, the JWT secret (which the CLI and every token signer hold) can't open them, and a JWT secret rotation leaves them alone. To switch an existing server, set `FUNCTION_SECRETS_KEY` and restart: every value, earlier versions included, is re-sealed with it at start. To change the key, put the old one in `FUNCTION_SECRETS_KEY_PREVIOUS` and the new one in `FUNCTION_SECRETS_KEY`, restart, then remove the old one. A value that opens with no key is left as it is and logged; set it again. Keep the key with your backups' keys: a restored database's function secrets need it.

Secrets are encrypted at rest and never returned. Each has a description, a version (earlier values are kept, encrypted, so a rotation can be undone with `POST /admin/v1/function-secrets/<name>/rollback {version}`), an optional list of the functions that may see it (`functions: ["payments"]`; others read it as unset), and when it was last given to an invocation.

## Variables

For configuration that is not secret, such as a region, a feature flag or a public URL, use a plain variable: Functions → **Variables**, or `GET /admin/v1/function-variables`, `PUT /admin/v1/function-variables/<NAME> {"value", "description"?, "functions"?}` and `DELETE …/<NAME>` (service key). Unlike secrets, values are stored in clear and returned by the API, so anyone who can manage functions can read them; never put a key or a password in one. Names follow the same rules as secrets (`A-Z`, `0-9`, `_`; `BAUTA_` and `DENO_` are reserved), and a name is either a secret or a variable, never both (`409 name_taken`). `functions: ["checkout"]` limits a variable to those functions; the others read it as unset. A change reaches the next invocation; warm instances with the old value are replaced.

## Versions and rollback

Every deploy, from the API, the CLI or Studio, is kept with its source and settings (the newest 50 per function). The database records them itself, so no deploy path can skip it.

- `GET /admin/v1/functions/<name>/versions` lists them, newest first, marking the live one.
- `GET /admin/v1/functions/<name>/versions/<n>` returns one with its source.
- `POST /admin/v1/functions/<name>/versions/<n>/rollback` redeploys version `n`'s source, settings and locked dependencies through the normal deploy, as a new version. History is never rewritten.

Studio shows the versions on each function's page, with **View source** and **Roll back**.

## Observability

Each invocation is logged with its status, duration, `console.*` output and every outbound request. The logs are kept for 7 days. In Studio, each function's **Invocations** list filters by time range, status (2xx to 5xx, or errors), trigger (HTTP, scheduled or preview) and text in the path, error, request id or console output, and loads older entries on request. The same filters are query parameters of `GET /admin/v1/functions/<name>/logs`: `since`, `until`, `status` (`2xx`…`5xx`, `error`, or a code), `trigger`, `version`, `q` and `limit` (up to 500). When there are more, the `x-next-before-id` header gives the `before_id` for the next page.

Each function's page in Studio also charts its invocations, errors, 95th-percentile duration and cold starts over the last hour, day, week, 28 days or 30 days, with totals, the median duration, WebSocket sessions and a count by status code. The same numbers are at `GET /admin/v1/functions/<name>/stats?range=24h` (or `from` and `to`).

**Which server ran it.** Each invocation records the server (node id, as Observability → Servers lists it) that ran it: the self-hosted counterpart of the regions a hosted platform offers. When more than one server ran a function, its page offers a **server** filter for the metrics and the invocation list. `stats` returns `nodes` (each server with its invocations and errors) and takes `node=` to show one; `logs` takes `node=` too, and SQL over logs has a `node` column in `function_logs`. Invocations logged before this release have no server.

## Current limitations

- A WebSocket connection to a function lasts at most 15 minutes.
- One file per function. Use `npm:`/`jsr:` packages for shared code.
- Schedules use UTC and have one-minute resolution.
- Each function runs as its own operating-system process inside Deno's permission sandbox, on the server's kernel. There is no virtual machine per function, so the isolation is that of a process, not of a separate kernel.
- CPU limits are enforced on Linux only.

## Workflows

A workflow ties one trigger to ordered steps, with the history of every run (Studio → **Workflows**, `/admin/v1/workflows`).

| Trigger    | Runs when                                                                                                                           |
| ---------- | ----------------------------------------------------------------------------------------------------------------------------------- |
| `manual`   | Someone runs it in Studio or with `POST /admin/v1/workflows/<name>/run {"input": …}`                                                |
| `schedule` | Its cron expression comes due (`{"type": "schedule", "cron": "0 3 * * *"}`)                                                         |
| `database` | Rows are inserted, updated or deleted in a table; the run is queued in the same transaction, so a rolled-back change starts nothing |
| `queue`    | A message arrives in a queue; each message starts one run and is deleted when the run has finished                                  |

| Step       | Does                                                                                                               |
| ---------- | ------------------------------------------------------------------------------------------------------------------ |
| `function` | Calls an Edge Function with the service role and the context as its JSON body; its JSON reply is the step's output |
| `sql`      | Runs a statement as the database owner (30-second limit), with the context as `$1`; adding one needs `sql:owner`   |
| `http`     | POSTs the context to an address outside the server's own network (checked when it connects, too)                   |
| `queue`    | Sends the context as a message to a queue                                                                          |

Every step receives the same context: `{"trigger", "input", "previous", "steps": {"<name>": output}, "run": {"id", "attempt"}}`.

```json
{
  "name": "ship-order",
  "trigger": { "type": "database", "table": "orders", "events": ["INSERT"] },
  "steps": [
    {
      "name": "reserve",
      "type": "sql",
      "query": "UPDATE stock SET held = held + 1 WHERE sku = $1::jsonb #>> '{input,record,sku}' RETURNING held"
    },
    { "name": "email", "type": "function", "function": "send-confirmation" },
    { "name": "warehouse", "type": "http", "url": "https://wms.example.com/orders" }
  ],
  "max_attempts": 3
}
```

A step that fails ends the attempt; the run is tried again after 10, 20, 40… seconds, from the step that failed (steps that succeeded don't run twice), until `max_attempts`. A failed run can be tried again from Studio or `POST /admin/v1/workflows/runs/<id>/retry`. Any number of servers can run workflows: runs are claimed with a lease, and a run whose server stopped is picked up when the lease ends. Reading workflows needs `functions:read`, changing and running them `functions:write`. Finished runs are kept as long as logs (`LOG_RETENTION_DAYS`).

### Delivery guarantees

What each part of BautaBase promises when something fails or a server stops in the middle:

| What                                             | Guarantee                                                       | Repeats carry                                                                                                                    | Notes                                                                                                                                                                                    |
| ------------------------------------------------ | --------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Database webhooks                                | At least once                                                   | `x-bauta-idempotency-key: <webhook id>:<delivery id>`                                                                            | Retried with backoff up to `max_attempts`, then `dead`; can be replayed. See [api.md](api.md).                                                                                           |
| Warehouse replication                            | At least once                                                   | `x-bauta-idempotency-key` per batch                                                                                              | Batches in commit order; see [integrations.md](integrations.md).                                                                                                                         |
| Workflow steps                                   | At least once per step                                          | `x-bauta-idempotency-key` (HTTP steps), `idempotency-key` (function steps): `<run id>:<step name>`; `run.attempt` in the context | A run is tried again from the failed step; steps that succeeded are not run again. A run whose server stopped is taken over when its lease runs out. SQL steps are one transaction each. |
| Queue messages (pgmq)                            | At least once                                                   | `msg_id` and `read_ct`                                                                                                           | A message comes back when its visibility timeout runs out. With a dead-letter setting it moves aside after `max_reads`. See [database.md](database.md#dead-letter-queues).               |
| Scheduled functions                              | At most once per attempt; retried on failure with `max_retries` | `idempotency-key: <schedule id>:<scheduled time>`, `x-bauta-attempt`                                                             | One server claims each occurrence. A run cut short by its server stopping is not retried.                                                                                                |
| SQL cron                                         | At most once per attempt; retried on failure with `max_retries` | `bauta.cron_idempotency_key`, `bauta.cron_attempt` settings                                                                      | Each attempt is one transaction: it commits whole or not at all. A run cut short by its server stopping is rolled back and not retried.                                                  |
| Realtime (Broadcast, Presence, database changes) | At most once                                                    | —                                                                                                                                | A client that is disconnected misses messages sent meanwhile. Read the table again after reconnecting.                                                                                   |

"At least once" means a receiver can see the same thing twice. Use the key to recognise a repeat, for example a unique index on it in the table the receiver writes to.
