import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { CliError } from './out.js';

/**
 * A Stopalava project in a repository: the `stopalava/` folder created by `stopalava init`.
 *
 *   stopalava/config.json      name and local ports (committed)
 *   stopalava/migrations/      NNNN_description.sql (committed)
 *   stopalava/functions/<fn>/  index.ts and function.json (committed)
 *   stopalava/seed.sql         development data (committed)
 *   stopalava/.env             local secrets and settings (not committed)
 *   stopalava/.data/           local storage and backups (not committed)
 *   stopalava/.link.json       the linked remote project (not committed)
 */

export interface ProjectConfig {
  name: string;
  api: { port: number };
  db: { port: number; image: string };
  auth?: { site_url?: string };
}

export interface Project {
  root: string;
  dir: string;
  config: ProjectConfig;
  env: Record<string, string>;
  migrationsDir: string;
  functionsDir: string;
  seedFile: string;
  dataDir: string;
}

export const DIR = 'stopalava';

/** Parse a .env file: KEY=value lines, # comments, optional quotes. */
export function parseEnv(text: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const m = /^(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/.exec(line);
    if (!m) continue;
    let v = m[2];
    if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) v = v.slice(1, -1);
    out[m[1]] = v;
  }
  return out;
}

/** The project containing `from` (searching parent folders), or a helpful error. */
export async function findProject(from = process.cwd()): Promise<Project> {
  let dir = path.resolve(from);
  for (;;) {
    if (existsSync(path.join(dir, DIR, 'config.json'))) break;
    const up = path.dirname(dir);
    if (up === dir) throw new CliError('No Stopalava project here.', 'Run `stopalava init` to create one.');
    dir = up;
  }
  const pdir = path.join(dir, DIR);
  let config: ProjectConfig;
  try {
    config = JSON.parse(await readFile(path.join(pdir, 'config.json'), 'utf8'));
  } catch (e) {
    throw new CliError(`stopalava/config.json is not valid JSON: ${(e as Error).message}`);
  }
  if (!config.name || !config.api?.port || !config.db?.port)
    throw new CliError('stopalava/config.json needs name, api.port and db.port');
  const envFile = path.join(pdir, '.env');
  const env = existsSync(envFile) ? parseEnv(await readFile(envFile, 'utf8')) : {};
  return {
    root: dir,
    dir: pdir,
    config,
    env,
    migrationsDir: path.join(pdir, 'migrations'),
    functionsDir: path.join(pdir, 'functions'),
    seedFile: path.join(pdir, 'seed.sql'),
    dataDir: path.join(pdir, '.data'),
  };
}

/** Docker names for this project's local database. */
export function dockerNames(p: Project) {
  const slug = p.config.name.toLowerCase().replace(/[^a-z0-9_.-]+/g, '-');
  return { container: `stopalava-${slug}-db`, volume: `stopalava-${slug}-data` };
}

/** The local database: the user's own (DATABASE_URL in stopalava/.env) or the Docker one. */
export function localDatabaseUrl(p: Project): { url: string; managed: boolean } {
  if (p.env.DATABASE_URL) return { url: p.env.DATABASE_URL, managed: false };
  const pw = p.env.POSTGRES_PASSWORD;
  if (!pw) throw new CliError('POSTGRES_PASSWORD is missing from stopalava/.env', 'Run `stopalava init` again.');
  return {
    url: `postgres://postgres:${encodeURIComponent(pw)}@127.0.0.1:${p.config.db.port}/stopalava`,
    managed: true,
  };
}

export const localApiUrl = (p: Project) => `http://127.0.0.1:${p.config.api.port}`;

export const newSecret = (bytes = 48) => randomBytes(bytes).toString('base64url');

// ---------------------------------------------------------------------------- linked remote project

export interface Link {
  url: string;
}

export async function readLink(p: Project): Promise<Link | null> {
  const f = path.join(p.dir, '.link.json');
  return existsSync(f) ? (JSON.parse(await readFile(f, 'utf8')) as Link) : null;
}

export async function writeLink(p: Project, link: Link | null) {
  const f = path.join(p.dir, '.link.json');
  if (link) await writeFile(f, `${JSON.stringify(link, null, 2)}\n`);
  else if (existsSync(f)) await writeFile(f, '{}\n');
}

/** Tokens per project URL, in the user's config folder (never in the repository), readable only by them. */
const credentialsFile = () =>
  path.join(process.env.STOPALAVA_CONFIG_DIR ?? path.join(os.homedir(), '.config', 'stopalava'), 'credentials.json');

export async function readToken(url: string): Promise<string | undefined> {
  if (process.env.STOPALAVA_TOKEN) return process.env.STOPALAVA_TOKEN;
  try {
    return (JSON.parse(await readFile(credentialsFile(), 'utf8')) as Record<string, { token: string }>)[url]?.token;
  } catch {
    return undefined;
  }
}

export async function saveToken(url: string, token: string | null) {
  const f = credentialsFile();
  await mkdir(path.dirname(f), { recursive: true, mode: 0o700 });
  let all: Record<string, { token: string }> = {};
  try {
    all = JSON.parse(await readFile(f, 'utf8'));
  } catch {
    /* new file */
  }
  if (token) all[url] = { token };
  else delete all[url];
  await writeFile(f, `${JSON.stringify(all, null, 2)}\n`, { mode: 0o600 });
}
