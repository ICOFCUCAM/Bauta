import { existsSync } from 'node:fs';
import { mkdir, readdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { bold, CliError, dim, green, red, table, yellow, type Io } from './out.js';
import { DIR, parseEnv, type Project } from './project.js';
import type { Target } from './target.js';

const NAME_RE = /^[a-z0-9][a-z0-9_-]{0,62}$/;

/** Settings a function.json may set; they are sent with the code on deploy. */
const SETTINGS = ['verify_jwt', 'timeout_ms', 'memory_mb', 'allowed_hosts', 'service_key', 'warm_instances'];

async function localFunctions(p: Project): Promise<string[]> {
  if (!existsSync(p.functionsDir)) return [];
  const out: string[] = [];
  for (const e of await readdir(p.functionsDir, { withFileTypes: true })) {
    if (e.isDirectory() && existsSync(path.join(p.functionsDir, e.name, 'index.ts'))) out.push(e.name);
  }
  return out.sort();
}

export async function newFunction(io: Io, p: Project, name: string) {
  if (!NAME_RE.test(name)) throw new CliError('Function names are lowercase letters, digits, - and _');
  const dir = path.join(p.functionsDir, name);
  if (existsSync(dir)) throw new CliError(`${DIR}/functions/${name} already exists`);
  await mkdir(dir, { recursive: true });
  await writeFile(
    path.join(dir, 'index.ts'),
    `// ${name}: a Stopalava Edge Function (Deno).\nDeno.serve(async (req) => {\n  return Response.json({ ok: true, method: req.method });\n});\n`,
  );
  await writeFile(path.join(dir, 'function.json'), `${JSON.stringify({ verify_jwt: true }, null, 2)}\n`);
  io.out(green(`Created ${DIR}/functions/${name}/index.ts`));
}

/** Deploy local functions (all, or the named ones) to the target. */
export async function deployFunctions(io: Io, t: Target, p: Project, names: string[]) {
  const all = await localFunctions(p);
  const chosen = names.length ? names : all;
  if (!chosen.length) {
    io.out(dim(`No functions in ${DIR}/functions.`));
    return;
  }
  let failed = 0;
  for (const name of chosen) {
    const dir = path.join(p.functionsDir, name);
    if (!existsSync(path.join(dir, 'index.ts'))) {
      // A deleted folder while watching: nothing to deploy.
      if (names.length && existsSync(dir)) io.err(yellow(`${name}: no index.ts`));
      continue;
    }
    const source = await readFile(path.join(dir, 'index.ts'), 'utf8');
    let settings: Record<string, unknown> = {};
    if (existsSync(path.join(dir, 'function.json'))) {
      try {
        settings = JSON.parse(await readFile(path.join(dir, 'function.json'), 'utf8'));
      } catch (e) {
        io.err(red(`${name}: function.json is not valid JSON: ${(e as Error).message}`));
        failed++;
        continue;
      }
      const unknown = Object.keys(settings).filter((k) => !SETTINGS.includes(k));
      if (unknown.length) io.err(yellow(`${name}: ignoring unknown settings in function.json: ${unknown.join(', ')}`));
      settings = Object.fromEntries(Object.entries(settings).filter(([k]) => SETTINGS.includes(k)));
    }
    try {
      const r = await t.request<{ version: number }>('PUT', `/admin/v1/functions/${name}`, { source, ...settings });
      io.out(`${green('✓')} deployed ${bold(name)} ${dim(`v${r.version} → ${t.kind}`)}`);
    } catch (e) {
      failed++;
      io.err(`${red('✗')} ${name}: ${(e as Error).message}`);
    }
  }
  if (failed) throw new CliError(`${failed} function${failed > 1 ? 's' : ''} failed to deploy`);
}

export async function listFunctions(io: Io, t: Target, p: Project) {
  const { functions: remote } = await t.request<{
    functions: { name: string; version: number; updated_at: string; verify_jwt: boolean }[];
  }>('GET', '/admin/v1/functions');
  const local = new Set(await localFunctions(p));
  const names = [...new Set([...local, ...remote.map((f) => f.name)])].sort();
  const rows = names.map((n) => {
    const f = remote.find((x) => x.name === n);
    return [
      n,
      f ? `v${f.version}` : dim('—'),
      local.has(n) ? (f ? 'deployed' : yellow('not deployed')) : yellow(`only on ${t.kind}`),
      f ? new Date(f.updated_at).toLocaleString() : '',
    ];
  });
  for (const l of table(rows, ['Function', 'Version', 'Status', 'Updated'])) io.out(l);
}

export async function invokeFunction(
  io: Io,
  t: Target,
  name: string,
  opts: { method?: string; data?: string; path?: string; header?: string[]; jwt?: string },
) {
  // Called like an app would: with the anon key (or a user's JWT), never with admin credentials.
  const { anon_key } = await t.request<{ anon_key: string }>('GET', '/admin/v1/keys');
  const headers: Record<string, string> = { apikey: anon_key, authorization: `Bearer ${opts.jwt ?? anon_key}` };
  for (const h of opts.header ?? []) {
    const i = h.indexOf(':');
    if (i < 1) throw new CliError(`Headers look like "name: value" (got ${h})`);
    headers[h.slice(0, i).trim().toLowerCase()] = h.slice(i + 1).trim();
  }
  if (opts.data !== undefined && !headers['content-type'])
    headers['content-type'] = /^\s*[[{]/.test(opts.data) ? 'application/json' : 'text/plain';
  const method = (opts.method ?? (opts.data !== undefined ? 'POST' : 'GET')).toUpperCase();
  const res = await fetch(`${t.url}/functions/v1/${encodeURIComponent(name)}${opts.path ?? ''}`, {
    method,
    headers,
    body: opts.data,
  });
  const text = await res.text();
  io.err(dim(`${method} ${name} → ${res.status}`));
  io.out(text);
  if (!res.ok) throw new CliError(`The function answered ${res.status}`);
}

export async function functionLogs(io: Io, t: Target, name: string, limit: number) {
  const rows = await t.request<
    {
      at: string;
      method: string;
      path: string;
      status: number;
      duration_ms: number;
      logs: { level: string; message: string }[];
      error: string | null;
    }[]
  >('GET', `/admin/v1/functions/${name}/logs?limit=${limit}`);
  for (const r of rows.slice(0, limit).reverse()) {
    const st =
      r.status >= 500 ? red(String(r.status)) : r.status >= 400 ? yellow(String(r.status)) : green(String(r.status));
    io.out(`${dim(new Date(r.at).toLocaleString())} ${r.method} ${r.path} ${st} ${dim(`${r.duration_ms} ms`)}`);
    for (const l of r.logs ?? []) io.out(`    ${l.level === 'error' ? red(l.message) : l.message}`);
    if (r.error) io.out(`    ${red(r.error)}`);
  }
}

// ---------------------------------------------------------------------------- secrets

export async function listSecrets(io: Io, t: Target) {
  const rows = await t.request<{ name: string; updated_at: string }[]>('GET', '/admin/v1/function-secrets');
  if (!rows.length) return io.out(dim('No secrets.'));
  for (const l of table(
    rows.map((r) => [r.name, new Date(r.updated_at).toLocaleString()]),
    ['Secret', 'Updated'],
  ))
    io.out(l);
}

export async function setSecrets(io: Io, t: Target, pairs: string[], envFile?: string) {
  const values: Record<string, string> = {};
  if (envFile) Object.assign(values, parseEnv(await readFile(envFile, 'utf8')));
  for (const pair of pairs) {
    const i = pair.indexOf('=');
    if (i < 1) throw new CliError(`Secrets look like NAME=value (got ${pair.split('=')[0]})`);
    values[pair.slice(0, i)] = pair.slice(i + 1);
  }
  if (!Object.keys(values).length) throw new CliError('Nothing to set: give NAME=value pairs or --env-file');
  for (const [name, value] of Object.entries(values)) {
    await t.request('PUT', `/admin/v1/function-secrets/${encodeURIComponent(name)}`, { value });
    io.out(`${green('✓')} set ${name}`);
  }
}

export async function unsetSecrets(io: Io, t: Target, names: string[]) {
  for (const name of names) {
    await t.request('DELETE', `/admin/v1/function-secrets/${encodeURIComponent(name)}`);
    io.out(`${green('✓')} removed ${name}`);
  }
}
