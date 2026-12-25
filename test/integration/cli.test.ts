import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdtemp, mkdir, readFile, rm, writeFile, appendFile } from 'node:fs/promises';
import { createServer as netServer } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import pg from 'pg';
import { main } from '../../src/cli/index.js';
import { start } from '../../src/cli/local.js';
import type { Io } from '../../src/cli/out.js';

/**
 * The CLI against a real PostgreSQL (DATABASE_URL mode, so no Docker is needed): init, start with
 * function hot-deploy, migrations (dry run, drift), secrets, linking with a scoped token, reset.
 */
const ADMIN_URL = process.env.TEST_ADMIN_DATABASE_URL ?? 'postgres://postgres@127.0.0.1:5432/postgres';
const DB = 'bauta_test_cli';
const cwd = process.cwd();
let dir: string;
let port: number;
let stopStack: (() => Promise<void>) | undefined;
const savedEnv = { ...process.env };

function capture(): Io & { lines: string[]; text: () => string } {
  const lines: string[] = [];
  return {
    lines,
    out: (l) => lines.push(l),
    err: (l) => lines.push(l),
    text: () => lines.join('\n').replace(/\x1b\[\d+m/g, ''),
  };
}

async function run(...args: string[]) {
  const io = capture();
  const code = await main(args, io);
  return { code, text: io.text() };
}

const mkdirP = (d: string) => mkdir(d, { recursive: true });

async function admin(sql: string) {
  const c = new pg.Client({ connectionString: ADMIN_URL });
  await c.connect();
  try {
    return await c.query(sql);
  } finally {
    await c.end();
  }
}

const freePort = () =>
  new Promise<number>((resolve) => {
    const s = netServer().listen(0, '127.0.0.1', () => {
      const p = (s.address() as { port: number }).port;
      s.close(() => resolve(p));
    });
  });

async function until(what: string, fn: () => Promise<boolean>, ms = 10_000) {
  const end = Date.now() + ms;
  while (!(await fn())) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 100));
  }
}

before(async () => {
  dir = await mkdtemp(path.join(tmpdir(), 'bauta-cli-'));
  process.env.BAUTA_CONFIG_DIR = path.join(dir, '.config');
  await admin(`DROP DATABASE IF EXISTS ${DB} WITH (FORCE)`);
  await admin(`CREATE DATABASE ${DB}`);
  port = await freePort();
  process.chdir(dir);
});

after(async () => {
  await stopStack?.();
  process.chdir(cwd);
  for (const k of Object.keys(process.env)) if (!(k in savedEnv)) delete process.env[k];
  Object.assign(process.env, savedEnv);
  await admin(`DROP DATABASE IF EXISTS ${DB} WITH (FORCE)`);
  await rm(dir, { recursive: true, force: true });
});

test('help, version and unknown commands', async () => {
  assert.match((await run('help')).text, /migration diff/);
  assert.equal((await run('nope')).code, 2);
  assert.equal((await run('migration', 'list')).code, 1, 'outside a project');
  assert.match((await run('migration', 'list')).text, /bauta init/);
  // --version and -v, as with most tools; after a command --version keeps its own meaning.
  for (const flag of ['--version', '-v']) {
    const v = await run(flag);
    assert.equal(v.code, 0, v.text);
    assert.match(v.text, /^\d+\.\d+\.\d+/);
  }
});

test('init creates the project; a second init refuses, --force adds only what is missing', async () => {
  const r = await run('init', '.', '--name', 'Demo App');
  assert.equal(r.code, 0, r.text);
  for (const f of [
    'config.json',
    'migrations/0001_create_todos.sql',
    'seed.sql',
    'functions/hello/index.ts',
    '.env',
    '.gitignore',
  ])
    assert.ok(existsSync(path.join(dir, 'bauta', f)), f);
  const cfg = JSON.parse(await readFile('bauta/config.json', 'utf8'));
  assert.equal(cfg.name, 'demo-app');
  const env = await readFile('bauta/.env', 'utf8');
  assert.match(env, /^BAUTA_JWT_SECRET=[\w-]{64}$/m);
  assert.match(await readFile('bauta/.gitignore', 'utf8'), /\.env/);
  assert.equal((await run('init')).code, 1);
  await rm('bauta/seed.sql');
  assert.equal((await run('init', '--force')).code, 0);
  assert.ok(existsSync('bauta/seed.sql'));
  assert.equal(await readFile('bauta/.env', 'utf8'), env, 'existing files are kept');

  // Use the test PostgreSQL instead of Docker, on a free port.
  const url = new URL(ADMIN_URL);
  url.pathname = `/${DB}`;
  await appendFile('bauta/.env', `DATABASE_URL=${url}\nSENTINEL_STORE=memory\n`);
  cfg.api.port = port;
  await writeFile('bauta/config.json', JSON.stringify(cfg));
  await writeFile(
    'bauta/seed.sql',
    `INSERT INTO auth.users (id, email) VALUES ('00000000-0000-0000-0000-00000000000a', 'dev@example.com');\n     INSERT INTO public.todos (user_id, title) VALUES ('00000000-0000-0000-0000-00000000000a', 'Seeded todo');\n`,
  );
});

test('start: migrations, seed, functions deployed and redeployed on change', async () => {
  const io = capture();
  stopStack = await start(io, { stopAfterStart: true });
  assert.match(io.text(), /Bauta is running: demo-app/);
  assert.match(io.text(), /deployed hello/);
  assert.match(io.text(), /Seeded/);
  assert.equal((await admin(`SELECT 1`)).rowCount, 1);
  const c = new pg.Client({ connectionString: process.env.DATABASE_URL });
  await c.connect();
  try {
    assert.equal((await c.query(`SELECT title FROM public.todos`)).rows[0].title, 'Seeded todo');
    assert.equal((await c.query(`SELECT to_regclass('public.todos') IS NOT NULL AS ok`)).rows[0].ok, true);
  } finally {
    await c.end();
  }
  const hi = await run('functions', 'invoke', 'hello', '--data', '{"name":"Ada"}');
  assert.equal(hi.code, 0, hi.text);
  assert.match(hi.text, /Hello, Ada!/);

  // Edit the function: it is redeployed automatically.
  await writeFile('bauta/functions/hello/index.ts', `Deno.serve(() => Response.json({ message: 'edited' }));\n`);
  await until('the edited function', async () => /edited/.test((await run('functions', 'invoke', 'hello')).text));
  const list = await run('functions', 'list');
  assert.match(list.text, /hello\s+v2\s+deployed/);
});

test('migrations: new, list, dry run (rolled back), up, and protection of applied files', async () => {
  assert.equal((await run('migration', 'new', 'Add priority to todos')).code, 0);
  const file = 'bauta/migrations/0002_add_priority_to_todos.sql';
  assert.ok(existsSync(file));
  await appendFile(file, `ALTER TABLE public.todos ADD COLUMN priority int NOT NULL DEFAULT 0;\n`);
  assert.match((await run('migration', 'list')).text, /0002_add_priority_to_todos\.sql\s+pending/);

  const dry = await run('migration', 'up', '--dry-run');
  assert.equal(dry.code, 0, dry.text);
  assert.match(dry.text, /apply cleanly.*\n\s+0002_add_priority_to_todos\.sql/);
  const col = `SELECT count(*)::int AS n FROM information_schema.columns WHERE table_name = 'todos' AND column_name = 'priority'`;
  const c = new pg.Client({ connectionString: process.env.DATABASE_URL });
  await c.connect();
  try {
    assert.equal((await c.query(col)).rows[0].n, 0, 'a dry run changes nothing');
    const up = await run('migration', 'up');
    assert.match(up.text, /applied 0002_add_priority_to_todos\.sql/);
    assert.equal((await c.query(col)).rows[0].n, 1);
    assert.match((await run('migration', 'list')).text, /Up to date/);

    // A broken migration is reported with its line, and changes nothing.
    await writeFile('bauta/migrations/0003_broken.sql', `CREATE TABLE public.ok_table (id int);\nSELEC nonsense;\n`);
    const bad = await run('migration', 'validate');
    assert.equal(bad.code, 1);
    assert.match(bad.text, /0003_broken\.sql failed at line 2/);
    assert.equal((await c.query(`SELECT to_regclass('public.ok_table') IS NULL AS gone`)).rows[0].gone, true);
    await rm('bauta/migrations/0003_broken.sql');

    // The API contract gate (M6.1): a migration that breaks API clients fails validate, and says why.
    await writeFile(
      'bauta/migrations/0003_rename_title.sql',
      `ALTER TABLE public.todos RENAME COLUMN title TO heading;\n`,
    );
    const gate = await run('migration', 'validate');
    assert.equal(gate.code, 1, gate.text);
    assert.match(gate.text, /API impact: \d+ breaking/);
    assert.match(gate.text, /todos\.title: Column removed/);
    assert.match(gate.text, /todos\.heading: New column/);
    assert.match(gate.text, /--allow-breaking/);
    const allowed = await run('migration', 'validate', '--allow-breaking');
    assert.equal(allowed.code, 0, allowed.text);
    // Additions only: validate passes and lists them.
    await writeFile('bauta/migrations/0003_rename_title.sql', `ALTER TABLE public.todos ADD COLUMN notes_md text;\n`);
    const ok = await run('migration', 'validate');
    assert.equal(ok.code, 0, ok.text);
    assert.match(ok.text, /API impact: 0 breaking, 0 changing generated types, 1 added/);
    assert.equal(
      (await c.query(`SELECT count(*)::int AS n FROM information_schema.columns WHERE column_name = 'notes_md'`))
        .rows[0].n,
      0,
    );
    await rm('bauta/migrations/0003_rename_title.sql');

    // Editing an applied migration is refused.
    await appendFile(file, `-- edited later\n`);
    const changed = await run('migration', 'list');
    assert.equal(changed.code, 1);
    assert.match(changed.text, /modified after it was applied/);
    assert.match((await run('migration', 'up')).text, /409/);
    await writeFile(file, (await readFile(file, 'utf8')).replace('-- edited later\n', ''));
  } finally {
    await c.end();
  }
});

test('migration diff finds changes made outside migrations', async () => {
  assert.match((await run('migration', 'diff')).text, /No drift/);
  const c = new pg.Client({ connectionString: process.env.DATABASE_URL });
  await c.connect();
  await c.query(`ALTER TABLE public.todos ADD COLUMN notes text; CREATE INDEX todos_title_idx ON public.todos (title)`);
  await c.end();
  const d = await run('migration', 'diff');
  assert.equal(d.code, 1);
  assert.match(d.text, /\+ column public\.todos\.notes text/);
  assert.match(d.text, /\+ index CREATE INDEX todos_title_idx/);
  assert.doesNotMatch(d.text, /In your migrations but not/, 'everything in the migrations is applied');
});

test('migration drift, pull (recorded as applied), down and schema export', async () => {
  // The changes made outside migrations by the previous test, as rated changes.
  const d = await run('migration', 'drift');
  assert.equal(d.code, 1);
  assert.match(d.text, /add column.*public\.todos\.notes/);
  assert.match(d.text, /create index.*todos_title_idx/);

  const pulled = await run('migration', 'pull', 'Capture notes');
  assert.equal(pulled.code, 0, pulled.text);
  const name = 'bauta/migrations/0003_capture_notes.sql';
  assert.match(await readFile(name, 'utf8'), /ADD COLUMN "notes" text/);
  assert.match(await readFile(name.replace(/\.sql$/, '.down.sql'), 'utf8'), /DROP COLUMN "notes"/);
  assert.match(pulled.text, /Recorded 0003_capture_notes\.sql as applied/);
  assert.match((await run('migration', 'list')).text, /Up to date/);
  assert.match((await run('migration', 'diff')).text, /No drift/);
  assert.match((await run('migration', 'pull', 'again')).text, /Nothing to pull/);

  assert.match((await run('migration', 'down')).text, /--yes/);
  const down = await run('migration', 'down', '--yes');
  assert.equal(down.code, 0, down.text);
  assert.match(down.text, /rolled back 0003_capture_notes\.sql/);
  const c = new pg.Client({ connectionString: process.env.DATABASE_URL });
  await c.connect();
  const cols = await c.query(
    `SELECT 1 FROM information_schema.columns WHERE table_name = 'todos' AND column_name = 'notes'`,
  );
  await c.end();
  assert.equal(cols.rowCount, 0, 'the down migration ran');
  await rm(name);
  await rm(name.replace(/\.sql$/, '.down.sql'));
  assert.match((await run('migration', 'list')).text, /Up to date/);

  const mmd = await run('schema', 'export', '--format', 'mermaid');
  assert.equal(mmd.code, 0, mmd.text);
  assert.match(mmd.text, /erDiagram/);
  assert.match(mmd.text, /todos \{/);
});

test('users and auth: create, list, link, ban, unban, delete; auth status', async () => {
  const created = await run(
    'users',
    'create',
    'cli-user@example.com',
    '--password',
    'Correct-Horse-9-Battery',
    '--confirm',
  );
  assert.equal(created.code, 0, created.text);
  assert.match(created.text, /created cli-user@example\.com/);
  const list = await run('users', 'list');
  assert.match(list.text, /cli-user@example\.com.*active/);
  const json = JSON.parse((await run('users', 'list', 'cli-user', '--json')).text);
  assert.equal(json.length, 1);
  const link = await run('users', 'link', 'cli-user@example.com', '--type', 'recovery');
  assert.match(link.text, /\/auth\/v1\/verify\?token=.*type=recovery/);
  assert.match(
    (await run('users', 'ban', 'cli-user@example.com', '--hours', '2')).text,
    /banned cli-user@example\.com for 2 h/,
  );
  assert.match((await run('users', 'list')).text, /cli-user@example\.com.*banned/);
  assert.match((await run('users', 'unban', json[0].id)).text, /unbanned/);
  assert.match((await run('users', 'delete', 'cli-user@example.com')).text, /--yes/);
  assert.match((await run('users', 'delete', 'cli-user@example.com', '--yes')).text, /deleted cli-user@example\.com/);
  assert.equal((await run('users', 'ban', 'nobody@example.com')).code, 1);
  const auth = await run('auth', 'status');
  assert.equal(auth.code, 0, auth.text);
  assert.match(auth.text, /E-mail and password/);
  assert.match(auth.text, /users \(\d+ new this week\)/);
});

test('secrets: set, list, unset', async () => {
  assert.equal((await run('secrets', 'set', 'STRIPE_KEY=sk_test_1', 'OTHER=x')).code, 0);
  const l = await run('secrets', 'list');
  assert.match(l.text, /STRIPE_KEY/);
  assert.doesNotMatch(l.text, /sk_test_1/, 'values are never shown');
  assert.equal((await run('secrets', 'unset', 'OTHER')).code, 0);
  assert.doesNotMatch((await run('secrets', 'list')).text, /OTHER/);
});

test('storage commands: buckets, upload (resumable for large files), list, download, remove', async () => {
  assert.equal((await run('storage', 'bucket', 'create', 'assets', '--public')).code, 0);
  assert.match((await run('storage', 'buckets')).text, /assets\s+public/);
  await writeFile('small.txt', 'small file');
  await writeFile('large.bin', Buffer.alloc(9 * 1024 * 1024, 3));
  await mkdirP('site/css');
  await writeFile('site/index.html', '<h1>hi</h1>');
  await writeFile('site/css/app.css', 'body{}');
  let r = await run('storage', 'cp', 'small.txt', 'ss:///assets/docs/');
  assert.equal(r.code, 0, r.text);
  r = await run('storage', 'cp', 'large.bin', 'ss:///assets/big/large.bin');
  assert.equal(r.code, 0, r.text);
  assert.match(r.text, /100%/, 'sent with a resumable upload');
  r = await run('storage', 'cp', '-r', 'site', 'ss:///assets/web');
  assert.match(r.text, /2 files uploaded/);
  assert.equal(
    (await run('storage', 'cp', 'small.txt', 'ss:///assets/docs/small.txt')).code,
    1,
    'exists: needs --upsert',
  );
  assert.equal((await run('storage', 'cp', 'small.txt', 'ss:///assets/docs/small.txt', '--upsert')).code, 0);

  r = await run('storage', 'ls', 'ss:///assets');
  assert.match(r.text, /big\//);
  assert.match(r.text, /web\//);
  r = await run('storage', 'ls', 'ss:///assets/web', '-r');
  assert.match(r.text, /web\/css\/app\.css/);

  await run('storage', 'cp', 'ss:///assets/big/large.bin', 'back.bin');
  assert.equal((await readFile('back.bin')).length, 9 * 1024 * 1024);
  await run('storage', 'cp', '-r', 'ss:///assets/web', 'web-copy');
  assert.equal(await readFile('web-copy/css/app.css', 'utf8'), 'body{}');

  r = await run('storage', 'rm', 'ss:///assets/docs/small.txt', 'ss:///assets/nope.txt');
  assert.match(r.text, /deleted ss:\/\/\/assets\/docs\/small\.txt/);
  assert.match(r.text, /not deleted .*nope\.txt/);
});

test('link to a project with a scoped token; --remote commands; insufficient permissions explained', async () => {
  // A token as an admin would create in Studio → Access.
  const keys = await run('keys');
  const service = /BAUTA_SERVICE_ROLE_KEY=(\S+)/.exec(keys.text)![1];
  const url = `http://127.0.0.1:${port}`;
  const mk = async (scopes: string[]) =>
    (
      (await (
        await fetch(`${url}/admin/v1/tokens`, {
          method: 'POST',
          headers: { apikey: service, 'content-type': 'application/json' },
          body: JSON.stringify({ name: `ci-${scopes.length}`, scopes }),
        })
      ).json()) as { token: string }
    ).token;
  const readOnly = await mk(['project:read']);
  const r = await run('link', '--url', url, '--token', readOnly);
  assert.equal(r.code, 0, r.text);
  assert.match(r.text, /Linked to/);
  assert.ok(!(await readFile('bauta/.link.json', 'utf8')).includes('stp_pat_'), 'no token in the repository');
  const creds = await readFile(path.join(dir, '.config', 'credentials.json'), 'utf8');
  assert.ok(creds.includes(readOnly));

  assert.match((await run('whoami', '--remote')).text, /token:ci-1/);
  assert.match((await run('migration', 'list', '--remote')).text, /Up to date/);
  const denied = await run('migration', 'up', '--remote');
  assert.equal(denied.code, 1);
  // Applying migrations runs as the database owner (M1.13, D-4).
  assert.match(denied.text, /sql:owner/);
  assert.match(denied.text, /Studio → Access/);

  const deployer = await mk(['functions:read', 'functions:write', 'project:read']);
  process.env.BAUTA_TOKEN = deployer; // CI style: the env var wins over the stored token
  const dep = await run('functions', 'deploy', 'hello', '--remote');
  assert.equal(dep.code, 0, dep.text);
  assert.match(dep.text, /deployed hello v3 → remote/);
  delete process.env.BAUTA_TOKEN;
  assert.equal((await run('unlink')).code, 0);
  assert.equal((await run('whoami', '--remote')).code, 1);
});

test('types', async () => {
  const t = await run('types');
  assert.equal(t.code, 0);
  assert.match(t.text, /todos/);
  const py = await run('types', '--lang', 'python');
  assert.equal(py.code, 0);
  assert.match(py.text, /class Todos\(TypedDict\)|Todos = TypedDict/);
  const bad = await run('types', '--lang', 'cobol');
  assert.notEqual(bad.code, 0);
  assert.match(bad.text, /lang must be one of/);
});

test(
  'branches: create, change, diff, merge into a migration file, delete',
  { skip: !process.env.PG_BIN_DIR && 'PG_BIN_DIR not set' },
  async () => {
    const created = await run('branch', 'create', 'cli-feature', '--hours', '2');
    assert.equal(created.code, 0, created.text);
    assert.match(created.text, /branch cli-feature created \(schema only\)/);
    const u = new URL(process.env.DATABASE_URL!);
    u.pathname = `${u.pathname}_branch_cli_feature`;
    const c = new pg.Client({ connectionString: u.toString() });
    await c.connect();
    await c.query(`ALTER TABLE public.todos ADD COLUMN due date`);
    await c.end();
    const diff = await run('branch', 'diff', 'cli-feature');
    assert.match(diff.text, /add column public\.todos\.due/);
    const merged = await run('branch', 'merge', 'cli-feature', 'add due dates');
    assert.equal(merged.code, 0, merged.text);
    assert.match(merged.text, /merged cli-feature into main as 0003_add_due_dates\.sql/);
    assert.match(await readFile('bauta/migrations/0003_add_due_dates.sql', 'utf8'), /ADD COLUMN "due" date/);
    assert.match((await run('migration', 'list')).text, /Up to date/);
    assert.match((await run('branch', 'list')).text, /merged as 0003_add_due_dates\.sql/);
    assert.match((await run('branch', 'delete', 'cli-feature')).text, /--yes/);
    assert.match((await run('branch', 'delete', 'cli-feature', '--yes')).text, /deleted cli-feature/);
    // Undo for the tests that follow (db reset expects the original migrations).
    assert.equal((await run('migration', 'down', '--yes')).code, 0);
    await rm('bauta/migrations/0003_add_due_dates.sql');
    await rm('bauta/migrations/0003_add_due_dates.down.sql');
  },
);

test('a Supabase project’s supabase/migrations folder applies as it is (--dir)', async () => {
  // Supabase CLI names: a UTC timestamp, then the description. Its usual idioms: auth.uid() in
  // RLS policies, grants to anon and authenticated, the supabase_realtime publication.
  await mkdirP('supabase/migrations');
  await writeFile(
    'supabase/migrations/20240101120000_create_notes.sql',
    `create table public.notes (
  id bigint generated by default as identity primary key,
  owner uuid not null default auth.uid() references auth.users (id) on delete cascade,
  body text not null,
  created_at timestamptz not null default now()
);
alter table public.notes enable row level security;
create policy "own notes" on public.notes for all to authenticated
  using ((select auth.uid()) = owner) with check ((select auth.uid()) = owner);
grant select, insert, update, delete on public.notes to authenticated;
`,
  );
  await writeFile(
    'supabase/migrations/20240102093000_notes_realtime.sql',
    `alter publication supabase_realtime add table public.notes;\n`,
  );
  const dry = await run('migration', 'up', '--dry-run', '--dir', 'supabase/migrations');
  assert.equal(dry.code, 0, dry.text);
  assert.match(dry.text, /20240101120000_create_notes\.sql/);
  const up = await run('migration', 'up', '--dir', 'supabase/migrations');
  assert.equal(up.code, 0, up.text);
  assert.match(up.text, /applied 20240101120000_create_notes\.sql/);
  assert.match(up.text, /applied 20240102093000_notes_realtime\.sql/);
  // The list reads the same folder: both applied; this project's earlier bauta/migrations show as
  // applied but not in the folder, and the message names the folder that was read.
  const list = (await run('migration', 'list', '--dir', 'supabase/migrations')).text;
  assert.match(list, /20240101120000_create_notes\.sql\s+applied/);
  assert.match(list, /20240102093000_notes_realtime\.sql\s+applied/);
  assert.match(list, /the database and supabase\/migrations disagree/);
  const c = new pg.Client({ connectionString: process.env.DATABASE_URL });
  await c.connect();
  try {
    const r = await c.query(
      `SELECT (SELECT relrowsecurity FROM pg_class WHERE oid = 'public.notes'::regclass) AS rls,
              EXISTS (SELECT 1 FROM pg_publication_tables WHERE pubname = 'supabase_realtime' AND tablename = 'notes') AS published`,
    );
    assert.deepEqual(r.rows[0], { rls: true, published: true });
  } finally {
    await c.end();
  }
  const missing = await run('migration', 'up', '--dir', 'nowhere/migrations');
  assert.equal(missing.code, 1);
  assert.match(missing.text, /No folder nowhere\/migrations/);
});

test('db reset refuses while the stack runs; then recreates, migrates and seeds', async () => {
  const busy = await run('db', 'reset');
  assert.equal(busy.code, 1);
  assert.match(busy.text, /running/);
  await stopStack!();
  stopStack = undefined;
  const r = await run('db', 'reset');
  assert.equal(r.code, 0, r.text);
  assert.match(r.text, /applied 2 migrations/);
  assert.match(r.text, /Seeded/);
  const c = new pg.Client({ connectionString: process.env.DATABASE_URL });
  await c.connect();
  try {
    assert.equal((await c.query(`SELECT count(*)::int AS n FROM public.todos`)).rows[0].n, 1, 'seeded again');
    assert.equal(
      (
        await c.query(
          `SELECT count(*)::int AS n FROM information_schema.columns WHERE table_name = 'todos' AND column_name = 'notes'`,
        )
      ).rows[0].n,
      0,
      'changes made outside migrations are gone',
    );
  } finally {
    await c.end();
  }
});
