import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { chmodSync, existsSync, readdirSync, readFileSync } from 'node:fs';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { Sandbox, type SandboxConfig } from './sandbox.js';
import http from 'node:http';
import https from 'node:https';
import { createRequire } from 'node:module';
import path from 'node:path';
import { PassThrough, type Readable } from 'node:stream';
import { StringDecoder } from 'node:string_decoder';
import { fileURLToPath, pathToFileURL } from 'node:url';
import type { Ctx } from '../context.js';
import { ApiError } from '../rest/query.js';
import { guardedLookup, validateWebhookUrl } from '../webhooks/index.js';

export interface FunctionRow {
  name: string;
  source: string;
  hash: string;
  version: number;
  verify_jwt: boolean;
  timeout_ms: number;
  memory_mb: number;
  allowed_hosts: string[] | null;
  service_key: boolean;
  /** Pre-started processes to keep ready (0 = start one per request). */
  warm_instances?: number;
  /** Deno lockfile recorded at deploy: dependencies with integrity hashes (design 12). */
  lockfile?: string | null;
  /** CPU time one invocation may use (null: FUNCTIONS_CPU_MS). */
  cpu_ms?: number | null;
  /** CPU time all invocations may use per minute on this server (null: FUNCTIONS_CPU_MS_PER_MINUTE; 0: no budget). */
  cpu_ms_per_minute?: number | null;
}

/** Outbound policy, from allowed_hosts: null is the project default, [] denies every outside host. */
export type EgressPolicy = 'default' | 'none' | 'allow_list';

export function egressPolicy(allowed: string[] | null | undefined): EgressPolicy {
  return !allowed ? 'default' : allowed.length ? 'allow_list' : 'none';
}

export interface InvokeRequest {
  method: string;
  url: string;
  headers: [string, string][];
  body?: Buffer;
  /** The client asked to upgrade to a WebSocket: the function may accept with Deno.upgradeWebSocket. */
  websocket?: boolean;
}

/** A function's side of an accepted WebSocket, as seen by the server. */
export interface FunctionSocket {
  /** A message from the function. */
  onMessage: (data: string | Buffer, binary: boolean) => void;
  /** The function closed the socket, or its process ended (code 1011, or 1001 at the time limit). */
  onClose: (code: number, reason: string) => void;
  /** Pass a client message to the function. */
  send(data: string | Buffer, binary: boolean): void;
  /** The client closed: tell the function, which then finishes. */
  close(code: number, reason: string): void;
}

export interface InvokeOutcome {
  logs: { level: string; msg: string; at: number }[];
  egress: { url: string; status?: number; error?: string }[];
  error?: string;
  /** The stack of the error the function threw, when it threw one (error tracking). */
  stack?: string;
  durationMs: number;
  /** Response body bytes streamed. */
  bytes: number;
  /** Served by a pre-started process. */
  warm: boolean;
  /** CPU time the process used serving the request (null where it can't be measured). */
  cpuMs: number | null;
  /** Peak resident memory of the function's processes while serving the request, in KB (M3.5). */
  memoryKb?: number | null;
}

export interface InvokeResponse {
  status: number;
  headers: [string, string][];
  /** The response body, streamed as the function produces it. */
  body: Readable;
  /** Set when the function failed before producing a response (the body is then empty). */
  error?: string;
  warm: boolean;
  /** Resolves when the process has exited, with its logs and outbound requests. */
  done: Promise<InvokeOutcome>;
  /** Set (with status 101) when the function accepted a WebSocket. */
  socket?: FunctionSocket;
}

const MAX_OUTPUT = 8 * 1024 * 1024; // deploy-time tool output
/** Largest response body a function may stream. */
const MAX_RESPONSE_BYTES = 50 * 1024 * 1024;
/** Raw stdout per process (frames are base64, so about 4/3 of the body, plus logs). */
const MAX_STDOUT_BYTES = 72 * 1024 * 1024;
const MAX_WARM_PER_FUNCTION = 10;
/** How long a function's WebSocket may stay open. */
export const WS_MAX_MS = 15 * 60_000;
/** Largest WebSocket message either way. */
export const WS_MAX_MESSAGE = 1024 * 1024;
const MAX_EGRESS_REQUESTS = 50;
const MAX_EGRESS_BYTES = 20 * 1024 * 1024;
const EGRESS_TIMEOUT_MS = 15_000;
/** How often running functions' CPU time is sampled. */
const CPU_SAMPLE_MS = 50;
/** HTTP status for a run stopped at its CPU limit (Supabase's WORKER_LIMIT). */
export const CPU_LIMIT_STATUS = 546;
const HOP_BY_HOP = new Set([
  'host',
  'connection',
  'keep-alive',
  'proxy-authorization',
  'proxy-authenticate',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
  'content-length',
]);
/** Environment passed to deploy-time dependency downloads (never to invocations). */
const DEPLOY_ENV_PASSTHROUGH = [
  'HTTPS_PROXY',
  'HTTP_PROXY',
  'NO_PROXY',
  'https_proxy',
  'http_proxy',
  'no_proxy',
  'DENO_CERT',
  'SSL_CERT_FILE',
];

/** Locate the Deno binary shipped with the `deno` npm package (or DENO_PATH). */
export function findDeno(): string | null {
  if (process.env.DENO_PATH) return process.env.DENO_PATH;
  try {
    const require = createRequire(import.meta.url);
    const exe = process.platform === 'win32' ? 'deno.exe' : 'deno';
    const bin = path.join(path.dirname(require.resolve('deno/package.json')), exe);
    if (existsSync(bin)) return bin;
    // Installs with lifecycle scripts disabled keep the binary in the platform package.
    const platform = `@deno/${process.platform === 'linux' ? `linux-${process.arch}-glibc` : `${process.platform}-${process.arch}`}`;
    const fallback = path.join(path.dirname(require.resolve(`${platform}/package.json`)), exe);
    return existsSync(fallback) ? fallback : null;
  } catch {
    return null;
  }
}

const harnessPath = () => {
  const here = path.dirname(fileURLToPath(import.meta.url));
  return path.resolve(here, '..', '..', 'runtime', 'harness.js');
};

interface Invocation {
  fn: FunctionRow;
  egress: { url: string; status?: number; error?: string }[];
  bytes: number;
}

/**
 * Runs Edge Functions. Each invocation gets its own Deno process with no
 * filesystem, environment, subprocess, FFI or network permissions; its only
 * capability is a connection to this runtime's egress gateway, which applies
 * the same SSRF protection as webhooks plus an optional per-function host
 * allow-list, and records every outbound request.
 */
export class FunctionRuntime {
  private gateway?: http.Server;
  private gatewayPort = 0;
  private active = new Map<string, Invocation>();
  private running = 0;
  private queue: (() => void)[] = [];
  private instances = new Set<Instance>();
  private standby = new Map<string, Instance[]>();
  private recent = new Map<string, { at: number; fn: FunctionRow; env: Record<string, string>; key: string }>();
  private reaper?: NodeJS.Timeout;
  private cpuMonitor?: NodeJS.Timeout;
  /** CPU used per function in the current one-minute window, on this server. */
  private cpuWindows = new Map<string, { start: number; used: number }>();
  private stopped = false;
  readonly deno: string | null;
  private codeDir: string;
  private denoDir: string;

  constructor(
    private ctx: Ctx,
    private opts: {
      dir: string;
      maxConcurrency: number;
      importHosts: string[];
      /** Pre-started processes across all functions. */
      maxWarm: number;
      /** Stop keeping a function warm after this long without calls. */
      warmIdleMs: number;
      apiBase: () => string;
      sandbox?: SandboxConfig;
    },
  ) {
    this.deno = findDeno();
    this.codeDir = path.resolve(opts.dir, 'code');
    this.denoDir = path.resolve(opts.dir, 'deno');
    this.sandbox = new Sandbox(
      opts.sandbox ?? { mode: 'off', uid: null, gid: null, maxOpenFiles: 256, maxFileSizeMb: 16 },
    );
  }

  /** What a sandboxed process may see, read-only, besides its own file. */
  private get sandboxBinds() {
    return [this.denoDir, path.dirname(harnessPath())];
  }

  /** Function processes running now (warm instances and requests in progress). */
  get instanceCount() {
    return this.instances.size;
  }

  get available() {
    return this.deno !== null && !this.sandboxRefused;
  }

  /** The OS sandbox (M2.8): whether function processes run in it, and why not. */
  readonly sandbox: Sandbox;
  private sandboxRefused = false;

  /** Empty working directory for invocations (defence in depth; reads are denied anyway). */
  private get sandboxCwd() {
    return path.resolve(this.opts.dir, 'sandbox');
  }

  async start() {
    await mkdir(this.sandboxCwd, { recursive: true });
    await mkdir(this.codeDir, { recursive: true });
    await mkdir(this.denoDir, { recursive: true });
    if (this.deno) {
      try {
        const st = await this.sandbox.probe(this.deno, [...this.sandboxBinds, this.codeDir]);
        if (st.active) this.ctx.log.info({ sandbox: st }, 'functions run in the bubblewrap sandbox');
        else if (st.mode !== 'off')
          this.ctx.log.warn({ reason: st.reason }, 'functions run without the OS sandbox (Deno permissions only)');
      } catch (e) {
        // FUNCTIONS_SANDBOX=bubblewrap and it doesn't work here: no function runs unsandboxed.
        this.sandboxRefused = true;
        this.ctx.log.error({ err: e }, 'functions are unavailable');
      }
    }
    this.gateway = http.createServer((req, res) => void this.handleEgress(req, res));
    await new Promise<void>((resolve) => this.gateway!.listen(0, '127.0.0.1', () => resolve()));
    this.gatewayPort = (this.gateway.address() as { port: number }).port;
    this.reaper = setInterval(() => this.reap(), Math.min(30_000, this.opts.warmIdleMs));
    this.reaper.unref();
    if (cpuMeasurable()) {
      this.cpuMonitor = setInterval(() => this.sampleCpu(), CPU_SAMPLE_MS);
      this.cpuMonitor.unref();
    }
  }

  async stop() {
    this.stopped = true;
    clearInterval(this.reaper);
    clearInterval(this.cpuMonitor);
    for (const i of this.instances) i.kill();
    this.standby.clear();
    await new Promise<void>((resolve) => (this.gateway ? this.gateway.close(() => resolve()) : resolve()));
  }

  private fileFor(fn: Pick<FunctionRow, 'name' | 'hash'>) {
    return path.join(this.codeDir, fn.name, `${fn.hash}.ts`);
  }

  private async verifyNpmIntegrity(lockfile: string) {
    let npm: Record<string, { integrity?: string }> = {};
    try {
      npm = (JSON.parse(lockfile) as { npm?: typeof npm }).npm ?? {};
    } catch {
      return;
    }
    for (const [key, entry] of Object.entries(npm)) {
      const at = key.indexOf('@', 1);
      const name = key.slice(0, at);
      const version = key.slice(at + 1).split('_')[0];
      const meta = path.join(this.denoDir, 'npm', 'registry.npmjs.org', name, 'registry.json');
      if (!existsSync(meta)) continue;
      let actual: string | undefined;
      try {
        actual = (
          JSON.parse(await readFile(meta, 'utf8')) as { versions?: Record<string, { dist?: { integrity?: string } }> }
        ).versions?.[version]?.dist?.integrity;
      } catch {
        continue;
      }
      if (actual && entry.integrity && actual !== entry.integrity)
        throw new ApiError(
          422,
          `Dependencies don't match the lockfile: npm:${name}@${version} has integrity ${actual}, the lockfile expects ${entry.integrity}`,
          'function_integrity_mismatch',
        );
    }
  }

  /** Dependencies listed in a lockfile: package, resolved version, integrity. */
  static dependencies(lockfile: string | null | undefined) {
    if (!lockfile) return [];
    try {
      const l = JSON.parse(lockfile) as {
        jsr?: Record<string, { integrity?: string }>;
        npm?: Record<string, { integrity?: string }>;
        remote?: Record<string, string>;
      };
      const split = (k: string) => {
        const at = k.lastIndexOf('@');
        return at > 0 ? { name: k.slice(0, at), version: k.slice(at + 1) } : { name: k, version: '' };
      };
      return [
        ...Object.entries(l.jsr ?? {}).map(([k, v]) => ({
          registry: 'jsr',
          ...split(k),
          integrity: v.integrity ?? null,
        })),
        ...Object.entries(l.npm ?? {}).map(([k, v]) => ({
          registry: 'npm',
          ...split(k),
          integrity: v.integrity ?? null,
        })),
        ...Object.entries(l.remote ?? {}).map(([k, v]) => ({ registry: 'url', name: k, version: '', integrity: v })),
      ];
    } catch {
      return [];
    }
  }

  static hash(source: string) {
    return createHash('sha256').update(source).digest('hex').slice(0, 32);
  }

  /**
   * Write the source and download its dependencies. Imports may only come
   * from npm and the configured registries (no internal URLs).
   *
   * Dependencies are pinned by a Deno lockfile with integrity hashes (design 12). Without one, it is
   * created and returned so the deploy can record it; with one (another server preparing the same
   * version, a rollback, or a lockfile sent with the deploy), resolution is frozen to it and any
   * package whose content differs fails the deploy.
   */
  async prepare(
    fn: Pick<FunctionRow, 'name' | 'hash' | 'source'> & { lockfile?: string | null },
  ): Promise<string | null> {
    if (!this.deno)
      throw new ApiError(503, 'Edge Functions need Deno (install the `deno` npm package)', 'functions_unavailable');
    const file = this.fileFor(fn);
    const lock = `${file}.lock`;
    // The ready marker records which lockfile the build was verified against: a different one is checked again.
    const lockId = fn.lockfile ? FunctionRuntime.hash(fn.lockfile) : '';
    if (existsSync(`${file}.ready`)) {
      const verified = await readFile(`${file}.ready`, 'utf8').catch(() => '');
      if (!fn.lockfile || verified === lockId)
        return existsSync(lock) ? lockContents(await readFile(lock, 'utf8')) : null;
      await rm(`${file}.ready`, { force: true });
    }
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, fn.source, { mode: 0o600 });
    if (fn.lockfile) await writeFile(lock, fn.lockfile, { mode: 0o600 });
    else await rm(lock, { force: true });
    const env: NodeJS.ProcessEnv = {
      PATH: process.env.PATH,
      DENO_DIR: this.denoDir,
      NO_COLOR: '1',
      DENO_NO_UPDATE_CHECK: '1',
    };
    for (const k of DEPLOY_ENV_PASSTHROUGH) if (process.env[k]) env[k] = process.env[k];
    const allowImport = this.opts.importHosts.map((h) => (h.includes(':') ? h : `${h}:443`)).join(',');
    const r = await run(
      this.deno,
      [
        'cache',
        '--no-config',
        `--lock=${lock}`,
        ...(fn.lockfile ? ['--frozen'] : []),
        `--allow-import=${allowImport}`,
        file,
      ],
      env,
      120_000,
    );
    if (r.code !== 0) {
      const msg = stripAnsi(r.stderr).trim();
      if (fn.lockfile && /integrity|lockfile|frozen/i.test(msg))
        throw new ApiError(
          422,
          `Dependencies don't match the lockfile: ${msg.slice(0, 1500)}`,
          'function_integrity_mismatch',
        );
      throw new ApiError(422, `Deploy failed: ${msg.slice(0, 2000)}`, 'function_build_failed');
    }
    // Deno re-checks jsr and URL imports against the lockfile even from its cache, but npm packages
    // only when they are downloaded. Packages already cached were verified against the registry's
    // integrity then, so compare the lockfile with that.
    if (fn.lockfile) await this.verifyNpmIntegrity(fn.lockfile);
    await writeFile(`${file}.ready`, lockId);
    return existsSync(lock) ? lockContents(await readFile(lock, 'utf8')) : null;
  }

  /**
   * Run one request. Returns as soon as the function has produced its response
   * head (or failed); the body streams through `body`, and `done` resolves with
   * logs and egress once the process has exited.
   *
   * Every request gets its own process, so nothing (module state, memory,
   * globals) carries over from one request to the next. A function with
   * `warm_instances` keeps that many processes pre-started with its code
   * already loaded, waiting for their one request; that is what removes the
   * start-up delay without sharing a process between requests.
   */
  async invoke(fn: FunctionRow, request: InvokeRequest, env: Record<string, string>): Promise<InvokeResponse> {
    if (!this.deno || this.stopped)
      throw new ApiError(503, 'Edge Functions are unavailable on this server', 'functions_unavailable');
    if (!existsSync(`${this.fileFor(fn)}.ready`)) await this.prepare(fn); // deployed by another instance, same lockfile
    const wait = this.cpuQuotaWait(fn);
    if (wait)
      throw new ApiError(
        429,
        `Function "${fn.name}" has used its CPU budget of ${this.perMinuteBudget(fn)} ms for this minute; retry in ${wait} s`,
        'function_cpu_quota_exceeded',
      );
    await this.acquire();
    const started = performance.now();
    const key = instanceKey(fn, env);
    this.recent.set(fn.name, { at: Date.now(), fn, env, key });
    const standby = this.takeStandby(fn.name, key);
    const warm = standby !== undefined;
    const inst = standby ?? this.spawn(fn, env, key);
    inst.taken = true;
    if ((fn.warm_instances ?? 0) > 0) setImmediate(() => this.replenish(fn.name));

    let timedOut = false;
    let limitMs = fn.timeout_ms;
    const onTimeout = () => {
      timedOut = true;
      inst.kill();
    };
    let timer = setTimeout(onTimeout, limitMs);
    let socket: FunctionSocket | undefined;
    let socketClosed = false;
    const closeSocket = (code: number, reason: string) => {
      if (socketClosed || !socket) return;
      socketClosed = true;
      socket.onClose(code, reason);
    };
    const body = new PassThrough();
    const outcome: InvokeOutcome = { logs: [], egress: inst.inv.egress, durationMs: 0, bytes: 0, warm, cpuMs: null };
    let headSettled = false;
    let ended = false;
    let resolveHead!: (h: { status: number; headers: [string, string][] } | null) => void;
    const head = new Promise<{ status: number; headers: [string, string][] } | null>((r) => (resolveHead = r));
    let failStatus = 500;

    const done = inst.exited.then(() => {
      clearTimeout(timer);
      this.release();
      outcome.durationMs = Math.round(performance.now() - started);
      outcome.cpuMs = inst.cpuMs;
      outcome.memoryKb = inst.memPeakKb || null;
      if (inst.cpuExceeded) outcome.error ??= this.cpuError(fn, inst);
      if (!headSettled) {
        failStatus = inst.cpuExceeded ? CPU_LIMIT_STATUS : timedOut ? 504 : 502;
        outcome.error ??= timedOut ? `Timed out after ${fn.timeout_ms} ms` : inst.exitReason();
        resolveHead(null);
      } else if (!ended) {
        outcome.error ??= timedOut
          ? socket
            ? `WebSocket closed at the ${WS_MAX_MS / 60_000}-minute limit`
            : `Timed out after ${limitMs} ms`
          : `${socket ? 'WebSocket' : 'Response'} ended unexpectedly: ${inst.exitReason()}`;
        body.end();
      }
      if (socket) closeSocket(timedOut ? 1001 : 1011, timedOut ? 'Time limit reached' : 'Function ended');
      return outcome;
    });

    const ready = await inst.ready;
    if (!ready.ok) {
      // The module failed to load (or the process died before it was ready).
      outcome.logs = ready.logs;
      if (ready.error) outcome.error = ready.error;
      if (ready.reported) {
        headSettled = true;
        failStatus = 500;
        inst.kill();
      }
    } else {
      inst.onFrame = (kind, payload) => {
        if (kind === 'W' && !headSettled && request.websocket) {
          headSettled = true;
          clearTimeout(timer);
          limitMs = WS_MAX_MS;
          timer = setTimeout(onTimeout, limitMs);
          // The function can send (or close) before the route has upgraded the connection and
          // attached its handlers: hold those until then, so a hello sent on open isn't lost.
          const early: (() => void)[] = [];
          let onMessage: FunctionSocket['onMessage'] | undefined;
          let onClose: FunctionSocket['onClose'] | undefined;
          const flush = () => {
            if (onMessage && onClose) for (const f of early.splice(0)) f();
          };
          socket = {
            get onMessage(): FunctionSocket['onMessage'] {
              return onMessage ?? ((data, binary) => early.push(() => onMessage!(data, binary)));
            },
            set onMessage(f) {
              onMessage = f;
              flush();
            },
            get onClose(): FunctionSocket['onClose'] {
              return onClose ?? ((code, reason) => early.push(() => onClose!(code, reason)));
            },
            set onClose(f) {
              onClose = f;
              flush();
            },
            send: (data, binary) => {
              const size = typeof data === 'string' ? Buffer.byteLength(data) : data.length;
              outcome.bytes += size;
              inst.write(binary ? { t: 'b', d: Buffer.from(data).toString('base64') } : { t: 'm', d: String(data) });
            },
            close: (code, reason) => {
              socketClosed = true;
              inst.write({ t: 'c', code, reason });
              inst.endInput();
            },
          };
          resolveHead({ status: 101, headers: [] });
        } else if (kind === 'M' && socket && !ended) {
          const m = safeJson(payload) as { t?: string; d?: string; code?: number; reason?: string } | undefined;
          if (m?.t === 'm' || m?.t === 'b') {
            const data = m.t === 'b' ? Buffer.from(String(m.d ?? ''), 'base64') : String(m.d ?? '');
            outcome.bytes += typeof data === 'string' ? Buffer.byteLength(data) : data.length;
            socket.onMessage(data, m.t === 'b');
          } else if (m?.t === 'c') closeSocket(Number(m.code) || 1000, String(m.reason ?? ''));
        } else if (kind === 'H' && !headSettled) {
          const h = safeJson(payload) as { status?: number; headers?: [string, string][] } | undefined;
          headSettled = true;
          resolveHead({ status: Number(h?.status) || 200, headers: Array.isArray(h?.headers) ? h.headers : [] });
        } else if (kind === 'C' && headSettled && !ended) {
          const chunk = Buffer.from(payload, 'base64');
          outcome.bytes += chunk.length;
          if (outcome.bytes > MAX_RESPONSE_BYTES) {
            outcome.error = `Response larger than ${MAX_RESPONSE_BYTES / 1048576} MB`;
            inst.kill();
            return;
          }
          if (!body.write(chunk)) {
            inst.pause();
            body.once('drain', () => inst.resume());
          }
        } else if (kind === 'E' && headSettled && !ended) {
          const e = safeJson(payload) as { logs?: InvokeOutcome['logs']; error?: string; stack?: string } | undefined;
          outcome.logs = Array.isArray(e?.logs) ? e.logs : [];
          if (e?.error) outcome.error = e.error;
          if (typeof e?.stack === 'string') outcome.stack = e.stack;
          ended = true;
          body.end();
          this.meterCpu(inst); // the last reading, before the process is gone
          inst.kill(); // it exits by itself; this just guarantees nothing lingers
        } else if (kind === 'X' && !headSettled) {
          const x = safeJson(payload) as { logs?: InvokeOutcome['logs']; error?: string; stack?: string } | undefined;
          outcome.logs = Array.isArray(x?.logs) ? x.logs : [];
          outcome.error = String(x?.error ?? 'Function failed');
          if (typeof x?.stack === 'string') outcome.stack = x.stack;
          headSettled = true;
          failStatus = 500;
          resolveHead(null);
          inst.kill();
        }
      };
      // If the caller stops reading (client went away), stop the function too.
      body.on('close', () => {
        if (!ended && !socket) inst.kill();
      });
      const line = { ...request, body: request.body?.length ? request.body.toString('base64') : undefined };
      // CPU is counted from here: loading the code is bounded by timeout_ms, serving the request by cpu_ms.
      inst.startMetering(fn.cpu_ms ?? this.ctx.cfg.functions.cpuMs);
      if (request.websocket) inst.write(line);
      else inst.send(line);
    }

    const h = ready.ok ? await head : null;
    if (!h) {
      if (!ready.ok && !ready.reported) await done; // fills in error / status from the exit
      body.end();
      return {
        status: failStatus,
        headers: [],
        body,
        error: outcome.error ?? 'Function failed',
        warm,
        done,
      };
    }
    if (socket) {
      // A request that wasn't upgraded closes stdin once it's answered; this one does when the socket ends.
      body.end();
      return { status: 101, headers: [], body, warm, done, socket };
    }
    if (request.websocket) inst.endInput();
    return { status: h.status, headers: h.headers, body, warm, done };
  }

  /** Invoke and collect the whole response (used by scheduled runs). */
  async invokeBuffered(fn: FunctionRow, request: InvokeRequest, env: Record<string, string>) {
    const r = await this.invoke(fn, request, env);
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const c of r.body) {
      if (size < 64 * 1024) chunks.push(c as Buffer);
      size += (c as Buffer).length;
    }
    const outcome = await r.done;
    return { status: r.status, body: Buffer.concat(chunks).subarray(0, 64 * 1024), outcome };
  }

  /** Drop pre-started processes of a function (after a redeploy, delete or secret change). */
  evict(name?: string) {
    for (const [n, list] of this.standby) {
      if (name !== undefined && n !== name) continue;
      for (const i of list) i.kill();
      this.standby.delete(n);
      this.recent.delete(n);
    }
    if (name !== undefined) this.recent.delete(name);
    else this.recent.clear();
  }

  /** Every secret name, so a function reading one it can't see gets "unset" rather than an error. */
  secretNames = new Set<string>();

  /** Pre-started processes per function (for the admin API and tests). */
  warmStats(): Record<string, number> {
    const out: Record<string, number> = {};
    for (const [n, list] of this.standby) {
      const live = list.filter((i) => !i.dead).length;
      if (live) out[n] = live;
    }
    return out;
  }

  private spawn(fn: FunctionRow, env: Record<string, string>, key: string): Instance {
    const file = this.fileFor(fn);
    // The lockfile recorded and verified at deploy, frozen: without it, Deno would resolve each
    // import against whatever versions the shared cache has, so another function's deploy could
    // change the version this one runs (or leave it unable to start).
    const lock = `${file}.lock`;
    const hasLock = existsSync(lock);
    const args = [
      'run',
      '--no-prompt',
      '--no-config',
      ...(hasLock ? [`--lock=${lock}`, '--frozen'] : ['--no-lock']),
      '--cached-only',
      `--allow-net=127.0.0.1:${this.gatewayPort}`,
      `--allow-read=${file}`,
      `--v8-flags=--max-old-space-size=${fn.memory_mb}`,
      // Declared names read as unset rather than throwing when absent (e.g. the opt-in service key).
      // So are secrets limited to other functions (design 12).
      `--allow-env=${[...new Set([...Object.keys(env), 'BAUTA_SERVICE_ROLE_KEY', ...this.secretNames])].join(',')}`,
      harnessPath(),
    ];
    const childEnv = { DENO_DIR: this.denoDir, NO_COLOR: '1', DENO_NO_UPDATE_CHECK: '1', ...env };
    let cmd = this.deno!;
    let argv = args;
    if (this.sandbox.state.active) {
      // The sandbox user reads the code file when the server runs as root and switches user.
      if (this.sandbox.switchesUser) {
        chmodSync(file, 0o644);
        if (hasLock) chmodSync(lock, 0o644);
      }
      ({ cmd, args: argv } = this.sandbox.wrap(this.deno!, args, [
        ...this.sandboxBinds,
        file,
        ...(hasLock ? [lock] : []),
      ]));
    }
    const inst = new Instance(
      cmd,
      argv,
      childEnv,
      this.sandboxCwd,
      fn,
      key,
      this.sandbox.state.active ? this.sandbox : undefined,
    );
    this.instances.add(inst);
    this.active.set(inst.token, inst.inv);
    void inst.exited.then(() => {
      this.instances.delete(inst);
      this.active.delete(inst.token);
      const list = this.standby.get(fn.name);
      if (list?.includes(inst))
        this.standby.set(
          fn.name,
          list.filter((i) => i !== inst),
        );
    });
    // A pre-started process that takes too long to load its code is not worth keeping.
    const loadGuard = setTimeout(() => {
      if (!inst.taken && !inst.isReady) inst.kill();
    }, fn.timeout_ms);
    void inst.ready.then(() => clearTimeout(loadGuard));
    inst.start(`http://127.0.0.1:${this.gatewayPort}/egress`, pathToFileURL(file).href);
    return inst;
  }

  private takeStandby(name: string, key: string): Instance | undefined {
    const list = this.standby.get(name);
    if (!list) return undefined;
    // Prefer processes that have finished loading.
    list.sort((a, b) => Number(b.isReady) - Number(a.isReady));
    while (list.length) {
      const inst = list.shift()!;
      if (!inst.dead && inst.key === key) return inst;
      inst.kill(); // stale (older deploy, changed secrets) or dead
    }
    return undefined;
  }

  private standbyTotal() {
    let n = 0;
    for (const list of this.standby.values()) n += list.filter((i) => !i.dead).length;
    return n;
  }

  private replenish(name: string) {
    const r = this.recent.get(name);
    if (!r || this.stopped) return;
    const list = (this.standby.get(name) ?? []).filter((i) => {
      if (!i.dead && i.key === r.key) return true;
      i.kill();
      return false;
    });
    const want = Math.min(r.fn.warm_instances ?? 0, MAX_WARM_PER_FUNCTION);
    while (list.length < want && this.standbyTotal() + 1 <= this.opts.maxWarm) {
      const inst = this.spawn(r.fn, r.env, r.key);
      list.push(inst);
      this.standby.set(name, list);
    }
    this.standby.set(name, list);
  }

  /** Stop keeping functions warm once nobody has called them for a while. */
  private reap() {
    const cutoff = Date.now() - this.opts.warmIdleMs;
    for (const [name, r] of this.recent) {
      if (r.at >= cutoff) continue;
      this.recent.delete(name);
      for (const i of this.standby.get(name) ?? []) i.kill();
      this.standby.delete(name);
    }
  }

  // ------------------------------------------------------------------ CPU limits

  private perMinuteBudget(fn: FunctionRow) {
    return fn.cpu_ms_per_minute ?? this.ctx.cfg.functions.cpuMsPerMinute;
  }

  /** Seconds until a function that has spent its per-minute CPU budget may run again (0: it may run now). */
  cpuQuotaWait(fn: FunctionRow): number {
    const budget = this.perMinuteBudget(fn);
    const w = this.cpuWindows.get(fn.name);
    if (!budget || !w || Date.now() - w.start >= 60_000 || w.used < budget) return 0;
    return Math.max(1, Math.ceil((w.start + 60_000 - Date.now()) / 1000));
  }

  /** CPU used by each function in the current minute (for the admin API). */
  cpuStats(): Record<string, { used_ms: number; window_started_at: string }> {
    const out: Record<string, { used_ms: number; window_started_at: string }> = {};
    for (const [n, w] of this.cpuWindows)
      if (Date.now() - w.start < 60_000)
        out[n] = { used_ms: w.used, window_started_at: new Date(w.start).toISOString() };
    return out;
  }

  private cpuError(fn: FunctionRow, inst: Instance) {
    return inst.cpuExceeded === 'minute'
      ? `CPU budget exceeded: this function used ${this.perMinuteBudget(fn)} ms of CPU time this minute`
      : `CPU time limit exceeded: used ${inst.cpuMs} ms of ${inst.cpuLimit} ms`;
  }

  private sampleCpu() {
    for (const inst of this.instances) this.meterCpu(inst);
  }

  /** Read one process's CPU time, charge it to its function's minute, and stop it if over a limit. */
  private meterCpu(inst: Instance) {
    const delta = inst.readCpu();
    if (delta === null) return;
    const fn = inst.inv.fn;
    const now = Date.now();
    let w = this.cpuWindows.get(fn.name);
    if (!w || now - w.start >= 60_000) this.cpuWindows.set(fn.name, (w = { start: now, used: 0 }));
    w.used += delta;
    if (inst.cpuExceeded) return;
    const budget = this.perMinuteBudget(fn);
    if (inst.cpuMs > inst.cpuLimit) inst.cpuExceeded = 'invocation';
    else if (budget && w.used > budget) inst.cpuExceeded = 'minute';
    else return;
    inst.kill();
    this.ctx.sentinel.record({
      ip: '-',
      kind: 'function_cpu_limit',
      category: 'resource_abuse',
      severity: 2,
      detail: {
        function: fn.name,
        version: fn.version,
        limit: inst.cpuExceeded,
        cpu_ms: inst.cpuMs,
        cpu_limit_ms: inst.cpuExceeded === 'minute' ? budget : inst.cpuLimit,
      },
    });
    this.ctx.log.warn(
      { function: fn.name, cpu_ms: inst.cpuMs, limit: inst.cpuExceeded },
      'function stopped at its CPU limit',
    );
  }

  private acquire(): Promise<void> {
    if (this.running < this.opts.maxConcurrency) {
      this.running++;
      return Promise.resolve();
    }
    if (this.queue.length >= this.opts.maxConcurrency * 4) {
      throw new ApiError(503, 'Too many concurrent function invocations', 'functions_saturated');
    }
    return new Promise((resolve) => this.queue.push(() => resolve()));
  }

  private release() {
    const next = this.queue.shift();
    if (next) next();
    else this.running--;
  }

  // ------------------------------------------------------------------ egress gateway

  private async handleEgress(req: http.IncomingMessage, res: http.ServerResponse) {
    const deny = (reason: string) => {
      res.writeHead(599, { 'content-type': 'text/plain' });
      res.end(reason);
    };
    const inv = this.active.get(String(req.headers['x-egress-token'] ?? ''));
    if (!inv || req.url !== '/egress' || req.method !== 'POST') return deny('unauthorized');
    const target = String(req.headers['x-egress-url'] ?? '');
    const method = String(req.headers['x-egress-method'] ?? 'GET').toUpperCase();
    const record = { url: target.slice(0, 500) } as Invocation['egress'][number];
    inv.egress.push(record);
    if (inv.egress.length > MAX_EGRESS_REQUESTS)
      return deny((record.error = `more than ${MAX_EGRESS_REQUESTS} outbound requests`));

    let url: URL;
    try {
      url = new URL(target);
    } catch {
      return deny((record.error = 'invalid URL'));
    }
    // Calls to this BautaBase API are routed locally; everything else must be a public host.
    const apiBase = new URL(this.opts.apiBase());
    const toSelf = url.origin === new URL(this.ctx.cfg.auth.externalUrl).origin;
    // The management API and MCP are never reachable from a function: with the service key a
    // function could otherwise act as the project's owner (members, keys, settings, SQL).
    if (toSelf && managementPath(url.pathname))
      return this.blocked(
        inv,
        record,
        `functions can't call this project's management API (${url.pathname.slice(0, 80)}); use the data APIs`,
        deny,
      );
    if (!toSelf) {
      const allow = inv.fn.allowed_hosts;
      // Without allowed_hosts, FUNCTIONS_DEFAULT_OUTBOUND decides: none (the production default) or any public host.
      if (!allow && this.ctx.cfg.functions.defaultOutbound === 'none') {
        return this.blocked(
          inv,
          record,
          `outbound calls need allowed_hosts on this function (FUNCTIONS_DEFAULT_OUTBOUND=none); ${url.hostname} is not allowed`,
          deny,
        );
      }
      if (allow && !allow.length) {
        return this.blocked(
          inv,
          record,
          `this function's outbound policy is none (only this project's API); ${url.hostname} is not allowed`,
          deny,
        );
      }
      if (allow && !allow.some((h) => (h.startsWith('*.') ? url.hostname.endsWith(h.slice(1)) : url.hostname === h))) {
        return this.blocked(inv, record, `host ${url.hostname} is not in this function's allowed_hosts`, deny);
      }
      try {
        validateWebhookUrl(target, this.ctx.cfg.webhooks.allowPrivateNetworks, false);
      } catch (e) {
        return this.blocked(inv, record, (e as Error).message, deny);
      }
    }

    const headers: Record<string, string> = Object.create(null);
    try {
      for (const [k, v] of JSON.parse(String(req.headers['x-egress-headers'] ?? '[]')) as [string, string][]) {
        if (!HOP_BY_HOP.has(k.toLowerCase())) headers[k] = v;
      }
    } catch {
      return deny((record.error = 'bad headers'));
    }
    // Request bodies count against the same per-invocation budget as responses, and reading stops
    // as soon as it is spent: a function could otherwise make this process buffer any amount
    // (memory_mb limits the function's heap, not the ArrayBuffers it sends).
    const chunks: Buffer[] = [];
    for await (const c of req) {
      inv.bytes += (c as Buffer).length;
      if (inv.bytes > MAX_EGRESS_BYTES) {
        // Answer first, then drop the connection (and the rest of the body) once the answer is out.
        res.once('finish', () => req.destroy());
        return deny((record.error = 'request size limit exceeded'));
      }
      chunks.push(c as Buffer);
    }
    const body = Buffer.concat(chunks);

    const dest = toSelf ? new URL(url.pathname + url.search, apiBase) : url;
    const mod = dest.protocol === 'https:' ? https : http;
    const upstream = mod.request(dest, {
      method,
      headers: { ...headers, ...(body.length && { 'content-length': String(body.length) }) },
      timeout: EGRESS_TIMEOUT_MS,
      // Connection-time DNS check (defeats DNS rebinding); our own API is loopback by design.
      ...(!toSelf && { lookup: guardedLookup(this.ctx.cfg.webhooks.allowPrivateNetworks) }),
    });
    upstream.on('timeout', () => upstream.destroy(new Error('timeout')));
    upstream.on('error', (e) => {
      if (!res.headersSent)
        this.blocked(
          inv,
          record,
          e.message.startsWith('blocked:') ? e.message : `request failed: ${e.message}`,
          deny,
          !e.message.startsWith('blocked:'),
        );
      else res.destroy();
    });
    upstream.on('response', (up) => {
      record.status = up.statusCode;
      const respHeaders = Object.entries(up.headers).flatMap(([k, v]) =>
        HOP_BY_HOP.has(k) ? [] : (Array.isArray(v) ? v : [v ?? '']).map((x) => [k, x]),
      );
      res.writeHead(200, {
        'x-egress-status': String(up.statusCode ?? 502),
        'x-egress-headers': JSON.stringify(respHeaders),
      });
      up.on('data', (d: Buffer) => {
        inv.bytes += d.length;
        if (inv.bytes > MAX_EGRESS_BYTES) {
          record.error = 'response size limit exceeded';
          up.destroy();
          res.destroy();
        }
      });
      up.pipe(res);
    });
    upstream.end(body);
  }

  private blocked(
    inv: Invocation,
    record: Invocation['egress'][number],
    reason: string,
    deny: (r: string) => void,
    benign = false,
  ) {
    record.error = reason;
    if (!benign) {
      this.ctx.sentinel.record({
        ip: '-',
        kind: 'function_egress_blocked',
        category: 'ssrf',
        severity: 3,
        detail: { function: inv.fn.name, url: record.url, reason },
      });
    }
    deny(reason);
  }
}

type Log = { level: string; msg: string; at: number };

function safeJson(s: string): unknown {
  try {
    return JSON.parse(s);
  } catch {
    return undefined;
  }
}

function instanceKey(fn: FunctionRow, env: Record<string, string>) {
  return createHash('sha256')
    .update(
      JSON.stringify([
        fn.hash,
        fn.version,
        fn.timeout_ms,
        fn.memory_mb,
        fn.cpu_ms,
        fn.cpu_ms_per_minute,
        fn.allowed_hosts,
        fn.service_key,
        Object.entries(env).sort(([a], [b]) => (a < b ? -1 : 1)),
      ]),
    )
    .digest('hex');
}

type Ready = { ok: true } | { ok: false; error?: string; logs: Log[]; reported: boolean };

/**
 * One sandboxed Deno process. It loads one function, then serves exactly one
 * request and exits. Protocol frames on stdout carry a per-process nonce that
 * the function never sees, so output it prints itself cannot forge them.
 */
class Instance {
  readonly token = randomBytes(24).toString('base64url');
  readonly nonce = `@@bauta-${randomBytes(12).toString('hex')}@@`;
  readonly inv: Invocation;
  readonly child: ChildProcess;
  readonly exited: Promise<void>;
  readonly ready: Promise<Ready>;
  onFrame: (kind: string, payload: string) => void = () => {};
  taken = false;
  isReady = false;
  dead = false;
  /** CPU time used since the request was sent, and the most it may use. */
  cpuMs = 0;
  /** The most resident memory seen at a reading during this request, in KB (0 when not measured). */
  memPeakKb = 0;
  cpuLimit = Infinity;
  cpuExceeded?: 'invocation' | 'minute';
  /** Process CPU time (ms) at the last reading; undefined until metering starts. */
  private cpuSeen?: number;
  private cpuBase = 0;
  private stderr = '';
  private pending = '';
  private stdoutBytes = 0;
  private decoder = new StringDecoder('utf8');

  constructor(
    deno: string,
    args: string[],
    env: NodeJS.ProcessEnv,
    cwd: string,
    fn: FunctionRow,
    readonly key: string,
    sandbox?: Sandbox,
  ) {
    this.inv = { fn, egress: [], bytes: 0 };
    // In the sandbox, file descriptor 3 carries the function's seccomp filter to bubblewrap.
    this.child = spawn(deno, args, {
      env,
      cwd,
      stdio: sandbox ? ['pipe', 'pipe', 'pipe', 'pipe'] : ['pipe', 'pipe', 'pipe'],
      detached: true,
    });
    sandbox?.sendFilter(this.child);
    this.exited = new Promise((resolve) =>
      this.child.on('close', () => {
        this.dead = true;
        resolve();
      }),
    );
    this.child.on('error', (e) => {
      this.stderr += e.message;
    });
    this.child.stdin!.on('error', () => {});
    this.child.stderr!.on('data', (d: Buffer) => {
      if (this.stderr.length < 64 * 1024) this.stderr += d.toString();
    });
    this.child.stdout!.on('data', (d: Buffer) => this.feed(d));
    this.ready = new Promise<Ready>((resolve) => {
      this.onFrame = (kind, payload) => {
        if (kind === 'R') {
          this.isReady = true;
          resolve({ ok: true });
        } else if (kind === 'X') {
          const x = safeJson(payload) as { error?: string; logs?: Log[] } | undefined;
          resolve({
            ok: false,
            error: String(x?.error ?? 'Function failed to load'),
            logs: Array.isArray(x?.logs) ? x.logs : [],
            reported: true,
          });
        }
      };
      void this.exited.then(() => resolve({ ok: false, logs: [], reported: false }));
    });
  }

  start(gateway: string, entry: string) {
    this.child.stdin!.write(`${JSON.stringify({ nonce: this.nonce, token: this.token, gateway, entry })}\n`);
  }

  send(request: unknown) {
    this.child.stdin!.end(`${JSON.stringify(request)}\n`);
  }

  /** One JSON line on stdin, keeping it open (WebSocket requests). */
  write(line: unknown) {
    if (!this.dead && this.child.stdin!.writable) this.child.stdin!.write(`${JSON.stringify(line)}\n`);
  }

  endInput() {
    if (this.child.stdin!.writable) this.child.stdin!.end();
  }

  pause() {
    this.child.stdout!.pause();
  }

  resume() {
    this.child.stdout!.resume();
  }

  /** Start counting CPU time against `limitMs` (when the request is handed to the function). */
  startMetering(limitMs: number) {
    this.cpuLimit = limitMs;
    this.memPeakKb = treeRssKb(this.child.pid);
    const now = treeCpuMs(this.child.pid);
    if (now === null) return;
    this.cpuBase = this.cpuSeen = now;
  }

  /** Take a reading: the CPU time used since the last one, or null when not metered (or gone). */
  readCpu(): number | null {
    if (this.cpuSeen === undefined || this.dead) return null;
    const now = treeCpuMs(this.child.pid);
    if (now === null || now < this.cpuSeen) return null;
    const delta = now - this.cpuSeen;
    this.cpuSeen = now;
    this.cpuMs = now - this.cpuBase;
    // Memory is read with CPU (every CPU_SAMPLE_MS, and once more as the request ends), so a spike
    // shorter than that can be missed; the figure is the peak of those readings.
    this.memPeakKb = Math.max(this.memPeakKb, treeRssKb(this.child.pid));
    return delta;
  }

  kill() {
    if (this.dead) return;
    try {
      process.kill(-this.child.pid!, 'SIGKILL'); // the whole process group
    } catch {
      this.child.kill('SIGKILL');
    }
  }

  exitReason() {
    const tail = stripAnsi(this.stderr).trim().split('\n').slice(-3).join(' ');
    if (this.stdoutBytes > MAX_STDOUT_BYTES) return 'Output too large';
    return (tail || `Exited with code ${this.child.exitCode}`).slice(0, 2000);
  }

  private feed(d: Buffer) {
    this.stdoutBytes += d.length;
    if (this.stdoutBytes > MAX_STDOUT_BYTES) return this.kill();
    this.pending += this.decoder.write(d);
    let i: number;
    while ((i = this.pending.indexOf('\n')) >= 0) {
      const line = this.pending.slice(0, i);
      this.pending = this.pending.slice(i + 1);
      if (line.startsWith(this.nonce)) this.onFrame(line[this.nonce.length], line.slice(this.nonce.length + 1));
    }
    // Stray output the function printed without a newline: frames are never this long.
    if (this.pending.length > 2 * 1024 * 1024) this.pending = '';
  }
}

let clockTicks: number | undefined;

/** CPU time is read from /proc, so it is measured (and limited) on Linux only. */
function cpuMeasurable() {
  return process.platform === 'linux' && existsSync('/proc/self/stat');
}

/** User plus system CPU time of a process, in ms, from /proc/<pid>/stat (all of its threads). */
function processCpuMs(pid: number | undefined): number | null {
  if (!pid || !cpuMeasurable()) return null;
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
    // Fields after the command name (which may contain spaces) start at field 3; utime is 14, stime 15.
    const f = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
    if (clockTicks === undefined) {
      try {
        clockTicks = Number(execFileSync('getconf', ['CLK_TCK'], { encoding: 'utf8' }).trim()) || 100;
      } catch {
        clockTicks = 100;
      }
    }
    return Math.round(((Number(f[11]) + Number(f[12])) * 1000) / clockTicks);
  } catch {
    return null;
  }
}

/**
 * CPU time of a process and everything it started, in ms. In the sandbox, Deno runs under
 * bubblewrap (two levels down), so the process the runtime started isn't the one using the CPU.
 */
function treeCpuMs(pid: number | undefined): number | null {
  const own = processCpuMs(pid);
  if (own === null || !pid) return own;
  let total = own;
  for (const k of treePids(pid).slice(1)) total += processCpuMs(k) ?? 0;
  return total;
}

/** Resident memory of a process and everything it started, in KB (0 where it can't be read). */
function treeRssKb(pid: number | undefined): number {
  if (!pid) return 0;
  let kb = 0;
  for (const p of treePids(pid)) {
    try {
      kb += Number(/^VmRSS:\s+(\d+)\s+kB/m.exec(readFileSync(`/proc/${p}/status`, 'utf8'))?.[1] ?? 0);
    } catch {
      /* gone */
    }
  }
  return kb;
}

/** A process and its descendants (the process first). */
function treePids(pid: number): number[] {
  const seen = new Set([pid]);
  const queue = [pid];
  while (queue.length) {
    const p = queue.shift()!;
    let tids: string[] = [];
    try {
      tids = readdirSync(`/proc/${p}/task`);
    } catch {
      continue;
    }
    for (const t of tids) {
      let kids: number[] = [];
      try {
        kids = readFileSync(`/proc/${p}/task/${t}/children`, 'utf8').trim().split(/\s+/).filter(Boolean).map(Number);
      } catch {
        /* gone, or no children file on this kernel */
      }
      for (const k of kids) {
        if (seen.has(k)) continue;
        seen.add(k);
        queue.push(k);
      }
    }
  }
  return [...seen];
}

function stripAnsi(s: string) {
  return s.replace(/\x1b\[[0-9;]*m/g, '');
}

function run(
  cmd: string,
  args: string[],
  env: NodeJS.ProcessEnv,
  timeoutMs: number,
  stdin?: string,
  cwd?: string,
): Promise<{ code: number | null; stdout: string; stderr: string; timedOut: boolean; truncated: boolean }> {
  return new Promise((resolve) => {
    const child = spawn(cmd, args, { env, cwd, stdio: ['pipe', 'pipe', 'pipe'], detached: true });
    let stdout = '';
    let stderr = '';
    let truncated = false;
    let timedOut = false;
    const kill = () => {
      try {
        process.kill(-child.pid!, 'SIGKILL'); // the whole process group
      } catch {
        child.kill('SIGKILL');
      }
    };
    const timer = setTimeout(() => {
      timedOut = true;
      kill();
    }, timeoutMs);
    child.stdout.on('data', (d: Buffer) => {
      if (stdout.length + d.length > MAX_OUTPUT) {
        truncated = true;
        kill();
      } else stdout += d.toString();
    });
    child.stderr.on('data', (d: Buffer) => {
      if (stderr.length < 64 * 1024) stderr += d.toString();
    });
    child.on('error', (e) => {
      stderr += e.message;
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({ code, stdout, stderr, timedOut, truncated });
    });
    child.stdin.on('error', () => {});
    child.stdin.end(stdin ?? '');
  });
}

/** A lockfile worth keeping: null when the function has no dependencies. */
function lockContents(text: string): string | null {
  try {
    const l = JSON.parse(text) as Record<string, unknown>;
    return Object.keys(l).some((k) => k !== 'version') ? text : null;
  } catch {
    return null;
  }
}

/** Paths of the management plane (admin API, MCP), however a function spells them. */
export function managementPath(pathname: string): boolean {
  let p = pathname;
  try {
    p = decodeURIComponent(pathname);
  } catch {
    return true; // malformed escapes: refuse rather than guess
  }
  p = p.toLowerCase().replace(/\/+/g, '/');
  return /^\/(admin|mcp)(\/|$)/.test(p);
}
