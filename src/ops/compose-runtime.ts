import { spawn } from 'node:child_process';
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { Jwt } from '../auth/jwt.js';
import { IMAGE } from '../cli/deploy.js';
import { parseEnv } from '../cli/project.js';
import type { Api, UpgradeRuntime } from './upgrade.js';

/** Runs a command; never through a shell. */
export type Exec = (cmd: string, args: string[], cwd: string) => Promise<{ code: number; output: string }>;

export const realExec: Exec = (cmd, args, cwd) =>
  new Promise((resolve) => {
    const c = spawn(cmd, args, { cwd, stdio: ['ignore', 'pipe', 'pipe'] });
    let output = '';
    c.stdout.on('data', (d) => (output += d));
    c.stderr.on('data', (d) => (output += d));
    c.on('error', (e) => resolve({ code: 127, output: e.message }));
    c.on('close', (code) => resolve({ code: code ?? 1, output }));
  });

/**
 * The UpgradeRuntime for a `stopalava deploy init` deployment: docker compose in `dir`, the version
 * in .env (STOPALAVA_VERSION), the server's settings in stopalava.env.
 */
export class ComposeRuntime implements UpgradeRuntime {
  constructor(
    readonly dir: string,
    private exec: Exec = realExec,
  ) {}

  private async env(file: '.env' | 'stopalava.env') {
    return parseEnv(await readFile(path.join(this.dir, file), 'utf8'));
  }

  private async must(args: string[], what: string, cmd = 'docker') {
    const r = await this.exec(cmd, args, this.dir);
    if (r.code !== 0) throw new Error(`${what} failed: ${r.output.trim().slice(-600)}`);
    return r.output;
  }

  async currentVersion() {
    const v = (await this.env('.env')).STOPALAVA_VERSION;
    if (!v) throw new Error('STOPALAVA_VERSION is missing from .env');
    return v;
  }

  async setVersion(version: string) {
    const file = path.join(this.dir, '.env');
    const text = await readFile(file, 'utf8');
    if (!/^STOPALAVA_VERSION=.*$/m.test(text)) throw new Error('STOPALAVA_VERSION is missing from .env');
    await writeFile(file, text.replace(/^STOPALAVA_VERSION=.*$/m, `STOPALAVA_VERSION=${version}`));
  }

  async pull(version: string) {
    // An image built or loaded locally (air-gapped servers, tests) is used as it is.
    if ((await this.exec('docker', ['image', 'inspect', `${IMAGE}:${version}`], this.dir)).code === 0) return;
    await this.must(['pull', `${IMAGE}:${version}`], `docker pull ${IMAGE}:${version}`);
  }

  /** The new version's migrations against the copy, from a one-off container on the deployment's network. */
  async rehearse(version: string, database: string) {
    const url = new URL((await this.env('stopalava.env')).DATABASE_URL);
    url.pathname = `/${database}`;
    const r = await this.exec(
      'docker',
      [
        'run',
        '--rm',
        '--network',
        'stopalava_default',
        '--env-file',
        'stopalava.env',
        '-e',
        `DATABASE_URL=${url}`,
        `${IMAGE}:${version}`,
        'node',
        'dist/index.js',
        'migrate',
      ],
      this.dir,
    );
    return { ok: r.code === 0, output: r.output };
  }

  async dropDatabase(name: string) {
    if (!/^[a-z0-9_]+$/.test(name)) throw new Error(`Refusing to drop ${name}`);
    await this.must(
      [
        'compose',
        'exec',
        '-T',
        'db',
        'psql',
        '-U',
        'postgres',
        '-d',
        'stopalava',
        '-c',
        `DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`,
      ],
      `dropping ${name}`,
    );
  }

  async switchTo(version: string) {
    await this.setVersion(version);
    await this.must(['compose', 'up', '-d', '--no-deps', 'stopalava'], `starting ${version}`);
  }

  async restoreBackup(version: string, backupId: string) {
    await this.setVersion(version);
    await this.exec('docker', ['compose', 'stop', 'stopalava'], this.dir);
    const r = await this.exec(
      'docker',
      ['compose', 'run', '--rm', '--no-deps', 'stopalava', 'node', 'dist/index.js', 'restore-backup', backupId],
      this.dir,
    );
    return { ok: r.code === 0, output: r.output };
  }

  /** The deployment's API, reached at its domain (or `url`), with its service key. */
  async api(url?: string): Promise<Api> {
    const base = (url ?? `https://${(await this.env('.env')).STOPALAVA_DOMAIN}`).replace(/\/+$/, '');
    const secret = (await this.env('stopalava.env')).STOPALAVA_JWT_SECRET;
    if (!secret) throw new Error('STOPALAVA_JWT_SECRET is missing from stopalava.env');
    const key = await new Jwt(secret, 3600).serviceKey;
    return httpApi(base, key);
  }
}

export function httpApi(base: string, key: string): Api {
  return {
    async request<T>(method: string, p: string, body?: unknown): Promise<T> {
      const res = await fetch(base + p, {
        method,
        headers: { apikey: key, ...(body !== undefined && { 'content-type': 'application/json' }) },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(60_000),
      });
      const text = await res.text();
      if (!res.ok) throw new Error(`${method} ${p}: ${res.status} ${text.slice(0, 300)}`);
      return (text ? JSON.parse(text) : null) as T;
    },
    async ready() {
      try {
        const [h, r] = await Promise.all([
          fetch(`${base}/health`, { signal: AbortSignal.timeout(5000) }),
          fetch(`${base}/health/ready`, { signal: AbortSignal.timeout(5000) }),
        ]);
        const { version, release } = (await h.json()) as { version: string; release?: string };
        return { ready: r.ok, version: release ?? version };
      } catch {
        return null;
      }
    },
  };
}
