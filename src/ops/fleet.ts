import { existsSync } from 'node:fs';
import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { ComposeRuntime, httpApi, realExec, type Exec } from './compose-runtime.js';
import type { Api } from './upgrade.js';

/**
 * Upgrading every server of a deployment (`bauta upgrade --all-servers`, M6.4). The first server
 * (where the database, Caddy and backups are) is upgraded the usual way: verification, backup,
 * rehearsal, then the switch, which runs the migrations. The app servers made by
 * `bauta deploy add-app-server` then follow one at a time, through Docker over SSH
 * (`DOCKER_HOST=ssh://user@ip`), each checked on its private address before the next.
 *
 * The contract: while app servers wait their turn they run the old version against the migrated
 * database, so a release's migrations must keep the previous version working (additive changes:
 * what `bauta migration validate` enforces for the API, D-12). A server that fails to start the new
 * version goes back to the old one and the rest are left alone, so nothing is left half-switched
 * unseen.
 */
export interface AppServer {
  ip: string;
  port: string;
  /** The app-server-<ip>/ folder on this server (its compose file, .env and bauta.env). */
  dir: string;
}

const IPV4 = /^(?:(?:25[0-5]|2[0-4]\d|1?\d?\d)\.){3}(?:25[0-5]|2[0-4]\d|1?\d?\d)$/;

/** The app servers of the deployment in `dir`, from its app-server-<ip>/ folders. */
export async function appServers(dir: string): Promise<AppServer[]> {
  if (!existsSync(dir)) return [];
  const out: AppServer[] = [];
  for (const e of await readdir(dir, { withFileTypes: true })) {
    const ip = /^app-server-(.+)$/.exec(e.name)?.[1];
    if (!e.isDirectory() || !ip || !IPV4.test(ip)) continue;
    const compose = path.join(dir, e.name, 'docker-compose.yml');
    if (!existsSync(compose)) continue;
    const port = new RegExp(`'${ip.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}:(\\d+):8000'`).exec(
      await readFile(compose, 'utf8'),
    )?.[1];
    if (!port) throw new Error(`${compose} was changed by hand: can't find the port it listens on`);
    out.push({ ip, port, dir: path.join(dir, e.name) });
  }
  return out.sort((a, b) => a.ip.localeCompare(b.ip, undefined, { numeric: true }));
}

/** Runs docker against another server: DOCKER_HOST=ssh://user@ip. Never through a shell. */
export function remoteExec(dockerHost: string, base: Exec = realExec): Exec {
  return (cmd, args, cwd) => {
    if (cmd !== 'docker') return base(cmd, args, cwd);
    // spawn() copies the environment synchronously, so DOCKER_HOST is set only while the command
    // starts, never while other code runs.
    const prev = process.env.DOCKER_HOST;
    process.env.DOCKER_HOST = dockerHost;
    let started: Promise<{ code: number; output: string }>;
    try {
      started = base(cmd, args, cwd);
    } finally {
      if (prev === undefined) delete process.env.DOCKER_HOST;
      else process.env.DOCKER_HOST = prev;
    }
    return started;
  };
}

export interface FleetOptions {
  /** `user` in ssh://user@ip (default root). */
  sshUser?: string;
  exec?: Exec;
  /** The app server's own API (default: http://ip:port, the private address). */
  api?: (s: AppServer) => Api;
  readyTimeoutMs?: number;
  pollMs?: number;
  log?: (line: string) => void;
}

export type ServerOutcome = { ip: string; status: 'upgraded' | 'rolled_back' | 'failed' | 'skipped'; detail: string };

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function runtimeFor(s: AppServer, o: FleetOptions) {
  const user = o.sshUser ?? 'root';
  if (!/^[a-z_][a-z0-9_-]{0,31}$/i.test(user)) throw new Error(`Invalid SSH user ${user}`);
  return new ComposeRuntime(s.dir, remoteExec(`ssh://${user}@${s.ip}`, o.exec ?? realExec));
}

const apiFor = (s: AppServer, o: FleetOptions) => (o.api ? o.api(s) : httpApi(`http://${s.ip}:${s.port}`, ''));

/**
 * Before the first server changes: every app server answers on its private address and runs the
 * version the first server runs now, or already the target (a second run after a partial one).
 * Returns the problems (empty: go ahead).
 */
export async function preflightFleet(
  servers: AppServer[],
  from: string,
  o: FleetOptions & { to?: string } = {},
): Promise<string[]> {
  const ok = (x: string) => x === from || x === o.to;
  const problems: string[] = [];
  for (const s of servers) {
    const r = await apiFor(s, o)
      .ready()
      .catch(() => null);
    const recorded = await runtimeFor(s, o)
      .currentVersion()
      .catch(() => undefined);
    if (!r) problems.push(`${s.ip}:${s.port} does not answer`);
    else if (!r.ready) problems.push(`${s.ip} is not ready`);
    else if (!ok(r.version)) problems.push(`${s.ip} runs ${r.version}, not ${from} like the first server`);
    if (recorded !== undefined && !ok(recorded))
      problems.push(`app-server-${s.ip}/.env says ${recorded}, not ${from}: copy it from the server first`);
  }
  return problems;
}

/**
 * After the first server completed: each app server in turn pulls `to`, switches to it and must
 * report ready on `to`. One that doesn't goes back to `from`, and the rest are skipped.
 */
export async function upgradeFleet(
  servers: AppServer[],
  v: { from: string; to: string; fromDigest?: string; toDigest?: string },
  o: FleetOptions = {},
): Promise<ServerOutcome[]> {
  const log = o.log ?? (() => {});
  const results: ServerOutcome[] = [];
  const waitFor = async (s: AppServer, version: string) => {
    const end = Date.now() + (o.readyTimeoutMs ?? 180_000);
    const api = apiFor(s, o);
    while (Date.now() < end) {
      const r = await api.ready().catch(() => null);
      if (r?.ready && r.version === version) return true;
      await sleep(o.pollMs ?? 1000);
    }
    return false;
  };
  let stop: string | undefined;
  for (const s of servers) {
    if (stop) {
      results.push({ ip: s.ip, status: 'skipped', detail: `not changed: ${stop}` });
      log(`- ${s.ip}: skipped (${stop})`);
      continue;
    }
    const rt = runtimeFor(s, o);
    const now = await apiFor(s, o)
      .ready()
      .catch(() => null);
    if (now?.ready && now.version === v.to) {
      results.push({ ip: s.ip, status: 'upgraded', detail: `already on ${v.to}` });
      log(`✓ ${s.ip}: already on ${v.to}`);
      continue;
    }
    // The version this server runs now, from its folder here: what it goes back to.
    const was = {
      version: await rt.currentVersion().catch(() => v.from),
      digest: await rt.currentDigest().catch(() => v.fromDigest),
    };
    let problem: string | undefined;
    try {
      await rt.pull(v.to, v.toDigest);
    } catch (e) {
      // Nothing changed on the server yet.
      results.push({ ip: s.ip, status: 'failed', detail: (e as Error).message });
      log(`✗ ${s.ip}: ${(e as Error).message}`);
      stop = `${s.ip} could not fetch ${v.to}`;
      continue;
    }
    try {
      await rt.switchTo(v.to, v.toDigest);
      if (await waitFor(s, v.to)) {
        results.push({ ip: s.ip, status: 'upgraded', detail: `ready on ${v.to}` });
        log(`✓ ${s.ip}: ready on ${v.to}`);
        continue;
      }
      problem = `${v.to} did not start`;
    } catch (e) {
      problem = (e as Error).message;
    }
    // Back to the version it ran, and no further servers.
    stop = `${s.ip}: ${problem}`;
    try {
      await rt.switchTo(was.version, was.digest);
      const back = await waitFor(s, was.version);
      results.push({
        ip: s.ip,
        status: back ? 'rolled_back' : 'failed',
        detail: back ? `${problem}; back on ${was.version}` : `${problem}, and ${was.version} did not start again`,
      });
      log(
        `${back ? '↩' : '✗'} ${s.ip}: ${problem}${back ? `; back on ${was.version}` : `; ${was.version} did not start again`}`,
      );
    } catch (e) {
      results.push({ ip: s.ip, status: 'failed', detail: `${problem}; going back failed: ${(e as Error).message}` });
      log(`✗ ${s.ip}: ${problem}; going back failed: ${(e as Error).message}`);
    }
  }
  return results;
}
