import { FRAMEWORK_STARTERS, PROJECT_TEMPLATES } from './templates.js';
import { spawn } from 'node:child_process';
import { existsSync, watch } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import pg from 'pg';
import { Jwt } from '../auth/jwt.js';
import { applyMigrations, coreMigrationsDir, listMigrations } from '../db/migrate.js';
import { deployFunctions } from './functions.js';
import { bold, CliError, cyan, dim, green, yellow, type Io } from './out.js';
import {
  DIR,
  dockerNames,
  findProject,
  localApiUrl,
  localDatabaseUrl,
  newSecret,
  type Project,
  type ProjectConfig,
} from './project.js';
import { resolveTarget } from './target.js';

// ---------------------------------------------------------------------------- init

const SAMPLE_MIGRATION = `-- Your first table. Row level security is on: users see and change only their own rows.
CREATE TABLE public.todos (
  id          bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  user_id     uuid NOT NULL DEFAULT auth.uid() REFERENCES auth.users (id) ON DELETE CASCADE,
  title       text NOT NULL CHECK (length(title) BETWEEN 1 AND 500),
  done        boolean NOT NULL DEFAULT false,
  created_at  timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE public.todos ENABLE ROW LEVEL SECURITY;
CREATE POLICY "own todos" ON public.todos
  FOR ALL TO authenticated USING (user_id = auth.uid()) WITH CHECK (user_id = auth.uid());
GRANT SELECT, INSERT, UPDATE, DELETE ON public.todos TO authenticated;
`;

const SAMPLE_SEED = `-- Development data, loaded by \`stopalava db reset\` and on the first \`stopalava start\`.
-- Runs as the database owner, so row level security doesn't apply here.
`;

const SAMPLE_FUNCTION = `// A Stopalava Edge Function (Deno). Deployed by \`stopalava start\` and \`stopalava functions deploy\`.
Deno.serve(async (req) => {
  const { name = 'world' } = req.method === 'POST' ? await req.json().catch(() => ({})) : {};
  return Response.json({ message: \`Hello, \${name}!\` });
});
`;

export async function init(
  io: Io,
  opts: { dir: string; name?: string; force?: boolean; template?: string; framework?: string },
) {
  const root = path.resolve(opts.dir);
  const pdir = path.join(root, DIR);
  const template = opts.template ? PROJECT_TEMPLATES[opts.template] : undefined;
  if (opts.template && !template)
    throw new CliError(`Unknown template ${opts.template}`, `Templates: ${Object.keys(PROJECT_TEMPLATES).join(', ')}`);
  const framework = opts.framework ? FRAMEWORK_STARTERS[opts.framework] : undefined;
  if (opts.framework && !framework)
    throw new CliError(
      `Unknown framework ${opts.framework}`,
      `Frameworks: ${Object.keys(FRAMEWORK_STARTERS).join(', ')}`,
    );
  if (existsSync(path.join(pdir, 'config.json')) && !opts.force)
    throw new CliError(
      `${pdir} already exists.`,
      'Use --force to recreate the missing files (existing ones are kept).',
    );
  const name =
    (opts.name ?? path.basename(root))
      .toLowerCase()
      .replace(/[^a-z0-9-]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 40) || 'app';
  const config: ProjectConfig = {
    name,
    api: { port: 54321 },
    db: { port: 54322, image: 'postgres:17-alpine' },
    auth: { site_url: 'http://localhost:3000' },
  };
  const files: [string, string, number?][] = [
    ['config.json', `${JSON.stringify(config, null, 2)}\n`],
    template
      ? [`migrations/${template.migration[0]}`, template.migration[1]]
      : ['migrations/0001_create_todos.sql', SAMPLE_MIGRATION],
    ['seed.sql', template ? template.seed : SAMPLE_SEED],
    ['functions/hello/index.ts', SAMPLE_FUNCTION],
    ['functions/hello/function.json', `${JSON.stringify({ verify_jwt: true }, null, 2)}\n`],
    [
      '.env',
      [
        '# Local settings and secrets for `stopalava start`. Not committed.',
        `STOPALAVA_JWT_SECRET=${newSecret()}`,
        `POSTGRES_PASSWORD=${newSecret(24)}`,
        '# Use your own PostgreSQL instead of Docker:',
        '# DATABASE_URL=postgres://user:password@localhost:5432/myapp',
        '# Any other server setting works here too, e.g. SMTP_URL or AUTH_GITHUB_CLIENT_ID.',
        '',
      ].join('\n'),
      0o600,
    ],
    ['.gitignore', '.env\n.data/\n.link.json\n'],
  ];
  const created: string[] = [];
  for (const [rel, content, mode] of files) {
    const f = path.join(pdir, rel);
    if (existsSync(f)) continue;
    await mkdir(path.dirname(f), { recursive: true });
    await writeFile(f, content, mode ? { mode } : undefined);
    created.push(`${DIR}/${rel}`);
  }
  // The app's own client file and environment example, in its framework's conventions.
  for (const [rel, content] of framework?.files ?? []) {
    const f = path.join(root, rel);
    if (existsSync(f)) continue;
    await mkdir(path.dirname(f), { recursive: true });
    await writeFile(f, content(`http://localhost:${config.api.port}`));
    created.push(rel);
  }
  io.out(
    green(`Created a Stopalava project "${name}" in ${pdir}${template ? ` from the ${opts.template} template` : ''}`),
  );
  for (const c of created) io.out(dim(`  + ${c}`));
  io.out('');
  io.out(bold('Next steps'));
  io.out(
    `  1. ${bold('stopalava start')}  ${dim(`(needs Docker, or DATABASE_URL in ${DIR}/.env)`)}: the API, Studio and your migrations`,
  );
  if (framework) io.out(`  2. ${framework.next}`);
  else io.out(`  2. Connect your app: Studio → Connect shows the code for your framework`);
  io.out(
    `  3. Change the schema with ${bold('stopalava migration new <description>')}, or in Studio then ${bold('stopalava migration pull')}`,
  );
  io.out(
    `  4. Deploy: ${bold('stopalava link --url <server>')}, then ${bold('stopalava migration up --remote')} (or ${bold('stopalava ci github')})`,
  );
}

// ---------------------------------------------------------------------------- docker

function docker(args: string[]): Promise<{ code: number; out: string; err: string }> {
  return new Promise((resolve) => {
    const c = spawn('docker', args, { stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    let err = '';
    c.stdout.on('data', (d) => (out += d));
    c.stderr.on('data', (d) => (err += d));
    c.on('error', (e) => resolve({ code: 127, out: '', err: e.message }));
    c.on('close', (code) => resolve({ code: code ?? 1, out: out.trim(), err: err.trim() }));
  });
}

async function containerState(name: string): Promise<'running' | 'stopped' | 'missing'> {
  const r = await docker(['inspect', '-f', '{{.State.Running}}', name]);
  if (r.code !== 0) return 'missing';
  return r.out === 'true' ? 'running' : 'stopped';
}

async function waitForDatabase(url: string, seconds = 60) {
  const end = Date.now() + seconds * 1000;
  let last = '';
  while (Date.now() < end) {
    const c = new pg.Client({ connectionString: url, connectionTimeoutMillis: 2000 });
    try {
      await c.connect();
      await c.query('SELECT 1');
      await c.end();
      return;
    } catch (e) {
      last = (e as Error).message;
      await c.end().catch(() => {});
      await new Promise((r) => setTimeout(r, 500));
    }
  }
  throw new CliError(`The database did not become ready: ${last}`);
}

/** Make sure the local database runs; returns its URL and whether it was just created. */
export async function ensureDatabase(p: Project, io: Io): Promise<{ url: string; created: boolean }> {
  const { url, managed } = localDatabaseUrl(p);
  if (!managed) {
    await waitForDatabase(url, 10);
    return { url, created: false };
  }
  const { container, volume } = dockerNames(p);
  const state = await containerState(container);
  if (state === 'missing') {
    const check = await docker(['version', '--format', '{{.Server.Version}}']);
    if (check.code !== 0)
      throw new CliError(
        'Docker is not available, so the local database cannot start.',
        `Start Docker, or put DATABASE_URL (your own PostgreSQL) in ${DIR}/.env.`,
      );
    io.out(dim(`Starting PostgreSQL (${p.config.db.image}) in Docker…`));
    const r = await docker([
      'run',
      '-d',
      '--name',
      container,
      '-e',
      `POSTGRES_PASSWORD=${p.env.POSTGRES_PASSWORD}`,
      '-e',
      'POSTGRES_DB=stopalava',
      '-p',
      `127.0.0.1:${p.config.db.port}:5432`,
      '-v',
      `${volume}:/var/lib/postgresql/data`,
      '--label',
      'stopalava.project',
      p.config.db.image,
    ]);
    if (r.code !== 0) throw new CliError(`docker run failed: ${r.err}`);
    await waitForDatabase(url);
    return { url, created: true };
  }
  if (state === 'stopped') {
    const r = await docker(['start', container]);
    if (r.code !== 0) throw new CliError(`docker start failed: ${r.err}`);
  }
  await waitForDatabase(url);
  return { url, created: false };
}

// ---------------------------------------------------------------------------- start

/** The settings the local server runs with: safe local defaults, overridden by stopalava/.env. */
export function serverEnv(p: Project, databaseUrl: string): Record<string, string> {
  const { POSTGRES_PASSWORD: _pw, ...user } = p.env;
  void _pw;
  return {
    NODE_ENV: 'development',
    HOST: '127.0.0.1',
    PORT: String(p.config.api.port),
    API_EXTERNAL_URL: `http://localhost:${p.config.api.port}`,
    SITE_URL: p.config.auth?.site_url ?? 'http://localhost:3000',
    MIGRATIONS_DIR: p.migrationsDir,
    STORAGE_DIR: path.join(p.dataDir, 'storage'),
    BACKUP_DIR: path.join(p.dataDir, 'backups'),
    BACKUP_SCHEDULE: 'off',
    MAIL_TRANSPORT: 'log',
    ...user,
    DATABASE_URL: databaseUrl,
  };
}

async function runSeed(p: Project, url: string, io: Io) {
  if (!existsSync(p.seedFile)) return;
  const sql = await readFile(p.seedFile, 'utf8');
  if (!sql.replace(/--.*$/gm, '').trim()) return;
  const c = new pg.Client({ connectionString: url });
  await c.connect();
  try {
    await c.query(sql);
    io.out(green(`Seeded from ${DIR}/seed.sql`));
  } catch (e) {
    throw new CliError(`seed.sql failed: ${(e as Error).message}`);
  } finally {
    await c.end();
  }
}

export async function start(io: Io, opts: { verbose?: boolean; noWatch?: boolean; stopAfterStart?: boolean }) {
  const p = await findProject();
  const db = await ensureDatabase(p, io);
  const firstBoot = await isFresh(db.url);
  Object.assign(process.env, serverEnv(p, db.url));
  await mkdir(p.dataDir, { recursive: true });
  const { loadConfig } = await import('../config.js');
  const { createServer } = await import('../server.js');
  let server;
  try {
    server = await createServer(loadConfig(), { logger: Boolean(opts.verbose) });
  } catch (e) {
    throw new CliError(`The server could not start: ${(e as Error).message}`);
  }
  await server.app.listen({ port: p.config.api.port, host: '127.0.0.1' });
  if (firstBoot) await runSeed(p, db.url, io);

  const jwt = new Jwt(p.env.STOPALAVA_JWT_SECRET, 3600);
  io.out('');
  io.out(green(bold(`Stopalava is running: ${p.config.name}`)));
  io.out(`  API        ${cyan(`http://localhost:${p.config.api.port}`)}`);
  io.out(`  Studio     ${cyan(`http://localhost:${p.config.api.port}/studio`)}`);
  io.out(`  Database   ${cyan(db.url.replace(/:[^:@/]+@/, ':****@'))}`);
  io.out(`  anon key   ${dim(await jwt.anonKey)}`);
  io.out(`  service    ${dim(await jwt.serviceKey)}`);
  io.out('');

  const target = await resolveTarget(p, false);
  if (existsSync(p.functionsDir)) {
    await deployFunctions(io, target, p, []).catch((e) => io.err(yellow((e as Error).message)));
  }
  let watcher: ReturnType<typeof watch> | undefined;
  if (!opts.noWatch && existsSync(p.functionsDir)) {
    const pending = new Map<string, NodeJS.Timeout>();
    watcher = watch(p.functionsDir, { recursive: true }, (_e, file) => {
      const fn = file?.toString().split(path.sep)[0];
      if (!fn) return;
      clearTimeout(pending.get(fn));
      pending.set(
        fn,
        setTimeout(() => {
          pending.delete(fn);
          void deployFunctions(io, target, p, [fn]).catch((e) => io.err(yellow((e as Error).message)));
        }, 200),
      );
    });
    io.out(dim(`Watching ${DIR}/functions: changes deploy automatically. Ctrl-C to stop.`));
  }

  const stop = async () => {
    watcher?.close();
    await server.close();
  };
  if (opts.stopAfterStart) return stop;
  await new Promise<void>((resolve) => {
    const done = () => {
      io.out(dim('\nStopping… (the database keeps running: `stopalava stop` stops it)'));
      void stop().then(resolve);
    };
    process.once('SIGINT', done);
    process.once('SIGTERM', done);
  });
  return stop;
}

async function isFresh(url: string): Promise<boolean> {
  const c = new pg.Client({ connectionString: url });
  await c.connect();
  try {
    return (await c.query(`SELECT to_regclass('stopalava.schema_migrations') IS NULL AS fresh`)).rows[0].fresh;
  } finally {
    await c.end();
  }
}

// ---------------------------------------------------------------------------- stop and status

export async function stopStack(io: Io, opts: { deleteData?: boolean }) {
  const p = await findProject();
  const { managed } = localDatabaseUrl(p);
  if (!managed) {
    io.out(`The database is your own (DATABASE_URL); nothing to stop.`);
    return;
  }
  const { container, volume } = dockerNames(p);
  if ((await containerState(container)) === 'missing') {
    io.out('The local database is not running.');
  } else {
    await docker(['stop', container]);
    io.out(green('Stopped the local database.'));
    if (opts.deleteData) {
      await docker(['rm', container]);
      await docker(['volume', 'rm', volume]);
      io.out(yellow('Deleted the local database and its data.'));
    }
  }
}

export async function status(io: Io) {
  const p = await findProject();
  const { url, managed } = localDatabaseUrl(p);
  const dbState = managed ? await containerState(dockerNames(p).container) : 'own database';
  let api = 'stopped';
  try {
    const r = await fetch(`${localApiUrl(p)}/health`, { signal: AbortSignal.timeout(2000) });
    api = r.ok ? `running (${((await r.json()) as { version?: string }).version ?? ''})` : `HTTP ${r.status}`;
  } catch {
    /* not running */
  }
  io.out(`${bold('Project')}   ${p.config.name}  ${dim(p.root)}`);
  io.out(`${bold('Database')}  ${dbState}  ${dim(url.replace(/:[^:@/]+@/, ':****@'))}`);
  io.out(`${bold('API')}       ${api}  ${dim(localApiUrl(p))}`);
}

// ---------------------------------------------------------------------------- db

function isLocalUrl(url: string) {
  const h = new URL(url).hostname;
  return h === 'localhost' || h === '127.0.0.1' || h === '::1' || h === '[::1]';
}

/** Recreate the local database, apply every migration and load seed.sql. Local only. */
export async function dbReset(io: Io, opts: { force?: boolean }) {
  const p = await findProject();
  const { url } = localDatabaseUrl(p);
  if (!isLocalUrl(url) && !opts.force)
    throw new CliError(
      `Refusing to reset ${new URL(url).hostname}: db reset only works on a database on this machine.`,
      'Use --force if you are sure.',
    );
  try {
    const r = await fetch(`${localApiUrl(p)}/health`, { signal: AbortSignal.timeout(1000) });
    if (r.ok)
      throw new CliError(
        'The local stack is running.',
        'Stop it (Ctrl-C), run `stopalava db reset`, then start it again.',
      );
  } catch (e) {
    if (e instanceof CliError) throw e;
  }
  await ensureDatabase(p, io);
  const u = new URL(url);
  const name = decodeURIComponent(u.pathname.slice(1));
  if (!/^[A-Za-z0-9_]+$/.test(name)) throw new CliError(`Unsupported database name ${name}`);
  u.pathname = '/postgres';
  const admin = new pg.Client({ connectionString: u.toString() });
  await admin.connect();
  try {
    await admin.query(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`);
    await admin.query(`CREATE DATABASE "${name}"`);
  } finally {
    await admin.end();
  }
  const pool = new pg.Pool({ connectionString: url, max: 2 });
  try {
    const sets: Parameters<typeof applyMigrations>[1] = [
      { source: 'core', files: await listMigrations(coreMigrationsDir()) },
    ];
    if (existsSync(p.migrationsDir)) sets.push({ source: 'app', files: await listMigrations(p.migrationsDir) });
    const r = await applyMigrations(pool, sets);
    io.out(green(`Recreated ${name} and applied ${r.applied.filter((a) => a.source === 'app').length} migrations`));
  } finally {
    await pool.end();
  }
  await runSeed(p, url, io);
}

export async function dbSeed(io: Io) {
  const p = await findProject();
  const { url } = localDatabaseUrl(p);
  await runSeed(p, url, io);
}

export async function dbUrl(io: Io) {
  const p = await findProject();
  io.out(localDatabaseUrl(p).url);
}
