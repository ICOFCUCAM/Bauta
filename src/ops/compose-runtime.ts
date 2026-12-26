import { spawn } from 'node:child_process';
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { Jwt } from '../auth/jwt.js';
import { IMAGE, PINNABLE, type PinKey } from '../cli/deploy.js';
import { parseEnv } from '../cli/project.js';
import type { Api, UpgradeRuntime } from './upgrade.js';
import { internalApiKeys } from '../admin/api-keys.js';
import type { LicenceSource } from './update-licence.js';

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
 * The UpgradeRuntime for a `bauta deploy init` deployment: docker compose in `dir`, the version
 * in .env (BAUTA_VERSION), the server's settings in bauta.env.
 */
export class ComposeRuntime implements UpgradeRuntime {
  constructor(
    readonly dir: string,
    private exec: Exec = realExec,
  ) {}

  private async env(file: '.env' | 'bauta.env') {
    return parseEnv(await readFile(path.join(this.dir, file), 'utf8'));
  }

  private async must(args: string[], what: string, cmd = 'docker') {
    const r = await this.exec(cmd, args, this.dir);
    if (r.code !== 0) throw new Error(`${what} failed: ${r.output.trim().slice(-600)}`);
    return r.output;
  }

  async currentVersion() {
    const v = (await this.env('.env')).BAUTA_VERSION;
    if (!v) throw new Error('BAUTA_VERSION is missing from .env');
    return v;
  }

  async currentDigest() {
    return /^@?(sha256:[0-9a-f]{64})$/.exec((await this.env('.env')).BAUTA_IMAGE_DIGEST ?? '')?.[1];
  }

  /**
   * Set BAUTA_VERSION and BAUTA_IMAGE_DIGEST (`@sha256:…`, empty for an unsigned development
   * build) in .env. docker-compose.yml runs `image:${BAUTA_VERSION}${BAUTA_IMAGE_DIGEST}`, and a
   * reference with a digest runs exactly that image, whatever the tag points to now.
   */
  async setVersion(version: string, digest?: string) {
    if (digest !== undefined && !/^sha256:[0-9a-f]{64}$/.test(digest)) throw new Error(`Invalid digest ${digest}`);
    const file = path.join(this.dir, '.env');
    let text = await readFile(file, 'utf8');
    if (!/^BAUTA_VERSION=.*$/m.test(text)) throw new Error('BAUTA_VERSION is missing from .env');
    text = text.replace(/^BAUTA_VERSION=.*$/m, `BAUTA_VERSION=${version}`);
    const line = `BAUTA_IMAGE_DIGEST=${digest ? `@${digest}` : ''}`;
    text = /^BAUTA_IMAGE_DIGEST=.*$/m.test(text)
      ? text.replace(/^BAUTA_IMAGE_DIGEST=.*$/m, line)
      : text.replace(/^(BAUTA_VERSION=.*)$/m, `$1\n${line}`);
    await writeFile(file, text);
    if (digest) await this.pinComposeFile();
  }

  /** Deployments made before signed releases run `image:${BAUTA_VERSION}`: add the digest to it. */
  private async pinComposeFile() {
    const file = path.join(this.dir, 'docker-compose.yml');
    const text = await readFile(file, 'utf8');
    if (text.includes('${BAUTA_IMAGE_DIGEST')) return;
    const from = `image: ${IMAGE}:\${BAUTA_VERSION:?}`;
    if (!text.includes(from))
      throw new Error(`docker-compose.yml does not run ${IMAGE}:\${BAUTA_VERSION}: cannot pin the release digest`);
    await writeFile(file, text.split(from).join(`${from}\${BAUTA_IMAGE_DIGEST:-}`));
  }

  /**
   * Pin the third-party images (PostgreSQL, Caddy, ClamAV) to the digests this server has, so a
   * tag moved upstream changes nothing until the next pin (M6.3). An image not yet on the server is
   * pulled first; with \`pull\`, every image is pulled first (to move to the tag's newest build).
   * Writes <KEY>_IMAGE_DIGEST=@sha256:… to .env, and adds \${<KEY>_IMAGE_DIGEST:-} to compose files
   * generated before it existed.
   */
  async pinImages(opts: { pull?: boolean } = {}) {
    const composePath = path.join(this.dir, 'docker-compose.yml');
    let compose = await readFile(composePath, 'utf8');
    const envPath = path.join(this.dir, '.env');
    let env = await readFile(envPath, 'utf8').catch(() => '');
    const pinned: { key: PinKey; image: string; digest: string }[] = [];
    for (const [key, image] of Object.entries(PINNABLE) as [PinKey, string][]) {
      if (!new RegExp(`^\\s*image: ${image.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(\\$\\{|\\s*$)`, 'm').test(compose))
        continue;
      const v = `\${${key}_IMAGE_DIGEST:-}`;
      if (!compose.includes(v))
        compose = compose.replace(
          new RegExp(`(image: ${image.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')})\\s*$`, 'gm'),
          `$1${v}`,
        );
      const inspect = () =>
        this.exec('docker', ['image', 'inspect', '--format', '{{json .RepoDigests}}', image], this.dir);
      let r = opts.pull ? { code: 1, output: '' } : await inspect();
      if (r.code !== 0) {
        await this.must(['pull', image], `docker pull ${image}`);
        r = await inspect();
      }
      let digests: string[] = [];
      try {
        digests = JSON.parse(r.output.trim()) ?? [];
      } catch {
        /* reported below */
      }
      const repo = image.split(':')[0];
      const names = [repo, `docker.io/${repo}`, `docker.io/library/${repo}`];
      const found = digests.find((d) => names.includes(d.split('@')[0]))?.split('@')[1];
      if (!found || !/^sha256:[0-9a-f]{64}$/.test(found))
        throw new Error(
          `No registry digest for ${image} on this server (docker image inspect showed ${r.output.trim() || 'nothing'})`,
        );
      const line = `${key}_IMAGE_DIGEST=@${found}`;
      const re = new RegExp(`^${key}_IMAGE_DIGEST=.*$`, 'm');
      env = re.test(env) ? env.replace(re, line) : `${env}${env && !env.endsWith('\n') ? '\n' : ''}${line}\n`;
      pinned.push({ key, image, digest: found });
    }
    await writeFile(envPath, env, { mode: 0o600 });
    await writeFile(composePath, compose);
    return pinned;
  }

  async pull(version: string, digest?: string) {
    if (digest) {
      // Exactly the signed image: by digest, never by a tag that can be moved.
      const ref = `${IMAGE}@${digest}`;
      if ((await this.exec('docker', ['image', 'inspect', ref], this.dir)).code !== 0)
        await this.must(['pull', ref], `docker pull ${ref}`);
      const out = await this.must(
        ['image', 'inspect', '--format', '{{json .RepoDigests}}', ref],
        `docker image inspect ${ref}`,
      );
      let repoDigests: string[] = [];
      try {
        repoDigests = JSON.parse(out.trim()) ?? [];
      } catch {
        /* reported as an unknown digest below */
      }
      const got = repoDigests.find((d) => d === ref) ?? repoDigests.find((d) => d.startsWith(`${IMAGE}@`));
      return { digest: got?.slice(IMAGE.length + 1) };
    }
    // An unsigned development build, built or loaded locally (tests), is used as it is.
    if ((await this.exec('docker', ['image', 'inspect', `${IMAGE}:${version}`], this.dir)).code === 0) return {};
    await this.must(['pull', `${IMAGE}:${version}`], `docker pull ${IMAGE}:${version}`);
    return {};
  }

  /** Development deployments may install unsigned builds; production ones never. */
  async production() {
    return (await this.env('bauta.env')).NODE_ENV === 'production';
  }

  /**
   * The deployment's active licence and installation id, read from its database (any BautaBase
   * version with licensing). Read-only, and local to this machine.
   */
  licenceSource(): LicenceSource {
    return {
      read: async () => {
        const q = (sql: string) =>
          this.must(
            ['compose', 'exec', '-T', 'db', 'psql', '-U', 'postgres', '-d', 'bauta', '-At', '-c', sql],
            'reading the licence',
          );
        const id = (await q('SELECT installation_id FROM bauta.installation LIMIT 1')).trim();
        if (!/^[0-9a-f-]{36}$/.test(id)) throw new Error('the installation id could not be read');
        const text = await q(
          `SELECT encode(convert_to(licence, 'UTF8'), 'base64') FROM bauta.licences WHERE deactivated_at IS NULL LIMIT 1`,
        );
        const b64 = text.replace(/\s+/g, '');
        return { installation_id: id, licence: b64 ? Buffer.from(b64, 'base64').toString('utf8') : null };
      },
    };
  }

  /** The new version's migrations against the copy, from a one-off container on the deployment's network. */
  async rehearse(version: string, database: string) {
    const url = new URL((await this.env('bauta.env')).DATABASE_URL);
    url.pathname = `/${database}`;
    const r = await this.exec(
      'docker',
      [
        'run',
        '--rm',
        '--network',
        'bauta_default',
        '--env-file',
        'bauta.env',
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
        'bauta',
        '-c',
        `DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`,
      ],
      `dropping ${name}`,
    );
  }

  async switchTo(version: string, digest?: string) {
    await this.setVersion(version, digest);
    await this.must(['compose', 'up', '-d', '--no-deps', 'bauta'], `starting ${version}`);
  }

  async restoreBackup(version: string, backupId: string, digest?: string) {
    await this.setVersion(version, digest);
    await this.exec('docker', ['compose', 'stop', 'bauta'], this.dir);
    const r = await this.exec(
      'docker',
      ['compose', 'run', '--rm', '--no-deps', 'bauta', 'node', 'dist/index.js', 'restore-backup', backupId],
      this.dir,
    );
    return { ok: r.code === 0, output: r.output };
  }

  /** The deployment's API, reached at its domain (or `url`), with its service key. */
  async api(url?: string): Promise<Api> {
    const base = (url ?? `https://${(await this.env('.env')).BAUTA_DOMAIN}`).replace(/\/+$/, '');
    const env = await this.env('bauta.env');
    const secret = env.BAUTA_JWT_SECRET;
    if (!secret) throw new Error('BAUTA_JWT_SECRET is missing from bauta.env');
    // With legacy JWT keys off (new deployments), the server's own secret key, derived the same way.
    const key = /^(false|0|no|off)$/i.test(env.API_LEGACY_KEYS_ENABLED ?? '')
      ? internalApiKeys(secret).secret
      : await new Jwt(secret, 3600).serviceKey;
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
