import { spawn } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, writeFile } from 'node:fs/promises';
import http from 'node:http';
import https from 'node:https';
import { createRequire } from 'node:module';
import path from 'node:path';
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
}

export interface InvokeRequest {
  method: string;
  url: string;
  headers: [string, string][];
  body?: Buffer;
}

export interface InvokeResult {
  status: number;
  headers: [string, string][];
  body: Buffer;
  logs: { level: string; msg: string; at: number }[];
  egress: { url: string; status?: number; error?: string }[];
  error?: string;
  durationMs: number;
}

const MAX_OUTPUT = 8 * 1024 * 1024;
const MAX_EGRESS_REQUESTS = 50;
const MAX_EGRESS_BYTES = 20 * 1024 * 1024;
const EGRESS_TIMEOUT_MS = 15_000;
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
 * Runs Edge Functions. Each invocation is a fresh Deno process with no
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
  readonly deno: string | null;
  private codeDir: string;
  private denoDir: string;

  constructor(
    private ctx: Ctx,
    private opts: { dir: string; maxConcurrency: number; importHosts: string[]; apiBase: () => string },
  ) {
    this.deno = findDeno();
    this.codeDir = path.resolve(opts.dir, 'code');
    this.denoDir = path.resolve(opts.dir, 'deno');
  }

  get available() {
    return this.deno !== null;
  }

  /** Empty working directory for invocations (defence in depth; reads are denied anyway). */
  private get sandboxCwd() {
    return path.resolve(this.opts.dir, 'sandbox');
  }

  async start() {
    await mkdir(this.sandboxCwd, { recursive: true });
    await mkdir(this.codeDir, { recursive: true });
    await mkdir(this.denoDir, { recursive: true });
    this.gateway = http.createServer((req, res) => void this.handleEgress(req, res));
    await new Promise<void>((resolve) => this.gateway!.listen(0, '127.0.0.1', () => resolve()));
    this.gatewayPort = (this.gateway.address() as { port: number }).port;
  }

  async stop() {
    await new Promise<void>((resolve) => (this.gateway ? this.gateway.close(() => resolve()) : resolve()));
  }

  private fileFor(fn: Pick<FunctionRow, 'name' | 'hash'>) {
    return path.join(this.codeDir, fn.name, `${fn.hash}.ts`);
  }

  static hash(source: string) {
    return createHash('sha256').update(source).digest('hex').slice(0, 32);
  }

  /**
   * Write the source and download its dependencies. Imports may only come
   * from npm and the configured registries (no internal URLs).
   */
  async prepare(fn: Pick<FunctionRow, 'name' | 'hash' | 'source'>): Promise<void> {
    if (!this.deno)
      throw new ApiError(503, 'Edge Functions need Deno (install the `deno` npm package)', 'functions_unavailable');
    const file = this.fileFor(fn);
    if (existsSync(`${file}.ready`)) return;
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, fn.source, { mode: 0o600 });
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
      ['cache', '--no-config', '--no-lock', `--allow-import=${allowImport}`, file],
      env,
      120_000,
    );
    if (r.code !== 0) {
      throw new ApiError(422, `Deploy failed: ${stripAnsi(r.stderr).trim().slice(0, 2000)}`, 'function_build_failed');
    }
    await writeFile(`${file}.ready`, '');
  }

  /** Run one request through a function in a fresh sandboxed process. */
  async invoke(fn: FunctionRow, request: InvokeRequest, env: Record<string, string>): Promise<InvokeResult> {
    if (!this.deno) throw new ApiError(503, 'Edge Functions are unavailable on this server', 'functions_unavailable');
    if (!existsSync(`${this.fileFor(fn)}.ready`)) await this.prepare(fn); // deployed by another instance
    await this.acquire();
    const started = performance.now();
    const token = randomBytes(24).toString('base64url');
    const nonce = `@@stopalava-result-${randomBytes(12).toString('hex')}@@`;
    const invocation: Invocation = { fn, egress: [], bytes: 0 };
    this.active.set(token, invocation);
    try {
      const file = this.fileFor(fn);
      const args = [
        'run',
        '--no-prompt',
        '--no-config',
        '--no-lock',
        '--cached-only',
        `--allow-net=127.0.0.1:${this.gatewayPort}`,
        `--allow-read=${file}`,
        `--v8-flags=--max-old-space-size=${fn.memory_mb}`,
        // Declared names read as unset rather than throwing when absent (e.g. the opt-in service key).
        `--allow-env=${[...new Set([...Object.keys(env), 'STOPALAVA_SERVICE_ROLE_KEY'])].join(',')}`,
        harnessPath(),
      ];
      const input = JSON.stringify({
        nonce,
        token,
        gateway: `http://127.0.0.1:${this.gatewayPort}/egress`,
        entry: pathToFileURL(file).href,
        request: { ...request, body: request.body?.length ? request.body.toString('base64') : undefined },
      });
      const childEnv = { DENO_DIR: this.denoDir, NO_COLOR: '1', DENO_NO_UPDATE_CHECK: '1', ...env };
      const r = await run(this.deno, args, childEnv, fn.timeout_ms, input, this.sandboxCwd);
      const durationMs = Math.round(performance.now() - started);
      const base = { logs: [], egress: invocation.egress, durationMs };
      if (r.timedOut)
        return {
          ...base,
          status: 504,
          headers: [],
          body: Buffer.from(''),
          error: `Timed out after ${fn.timeout_ms} ms`,
        };
      const line = r.stdout.split('\n').find((l) => l.startsWith(nonce));
      if (!line) {
        const reason = r.truncated
          ? 'Output too large'
          : stripAnsi(r.stderr).trim().split('\n').slice(-3).join(' ') || `Exited with code ${r.code}`;
        return { ...base, status: 502, headers: [], body: Buffer.from(''), error: reason.slice(0, 2000) };
      }
      const out = JSON.parse(line.slice(nonce.length));
      if (out.error)
        return { ...base, logs: out.logs ?? [], status: 500, headers: [], body: Buffer.from(''), error: out.error };
      return {
        status: out.status,
        headers: out.headers,
        body: Buffer.from(out.body ?? '', 'base64'),
        logs: out.logs ?? [],
        egress: invocation.egress, // the gateway's record, not the function's
        durationMs,
      };
    } finally {
      this.active.delete(token);
      this.release();
    }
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
    // Calls to this Stopalava API are routed locally; everything else must be a public host.
    const apiBase = new URL(this.opts.apiBase());
    const toSelf = url.origin === new URL(this.ctx.cfg.auth.externalUrl).origin;
    if (!toSelf) {
      const allow = inv.fn.allowed_hosts;
      if (allow && !allow.some((h) => (h.startsWith('*.') ? url.hostname.endsWith(h.slice(1)) : url.hostname === h))) {
        return this.blocked(inv, record, `host ${url.hostname} is not in this function's allowed_hosts`, deny);
      }
      try {
        validateWebhookUrl(target, this.ctx.cfg.webhooks.allowPrivateNetworks, false);
      } catch (e) {
        return this.blocked(inv, record, (e as Error).message, deny);
      }
    }

    const headers: Record<string, string> = {};
    try {
      for (const [k, v] of JSON.parse(String(req.headers['x-egress-headers'] ?? '[]')) as [string, string][]) {
        if (!HOP_BY_HOP.has(k.toLowerCase())) headers[k] = v;
      }
    } catch {
      return deny((record.error = 'bad headers'));
    }
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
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
