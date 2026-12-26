# Control plane C2: regional agent security design (for owner review)

Status: **design reviewed; decisions recorded in section 19; step C2-0 (superadmin two-factor)
built, see CONTROL-PLANE.md section 11; the agent itself is not built.** Decision 5 waits
for the storage provider's name. This answers the owner's C2 security review brief. No C2
code is written until the owner approves this design and the decisions in section 19.

The regional agent is the only part of Bautabase that changes infrastructure. It is treated as a
privileged operator: everything below starts from the assumption that any one part (an agent, a
superadmin session, the network, the control API, a host) can be compromised, and asks what the
attacker gets then.

Context: [CONTROL-PLANE.md](CONTROL-PLANE.md) (sections 3, 4 and 10 describe C1, which is built and
which C2 plugs into).

## 1. Principles

1. **mTLS proves identity, never permission.** A connected agent may only fetch jobs addressed to
   its own host, and runs a job only after checking its signature, scope, expiry and parameters
   (section 7).
2. **No remote shell.** The control plane sends structured operations from a closed catalogue
   (section 8). Adding an operation means shipping a new signed agent release.
3. **Each host has its own identity.** Keys are created on the host, never copied, short-lived,
   and revocable centrally (sections 4 and 6).
4. **Region-bound authority.** An agent's identity, its jobs and its credentials name one region
   and one host. Every check is made twice: by the control plane and by the agent.
5. **Customer secrets are born on the host.** The control plane never holds a project's database
   password, JWT secret or API keys (section 10).
6. **Fail closed for changes, fail open for serving.** If anything cannot be verified, nothing
   changes. Running projects keep serving even when the control plane or the agent is down.
7. **Monitoring without coupling.** OPALAVA watches agents through the event export it already
   uses. It cannot send jobs, and the agent does not depend on it (section 12).

## 2. Architecture and deployment

```
 CONTROL PLANE (one place)                                           REGION DE, host de-1
 ┌──────────────────────────────────────────────┐                   ┌───────────────────────────────────────┐
 │ Control API (C1)   customers, superadmins    │                   │ bauta-agent  (user: bauta-agent)      │
 │   └ writes operations (desired changes)      │                   │   network: outbound 443 to gateway    │
 │ Job signer         separate process, local   │                   │   no listener, no Docker access       │
 │   socket only, holds the job-signing key,    │                   │   verifies jobs, journals, reports    │
 │   applies its own policy and rate limits     │   outbound mTLS   │          │ Unix socket, 0600          │
 │ Agent gateway      separate address/port,    │ ◄──────────────── │          ▼                            │
 │   mTLS only, private CA, no customer routes  │   (agent dials)   │ bauta-executor (user: bauta-exec)     │
 │ Agent CA           issues 24 h certificates  │                   │   no network at all (IPAddressDeny)   │
 │ Control DB         metadata only (C1)        │                   │   re-verifies the job, then runs it   │
 └──────────────────────────────────────────────┘                   │   from built-in templates via Docker  │
                                                                    │          ▼                            │
 OFFLINE (owner)                                                    │ Project stacks: Postgres, BautaBase,      │
   Root trust key: signs the job-signing key set,                   │ backups; one network and volume each  │
   the agent CA and agent releases. Never online.                   └───────────────────────────────────────┘
```

- **Two processes per host.** The agent talks to the network but cannot touch Docker. The
  executor touches Docker but has no network. A bug in the agent's network code does not give
  Docker access; to reach the executor an attacker must also present a job signed by the job
  signer, which the executor checks again.
- **One agent per host**, installed by the owner with `bauta-agent enrol`. It ships in the same
  signed release as BautaBase (`node dist/agent/main.js`), no new image.
- **No listener anywhere on the host.** The agent dials out. Nothing administrative is exposed.
- **The gateway is not the control API.** It has its own address (proposed
  `agents.control.bautabase.no`), its own port, accepts only client certificates from the agent
  CA, and has no customer or superadmin routes.
- **systemd hardening** for both processes: `NoNewPrivileges`, `ProtectSystem=strict`,
  `ProtectHome`, `PrivateTmp`, `ReadWritePaths` limited to their own directories, an empty
  capability bounding set, `RestrictAddressFamilies` (executor: `AF_UNIX` only),
  `IPAddressDeny=any` for the executor, `MemoryMax`, and `SystemCallFilter=@system-service`.

## 3. Threat model

| #   | Threat                                                    | Attacker gets, with this design                                                                                                                                     | Main controls      |
| --- | --------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------ |
| T1  | Compromised agent process (bug in its network code)       | The agent user's files and its mTLS key. Not Docker, not other hosts, cannot sign jobs. Can report false capacity (bounded) or false results for its own jobs.      | A2, A3, B4, D1, F3 |
| T2  | Compromised host (root)                                   | The projects on that host. Not other hosts or regions, not the job-signing key, not other hosts' backups. Detected by OPALAVA; host revoked and rebuilt.            | A5, E2, E3, F1, G3 |
| T3  | Stolen agent key or certificate                           | Impersonating that one host for at most 24 h (cert lifetime), or until revoked. Can only fetch that host's jobs; cannot forge jobs.                                 | A1, A4, A5, B2     |
| T4  | Stolen superadmin session or password                     | Catalogue operations only, within signer limits. Deletion is delayed and reversible for 7 days; purge needs a second confirmation. No code execution, no data read. | J4, J5, D2, D3     |
| T5  | Compromised control API or control DB                     | Operations within the signer's own policy and rate limits. Cannot run code on hosts or read customer data (no catalogue operation returns customer data).           | J1, J4, J5, D1, D3 |
| T6  | Stolen job-signing key                                    | Signing catalogue operations. Cannot add operation kinds or change templates. Revoked by a root-signed key-set update; agents refuse the old key at once.           | J1, J3, G2         |
| T7  | Malicious or malformed job (crafted parameters)           | Rejected: strict schemas, no free text reaches a shell, ids and sizes from closed sets, images pinned by the agent's own release.                                   | D1, D2, D4         |
| T8  | Network interception or a TLS-terminating middlebox       | Nothing useful: TLS 1.3 to a pinned private CA, and jobs are signed end to end, so even a broken TLS layer cannot forge or alter a job.                             | B1, B2, J2         |
| T9  | Replay of an old signed job                               | Rejected: expiry, per-host sequence number and a job-id ledger kept by the executor.                                                                                | J2                 |
| T10 | Cross-region or cross-tenant action                       | Rejected twice: the gateway only serves a host its own jobs; the signed job names region and host; the agent compares both with its own certificate.                | B4, J2, E1         |
| T11 | Malicious agent update (tampered binary or downgrade)     | Rejected: updates come only from the signed release manifest, checked against pinned release keys, with a monotonic sequence.                                       | G1                 |
| T12 | Insider or attacker hiding their tracks                   | Audit is hash-chained and copied off the control plane and off the host; a gap or edit is detectable. True immutability needs write-once storage (decision 19.4).   | H1, H2             |
| T13 | Denial of service (job flood, report flood, gateway down) | Rate limits at gateway and signer; projects keep serving when the control plane is down; only changes wait.                                                         | B5, J5, F2         |

## 4. Agent identity: creation, registration, authentication, revocation

**Creation.** On enrolment the agent generates an Ed25519 key pair on the host. The private key
is written to `/var/lib/bauta-agent/identity.key` (0600, owned by `bauta-agent`) and never leaves
the host. There is no shared or default key. (Contabo VPSes have no TPM; a file protected by
ownership and systemd sandboxing is what is available. Decision 19.2 covers hosts with a TPM.)

**Registration (enrolment).**

1. A superadmin creates a host in the console: region `de`, name `de-1`. The control plane makes
   an **enrolment token**: random, 256 bits, valid 15 minutes, usable once, bound to that region
   and host id, stored only as a SHA-256 hash.
2. The owner runs `bauta-agent enrol --gateway https://agents.control.bautabase.no --token …` on
   the host. The agent pins the agent CA fingerprint shown in the console (typed or pasted by the
   owner, not fetched).
3. The agent sends its public key and a certificate request, over TLS to the pinned CA, with the
   token.
4. The gateway checks the token (hash, unused, not expired, region and host match), marks it
   used, and records the host's public key. The CA issues a certificate for that key with the
   identity `bauta-agent://de/de-1` and a 24 hour lifetime.
5. The host appears as `enrolled, not trusted`. A superadmin confirms the key fingerprint, shown
   on the host by `bauta-agent status`, before the host can receive jobs. This two-channel check
   stops a stolen token from enrolling an attacker's machine unnoticed.

**Authentication.** Every connection is mutual TLS 1.3. The agent trusts only the agent CA (not
public CAs). The gateway accepts only certificates from the agent CA, then looks the host up by
certificate identity **and** public-key fingerprint, and refuses a host that is revoked, draining
for removal, or not yet confirmed.

**Revocation.** A superadmin (or an automatic OPALAVA-raised freeze, section 12) marks the host
`revoked`. The gateway refuses it on the next request (checked on every request, not only at
connection). Certificates last 24 hours, so even a copy of a revoked certificate expires within a
day without relying on revocation lists. Re-enrolling a revoked host needs a new token and a new
key.

## 5. Communication protocol

Transport: HTTPS, TLS 1.3 only, mutual authentication, to the gateway's own address. The agent
opens the connection; the gateway never connects to hosts.

| Call (agent → gateway)                | Purpose                                                                                    |
| ------------------------------------- | ------------------------------------------------------------------------------------------ |
| `POST /agent/v1/renew`                | New 24 h certificate for the same key (or a new key, signed with the old one: rotation).   |
| `POST /agent/v1/poll` (long poll 30s) | Returns at most one signed job for **this** host, or nothing.                              |
| `POST /agent/v1/jobs/{id}/claim`      | Marks the job running. Refused if the job is not this host's, expired, or already claimed. |
| `POST /agent/v1/jobs/{id}/progress`   | Step reports (step name, status). Bounded size and rate.                                   |
| `POST /agent/v1/jobs/{id}/result`     | Final result, signed by the host's identity key, with the executor's journal hash.         |
| `POST /agent/v1/report`               | Every minute: health and free capacity (numbers in fixed ranges), agent version, last seq. |
| `GET /agent/v1/keys`                  | The job-signing key set, signed by the offline root key.                                   |

Every request body is schema-checked (no extra fields, fixed maximum sizes). Results and reports
are signed with the host key so they can be attributed later even if the gateway's logs are lost.
The gateway rate-limits each host. Nothing returned by the gateway is ever executed except a job
that passes section 7.

## 6. Certificate lifecycle and rotation

| Item                    | Lifetime and rotation                                                                                                                     |
| ----------------------- | ----------------------------------------------------------------------------------------------------------------------------------------- |
| Agent certificate       | 24 h. Renewed every 8 h over the existing connection. If renewal keeps failing, the agent stops taking jobs when the certificate expires. |
| Agent identity key      | Rotated every 30 days: the agent makes a new key and sends it signed by the old one; the gateway records it, then refuses the old one.    |
| Gateway server cert     | 30 days, from the same private CA; the agent pins the CA, not the leaf.                                                                   |
| Agent CA (intermediate) | 1 year, online in the CA process; its certificate is signed by the offline root. Rotation overlaps two intermediates for 7 days.          |
| Root trust key          | Offline, held by the owner; used only to sign the CA intermediate, the job-signing key set and releases. I never handle it.               |

How certificates are made: Node can read certificates but not issue them. Two options (decision
19.1): the `openssl` command already in the image (called with a fixed argument list, no shell),
or an approved npm package for X.509 issuance.

## 7. Jobs: signing, verification, expiry, replay protection

**Envelope** (canonical JSON, signed with Ed25519 over `bauta-job-v1\n` + the exact bytes):

```json
{
  "v": 1,
  "job_id": "op_…",
  "kind": "project.create",
  "region": "de",
  "host": "de-1",
  "project": "prj_…",
  "params": { "size": "small", "postgres": "17" },
  "seq": 1042,
  "not_before": "2027-01-04T10:00:00Z",
  "expires_at": "2027-01-04T10:10:00Z",
  "kid": "job-2027-01",
  "approvals": []
}
```

**Signing.** The control API never holds the job-signing key. It asks the **job signer**, a
separate local process reached only by a Unix socket. The signer applies its own policy before
signing: the kind is in the catalogue; parameters pass the schema; the target host belongs to the
region; per-region rate limits (for example, at most 5 deletions per hour per region; over that,
the region freezes and the owner is alerted); destructive kinds carry the required second
confirmation (section 8). Expiry is at most 10 minutes after signing. `seq` is a per-host counter
kept by the signer.

**Verification**, by the agent and then again by the executor, in this order, stopping at the
first failure:

1. `kid` is in the current key set, and that set's root signature verifies.
2. The signature verifies over the exact received bytes (no re-serialising before checking).
3. `region` and `host` equal the ones in this host's own certificate.
4. Now is between `not_before` and `expires_at` (clock skew allowance: 60 s; the agent refuses
   all jobs if its clock is more than 60 s off the gateway's).
5. `seq` is greater than the last executed sequence for this host, and `job_id` is not in the
   executor's ledger (kept on disk, append-only).
6. `kind` is in the executor's built-in catalogue, and `params` match its schema exactly.
7. For destructive kinds, `approvals` holds the required confirmations, each signed.

A refused job is reported with the reason, logged, and sent to OPALAVA. It is never retried by
the host; the control plane must sign a new job.

## 8. Authorization and the operation catalogue

The catalogue is code in the executor. The control plane cannot extend it.

| Kind              | Parameters (closed)                      | What it touches                                         | Destructive | Rollback / safety                                                   |
| ----------------- | ---------------------------------------- | ------------------------------------------------------- | ----------- | ------------------------------------------------------------------- |
| `project.create`  | size, Postgres major, browser public key | New network, volume, Postgres, BautaBase from templates | No          | Any failed step removes what was made                               |
| `project.resize`  | size                                     | Memory and CPU limits of that project's containers      | No          | Previous limits restored if health fails                            |
| `project.pause`   | none                                     | Stops that project's containers; data stays             | No          | `project.resume`                                                    |
| `project.resume`  | none                                     | Starts them                                             | No          | none needed                                                         |
| `project.backup`  | none                                     | Runs the project's own backup to its region bucket      | No          | none needed                                                         |
| `project.delete`  | none                                     | Stops containers; volume kept 7 days, marked for purge  | Soft        | `project.restore` within 7 days                                     |
| `project.restore` | none                                     | Undoes a soft delete                                    | No          | none needed                                                         |
| `project.purge`   | none                                     | Removes the volume after the 7 days                     | **Yes**     | Needs a second confirmation (below); backups follow their retention |
| `host.drain`      | none                                     | Stops accepting new projects                            | No          | `host.undrain`                                                      |
| `agent.update`    | release version and sequence             | Installs a newer signed release (section 11)            | No          | Automatic return to the previous release if health fails            |

Not in the catalogue, on purpose: running a command, reading or exporting customer data,
changing firewall rules, editing arbitrary files, pulling an image named by the job, anything
across projects.

**Second confirmation for `project.purge`.** Bautabase may have one operator at first, so a true
two-person rule is not always possible. The design: purge needs a fresh confirmation by a
superadmin with a hardware security key (WebAuthn) at least 24 hours after the delete, and a
second superadmin when there is one. The signer checks the confirmation's signature, not just a
flag in the database.

## 9. No arbitrary command execution

- No catalogue kind has a free-text field. Ids match fixed patterns (`^prj_[0-9a-f]{32}$`), sizes
  and Postgres versions come from closed lists, and the browser key is 32 bytes base64url.
- The executor calls Docker through its API on the Unix socket, or runs fixed programs with
  argument arrays (`execFile`), never a shell, and never with a string from the job.
- Stack files come from templates built into the release; the job only fills validated values.
- Images are referenced by digest from the agent's own signed release manifest. A job cannot name
  an image.
- Tests (section 17, D2) feed shell metacharacters, path traversal, oversized and unknown fields into
  every parameter and expect refusal before any side effect.

## 10. Secrets

| Secret                                    | Where it is born             | Who can read it             | How it is protected                                                                                                                                |
| ----------------------------------------- | ---------------------------- | --------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------- |
| Project DB password, JWT secret, API keys | On the host, by the executor | That project's containers   | Files 0600 in the project's own directory; never sent to the control plane (C1's schema test already forbids it).                                  |
| First credentials for the customer        | On the host                  | Only the customer's browser | Customer Studio makes a one-time X25519 key in the browser; the executor encrypts the setup token to it; the control plane only relays ciphertext. |
| Region backup bucket credentials          | Owner, at enrolment          | The executor on that host   | Scoped write-only to that host's prefix (needs the storage provider to support it, decision 19.5); 0600.                                           |
| Agent identity key                        | On the host                  | The agent                   | Section 4.                                                                                                                                         |
| Job-signing key                           | Signer, generated in place   | The signer process          | Never in the control API or DB; file or KMS/HSM (decision 19.3); rotated every 90 days via the root-signed set.                                    |

Just-in-time delivery: no job carries a secret. Everything a job needs is either already on the
host or born there for that operation.

## 11. Agent updates and binary integrity

- The agent is part of the BautaBase release, which is already signed (release manifest, pinned
  release keys, monotonic sequence; `src/ops/release.ts`).
- `agent.update` carries only a version and its sequence. The agent fetches the manifest itself,
  verifies it against the release keys built into the running version, refuses a lower sequence
  (no downgrade), and pulls the image by the manifest's digest.
- After switching, the agent and executor must pass a health check within 2 minutes, or the host
  returns to the previous version and reports the failure.
- Release keys are rotated only by a release signed with the old key that names the new one.

## 12. OPALAVA monitoring

OPALAVA and Bautabase stay separate systems. The agent, gateway and signer write security events
in the format OPALAVA already reads (the existing event export), and OPALAVA collects them. There
is no code shared between them, and OPALAVA has no route to send jobs.

Events: enrolment, certificate issued or renewed, key rotated, connection from an unexpected
address, any refused job (with the failed check), replay attempts, expired jobs, signer policy
refusals and rate-limit freezes, executor refusals, updates and update failures, revocations,
journal or audit-chain gaps.

OPALAVA may ask the control plane to **freeze** a host or region (stop signing jobs for it). A
freeze only stops changes; it cannot start any. Lifting it is a superadmin action. If OPALAVA is
unreachable, agents keep working and buffer events (fail open for monitoring, since blocking would
let an attacker turn off provisioning by attacking the monitor; changes still fail closed on
their own checks).

## 13. Isolation

- **Region.** Each host belongs to one region in the control DB (a constraint), in its certificate
  and in every job. The gateway serves only that host's jobs; the agent and executor compare
  again. Backups stay in the region's own bucket. Customer data never reaches the control plane.
- **Tenant.** Each project has its own Docker network, volume, Postgres, memory and CPU limits,
  and its own secrets. Projects on one host cannot reach each other's networks. The executor
  addresses resources only by the project id in the signed job.
- **Control plane.** Metadata only (C1). A compromise of it does not reveal customer data.

## 14. Failure handling, recovery and emergency revocation

| Situation                            | Behaviour                                                                                                                                               |
| ------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Any check in section 7 fails         | Job refused, nothing changes, reason reported and sent to OPALAVA.                                                                                      |
| Control plane or gateway unreachable | Projects keep serving. No new changes. Agent keeps reporting when it returns.                                                                           |
| Executor or host crashes mid-job     | Each step is journaled; on restart the executor rolls the job back or finishes it if it is past its last risky step. Jobs are written to be repeatable. |
| Certificate renewal fails            | At expiry the host stops taking jobs and shows as unreachable; serving is unaffected.                                                                   |
| Agent compromise suspected (T1, T3)  | Revoke the host; it is refused at once. Drain, move projects (restore from backups to another host), rebuild.                                           |
| Host root compromise (T2)            | As above, plus rotate that region's backup credentials and the affected projects' secrets.                                                              |
| Job-signing key compromise (T6)      | Root-signed key set without the old key; agents refuse it on their next key fetch (at most 5 minutes). Review the audit for jobs signed since.          |
| Superadmin compromise (T4)           | Freeze all regions, revoke sessions, review audit; soft deletes are restorable for 7 days.                                                              |
| Emergency stop                       | A region-wide or global freeze in the signer; and on each host `bauta-agent freeze` stops it taking jobs locally.                                       |

## 15. Audit and investigation

- **Control side.** Every operation, signing decision (signed or refused, and why), enrolment,
  confirmation and revocation goes to `control.audit`, extended with a hash chain (each row holds
  the hash of the previous row), so any deletion or edit is detectable.
- **Host side.** The executor's append-only journal: every job received, every check, every step,
  with its own hash chain; results sent to the gateway include the chain head.
- **Off-site copies.** Both chains are copied every minute to storage outside the control plane
  and the host. Write-once storage (object lock) makes them immutable; without it they are
  tamper-evident, not tamper-proof (decision 19.4).
- **Investigation.** For any project: who asked (account), what the signer decided, which key
  signed, which host ran it, each step and its outcome, and whether both chains agree.

## 16. Sequence: registration, connection, job, verification, execution, result

```mermaid
sequenceDiagram
  autonumber
  participant SA as Superadmin
  participant API as Control API
  participant SG as Job signer
  participant GW as Agent gateway + CA
  participant AG as Agent (host de-1)
  participant EX as Executor (host de-1)

  Note over SA,AG: Registration
  SA->>API: create host de-1 in region de
  API-->>SA: enrolment token (15 min, once) + CA fingerprint
  SA->>AG: bauta-agent enrol (token, pinned CA)
  AG->>AG: generate Ed25519 key on host
  AG->>GW: TLS to pinned CA: public key + CSR + token
  GW->>GW: check token hash, unused, region/host match
  GW-->>AG: 24 h certificate bauta-agent://de/de-1
  SA->>API: confirm key fingerprint seen on host
  API->>GW: host de-1 trusted

  Note over AG,GW: Authenticated connection
  AG->>GW: mTLS (client cert) POST /agent/v1/poll
  GW->>GW: cert chain, identity + key fingerprint, not revoked

  Note over SA,EX: Job delivery
  SA->>API: create project (customer or superadmin request)
  API->>API: authorise caller, record operation
  API->>SG: sign operation (Unix socket)
  SG->>SG: catalogue, schema, region/host, rate limits, approvals
  SG-->>API: signed job (seq, 10 min expiry)
  GW-->>AG: signed job for de-1 only

  Note over AG,EX: Verification and execution
  AG->>AG: verify key set, signature, region/host, time, seq, kind, params
  AG->>GW: claim job
  AG->>EX: job bytes (Unix socket)
  EX->>EX: verify again + ledger (replay)
  EX->>EX: run steps from built-in templates, journal each
  EX-->>AG: result + journal head

  Note over AG,SA: Result reporting
  AG->>GW: result signed with host key
  GW->>API: operation succeeded / failed (rolled back)
  API-->>SA: project status
  AG--)GW: security events (also collected by OPALAVA)
```

## 17. Controls: threat, implementation, test, failure behaviour

| Id  | Control                                  | Threat     | Implementation                                                    | Test                                                                                       | If the control fails                                                           |
| --- | ---------------------------------------- | ---------- | ----------------------------------------------------------------- | ------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------ |
| A1  | Per-host key born on host                | T3         | Ed25519 generated at enrolment; 0600 file                         | Enrol two hosts; keys differ; key never appears in any request body or log                 | A copied key impersonates one host until revoked or 24 h; cannot forge jobs    |
| A2  | Agent/executor split                     | T1         | Two users, two processes, executor without network                | systemd unit tests: executor cannot open a TCP socket; agent cannot open the Docker socket | A combined compromise still needs a signed job                                 |
| A3  | Enrolment token: once, 15 min, bound     | T3         | Hash stored, used flag set in the same transaction                | Reuse, expiry, wrong region, wrong host each refused                                       | A leaked live token enrols a machine that still needs fingerprint confirmation |
| A4  | 24 h certificates, 30-day key rotation   | T3         | CA issues short certs; rotation signed by old key                 | Expired cert refused; rotation without old-key signature refused                           | A stolen cert lasts at most 24 h                                               |
| A5  | Revocation checked on every request      | T2, T3     | Gateway reads host status per request                             | Revoke during a long poll; next request refused                                            | If the DB is down the gateway refuses everyone (fail closed)                   |
| B1  | TLS 1.3, private CA pinned               | T8         | Agent trusts only the agent CA                                    | Agent refuses a public-CA cert for the gateway name                                        | Jobs are still signed end to end (J1)                                          |
| B2  | Mutual TLS                               | T3, T8     | Gateway requires a client cert from the agent CA                  | No cert, other CA, revoked host: all refused                                               | Identity only; authorization still needs J1 to J3                              |
| B4  | Host-scoped job delivery                 | T1, T10    | Gateway selects jobs by the cert's host only                      | Host A cannot poll, claim or report host B's job                                           | The agent's own check (J2, step 3) still refuses                               |
| B5  | Gateway and report limits                | T13, T1    | Per-host rate limits; reports in fixed ranges                     | Flood and out-of-range values refused                                                      | Bounded effect on one host's placement only                                    |
| J1  | Signed jobs, key outside the control API | T5, T6, T8 | Separate signer process, Unix socket                              | Control API user cannot read the key file; forged signature refused                        | Key rotation via root-signed set (G2)                                          |
| J2  | Scope, expiry, replay checks             | T9, T10    | Section 7 steps 3-5, in agent and executor                        | Wrong region, wrong host, expired, early, replayed, lower seq: all refused                 | Executor repeats every check independently                                     |
| J3  | Root-signed key set                      | T6         | Offline root signs the job-key set                                | Set with bad root signature refused; removed kid refused                                   | Without the root key, signing keys cannot be added                             |
| J4  | Signer policy and rate limits            | T4, T5     | Catalogue, schema, region and destructive-op limits in the signer | Over-limit deletes freeze the region; purge without confirmation refused                   | Worst case: catalogue operations at the allowed rate, all audited              |
| J5  | Soft delete and purge confirmation       | T4, T5     | 7-day soft delete; WebAuthn confirmation for purge                | Purge before 24 h or without a valid confirmation refused                                  | Data recoverable for 7 days, plus backups                                      |
| D1  | Closed catalogue in the executor         | T5, T6, T7 | Kinds and schemas compiled into the release                       | Unknown kind refused; adding one needs a release                                           | A stolen signer still cannot invent operations                                 |
| D2  | No shell, fixed templates, pinned images | T7         | Docker API or `execFile` with arrays; images by digest            | Injection and traversal strings in every field refused; no job field reaches argv          | Refusal before any side effect                                                 |
| D3  | No data-returning operations             | T4, T5     | Catalogue has none                                                | Catalogue test asserts no kind returns more than status                                    | Control-plane compromise cannot read customer data via agents                  |
| D4  | Strict parameter schemas                 | T7         | No extra fields, closed enums, fixed patterns, size limits        | Property-based tests over every kind                                                       | Refused job, reported                                                          |
| E1  | Region binding everywhere                | T10        | DB constraint, certificate identity, job field                    | Cross-region job refused at signer, gateway, agent and executor                            | Four independent checks                                                        |
| E2  | Per-project network, volume, limits      | T2         | Templates create one of each per project                          | Container in project A cannot reach project B's database                                   | Host compromise is limited to that host                                        |
| E3  | Write-only, per-host backup credentials  | T2         | Bucket policy per host prefix                                     | Host credentials cannot read or delete other hosts' backups                                | Depends on provider support (decision 19.5)                                    |
| F1  | Fail closed on any failed check          | all        | Every check returns refuse, never skip                            | Each failure path has a test that asserts no side effect                                   | n/a (this is the failure behaviour)                                            |
| F2  | Serving independent of the control plane | T13        | Stacks need neither agent nor control plane to serve              | Stop gateway and agent; projects still answer                                              | Only changes wait                                                              |
| F3  | Step journal and rollback                | T1         | Each step journaled; failed create removes what it made           | Kill the executor at every step in tests; state ends clean or complete                     | Leftovers flagged for the owner, never silently kept                           |
| G1  | Signed updates, no downgrade             | T11        | Existing release verification and sequence                        | Tampered manifest, lower sequence, wrong digest refused; failed health returns             | Host stays on the version it had                                               |
| G2  | Key rotation without downtime            | T6         | Overlapping key sets                                              | Rotate during running jobs; old key refused after cutover                                  | Jobs re-signed with the new key                                                |
| G3  | OPALAVA freeze                           | T1, T2, T4 | Freeze flag in the signer; agent local freeze                     | Frozen host gets no new signed jobs                                                        | Freeze only stops changes                                                      |
| H1  | Hash-chained audit, both sides           | T12        | Previous-hash column; executor journal chain                      | Delete or edit a row: verifier reports the break                                           | Detects tampering; immutability needs H2 with object lock                      |
| H2  | Off-site copies                          | T12        | Minute-by-minute copy to separate storage                         | Restore chain from copy and compare                                                        | Without write-once storage, a full storage compromise could delete copies      |

## 18. Elevated privileges, and how they are limited

| Privilege                                | Who has it              | Limit                                                                                                                                                                               |
| ---------------------------------------- | ----------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Docker API (root-equivalent on the host) | Executor only           | No network, separate user, systemd sandbox, narrow interface (signed catalogue jobs only). Docker access is root-equivalent; decision 19.6 offers rootless Docker or an API filter. |
| Writing project directories              | Executor only           | `ReadWritePaths=/srv/bauta/projects`; paths built from validated ids.                                                                                                               |
| Reloading the reverse proxy (Caddy)      | Executor only           | Through Caddy's local admin socket, with config from a template; no other changes.                                                                                                  |
| Signing jobs                             | Signer only             | Local socket, own policy and rate limits, key rotated every 90 days.                                                                                                                |
| Issuing agent certificates               | CA in the gateway       | Only for confirmed hosts, 24 h, identity from the DB, not from the request.                                                                                                         |
| Root trust key                           | Owner, offline          | Used only for key sets, the CA intermediate and releases.                                                                                                                           |
| Superadmin                               | Owner (and later staff) | Two-factor required before C2 goes live (moved forward from C5); purge needs WebAuthn.                                                                                              |

## 19. Owner decisions (recorded)

The owner answered all eight decisions. Each answer, with the requirements the owner added and
how the design meets them:

1. **Certificates: `openssl` in the image. Approved.** No new npm dependency. Called with a
   fixed argument list, never through a shell. Required: rotation (section 6), revocation
   (section 4), expiry monitoring (the gateway reports every certificate within 6 hours of expiry
   to OPALAVA and the console; a host whose certificate expires stops taking jobs), and private
   keys that never leave the process that made them.
2. **Host identity key: protected file now, TPM later. Approved.** Owned by the agent's own
   service account, mode 0600, outside every container image and outside Git (enrolment refuses
   to write a key inside a Git checkout or an image layer path). Recovery: a lost or suspect key
   is never restored from a copy; the host is revoked and enrolled again with a new key and the
   two-channel fingerprint check (section 4). This is the recovery procedure the owner asked for,
   chosen over an encrypted backup because a backup is one more copy to steal. TPM support is an
   upgrade path for dedicated hardware.
3. **Job-signing key: protected file now, KMS/HSM for enterprise. Approved.** A separate Ed25519
   key pair with its own purpose and key id, never the host or CA key. Rotation overlaps key
   sets, so jobs already signed with the previous key finish within their 10-minute expiry
   while new jobs use the new key (control G2). Verification, replay protection and expiry are
   section 7.
4. **Write-once audit storage: approved, including its small monthly cost.** Object Lock (or
   equivalent) in compliance mode where the provider supports it; governance mode only with a
   documented privileged override that is itself audited. Separate write and read credentials;
   agents and the control plane can add copies but never delete them or change retention.
   Every copy carries its SHA-256; an export-and-restore test runs as part of C2d. **The
   provider must support this; to be checked with decision 5.**
5. **Per-host backup permissions: conditional approval.** Each host gets its own credentials
   that can only write under its own prefix, cannot list, read or delete other hosts' backups,
   cannot delete existing backups and cannot change retention or locks. This must be enforced by
   the storage provider's own permissions, not by BautaBase's path checks. Backups are verified
   independently of the host that wrote them. **Open: the owner needs the provider's name; I
   check its permission model against these points before C2c.** If it cannot enforce them, the
   fallback is one bucket per host (still with provider-enforced, write-only credentials).
6. **Docker: plain Docker with the executor sandbox first, then test rootless Docker. Approved.**
   The sandbox limits the executor; it does not remove the Docker daemon's root-equivalent power,
   and the design says so (section 18). Required for every customer container, enforced by the
   built-in templates and checked by tests: no Docker socket inside any customer container, no
   privileged containers, no host directory mounts (named volumes only), all capabilities
   dropped except a short listed set, Docker's default seccomp profile plus an AppArmor profile,
   one network per project, CPU, memory and disk limits, and restricted outbound traffic.
   Outbound note: projects need the public internet (webhooks, sign-in providers, email), so
   "restricted" means private and link-local ranges, the cloud metadata address, the host, the
   control plane and other projects are blocked, not the whole internet. Rootless Docker is
   compared on the first host (features, isolation, speed, reliability) before deciding the
   default. gVisor and Kata Containers are evaluated for running customers' own code (Edge
   Functions) as a separate item; both would be new third-party components needing approval.
7. **Superadmin two-factor before C2 goes live. Approved, release-blocking.** New step C2-0
   below: TOTP and passkeys for control-plane accounts, required for superadmins; recovery codes
   (one-use, hashed) and an owner-run recovery command on the server; revoking all sessions;
   fresh re-authentication for sensitive actions (enrolment tokens, host trust, revocation,
   freezes, purge confirmation); every step audited; and no API path that skips the second
   factor for a superadmin. A test asserts that every `/v1/admin` route refuses a session
   without it.
8. **Agent address: `agents.control.bautabase.no`. Approved.** DNS A/AAAA to the control-plane
   server; the gateway terminates TLS itself on its own port so client certificates reach it (a
   TLS-terminating proxy in front would break mutual TLS); certificate authentication, strict
   per-route authorization, rate limits, enrolment and revocation (sections 4 and 5), and a
   health check. Only the agent routes listed in section 5 are served there; the CA, the signer
   and the console are never reachable from it.

## 20. Build order once approved

| Step | Content                                                                                 | Proves                               |
| ---- | --------------------------------------------------------------------------------------- | ------------------------------------ |
| C2-0 | Superadmin two-factor (TOTP, passkeys), recovery, re-authentication, session revocation | Release-blocking (decision 7)        |
| C2a  | CA, enrolment, gateway with mTLS, revocation, reports, OPALAVA events                   | Identity and transport (A, B, G3)    |
| C2b  | Job signer, key set, envelope, verification in agent and executor, ledger               | Authorization and replay (J, D4)     |
| C2c  | Executor with `project.create` and `project.delete` / `restore`, journal, rollback      | Execution and isolation (D, E, F)    |
| C2d  | Remaining kinds, purge confirmation, hash-chained audit and copies                      | Destructive safety and audit (J5, H) |
| C2e  | `agent.update` through signed releases                                                  | Updates (G1)                         |

Each step is reported separately with its tests before the next starts. Nothing is deployed to a
real host without the owner's approval.
