// Installs the packed npm packages into a fresh project, as a user would, and checks they work:
// @stopalava/client from ESM, CommonJS and TypeScript (node16 and bundler resolution), and the
// `stopalava` package's CLI. Run: node scripts/check-packages.mjs
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';

const root = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
const tsc = createRequire(import.meta.url).resolve('typescript/bin/tsc');
const work = mkdtempSync(path.join(tmpdir(), 'stopalava-pack-'));
const run = (cmd, args, cwd) => execFileSync(cmd, args, { cwd, stdio: ['ignore', 'pipe', 'inherit'] }).toString();
const step = (msg) => console.log(`\n▶ ${msg}`);
const npm = process.platform === 'win32' ? 'npm.cmd' : 'npm';

try {
  step('pack');
  const clientTgz = path.join(
    work,
    run(npm, ['pack', '--silent', '--pack-destination', work], path.join(root, 'packages/client'))
      .trim()
      .split('\n')
      .pop(),
  );
  const mainTgz = path.join(
    work,
    run(npm, ['pack', '--silent', '--pack-destination', work], root).trim().split('\n').pop(),
  );

  const app = path.join(work, 'app');
  run('mkdir', ['-p', app], work);
  writeFileSync(path.join(app, 'package.json'), JSON.stringify({ name: 'consumer', private: true, type: 'module' }));
  step('install the packed packages');
  run(npm, ['install', '--no-audit', '--no-fund', '--loglevel=error', clientTgz, mainTgz], app);

  step('@stopalava/client: ES module');
  writeFileSync(
    path.join(app, 'esm.mjs'),
    `import { createClient } from '@stopalava/client';
     const c = createClient('http://localhost:54321', 'anon');
     if (typeof c.from !== 'function' || typeof c.auth.signInWithPassword !== 'function') throw new Error('bad client');
     console.log('esm ok');`,
  );
  console.log(run('node', ['esm.mjs'], app).trim());

  step('@stopalava/client: CommonJS');
  writeFileSync(
    path.join(app, 'cjs.cjs'),
    `const { createClient } = require('@stopalava/client');
     const c = createClient('http://localhost:54321', 'anon');
     if (typeof c.storage.from !== 'function') throw new Error('bad client');
     console.log('cjs ok');`,
  );
  console.log(run('node', ['cjs.cjs'], app).trim());

  for (const resolution of ['node16', 'bundler']) {
    step(`@stopalava/client: TypeScript (${resolution})`);
    writeFileSync(
      path.join(app, 'check.ts'),
      `import { createClient } from '@stopalava/client';
       type Database = { public: { Tables: { todos: { Row: { id: number; title: string }; Insert: { title: string }; Update: { title?: string } } }; Views: {}; Functions: {} } };
       const c = createClient<Database>('http://localhost:54321', 'anon');
       export async function f() {
         const { data } = await c.from('todos').select('id, title');
         const t: string | undefined = data?.[0]?.title;
         return t;
       }`,
    );
    writeFileSync(
      path.join(app, 'tsconfig.json'),
      JSON.stringify({
        compilerOptions: {
          strict: true,
          noEmit: true,
          target: 'ES2022',
          lib: ['ES2022', 'DOM'],
          module: resolution === 'node16' ? 'Node16' : 'ESNext',
          moduleResolution: resolution === 'node16' ? 'Node16' : 'Bundler',
        },
        files: ['check.ts'],
      }),
    );
    run('node', [tsc, '-p', 'tsconfig.json'], app);
    console.log('types ok');
  }

  step('stopalava: the CLI from the installed package');
  const bin = path.join(app, 'node_modules', '.bin', 'stopalava');
  console.log(run(bin, ['version'], app).trim());
  run(bin, ['init', '.', '--name', 'packcheck'], app);
  if (!existsSync(path.join(app, 'stopalava', 'migrations', '0001_create_todos.sql')))
    throw new Error('init did not create the project');
  for (const f of ['migrations', 'rules', 'runtime', 'studio/index.html', 'dist/server.js'])
    if (!existsSync(path.join(app, 'node_modules', 'stopalava', f)))
      throw new Error(`stopalava package is missing ${f}`);
  console.log('cli ok');
  console.log('\n✓ packages work as installed');
} finally {
  rmSync(work, { recursive: true, force: true });
}
