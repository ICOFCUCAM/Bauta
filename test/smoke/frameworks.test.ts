import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFile, execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { promisify } from 'node:util';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer as createHttp } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { chromium, type Browser } from 'playwright';
import type { Server } from '../../src/server.js';
import { freshServer } from '../integration/helpers.js';
// @ts-expect-error Studio module (plain JS, no declarations)
import * as connect from '../../studio/app/pages/connect.js';

/**
 * Framework smoke apps (M5.2): for each framework family, a minimal app made of the files Studio's
 * Connect page gives for it, with the client installed the way the page says (from this checkout),
 * built with the framework's own tools, then run against a test server: the page must show the
 * rows. One test per framework; SMOKE_FRAMEWORKS=next,vue runs a subset (CI runs one per job).
 */
const run = promisify(execFile);
const ROOT = path.resolve(import.meta.dirname, '../..');
const REPO = 'https://github.com/ICOFCUCAM/Bauta';
type Target = { install: string; code: string; env: (u: string, k: string) => string; envFile: string };
const T = connect.TARGETS as Record<string, Target>;
const JS_INSTALL = connect.JS_INSTALL as string;
const ONLY = process.env.SMOKE_FRAMEWORKS?.split(',').filter(Boolean);
const wanted = (name: string) => !ONLY || ONLY.includes(name);
const online = (() => {
  try {
    execFileSync('npm', ['ping'], { stdio: 'ignore', timeout: 30_000 });
    return true;
  } catch {
    return false;
  }
})();
const skip = (name: string) => (!online ? 'the npm registry is not reachable' : !wanted(name) && 'not selected');

let s: Server;
let apiUrl: string;
let anonKey: string;
let work: string;
let tarball: string;
let browser: Browser | undefined;
const children: ChildProcess[] = [];

async function sh(cmd: string, cwd: string, env: Record<string, string> = {}, timeout = 600_000) {
  try {
    return (
      await run('bash', ['-c', cmd], {
        cwd,
        env: { ...process.env, npm_config_audit: 'false', npm_config_fund: 'false', CI: '1', ...env },
        timeout,
        maxBuffer: 64 * 1024 * 1024,
      })
    ).stdout;
  } catch (e) {
    const x = e as { stdout?: string; stderr?: string; message: string };
    throw new Error(`${cmd}\n${x.message}\n${(x.stdout ?? '').slice(-4000)}\n${(x.stderr ?? '').slice(-4000)}`);
  }
}

/**
 * The files in a Connect snippet: each starts with a comment naming its path (`// src/x.ts`,
 * `<!-- src/X.vue -->`, or Astro's `---` then `// src/pages/x.astro`).
 */
export function filesOf(code: string): Record<string, string> {
  const out: Record<string, string> = {};
  let name: string | null = null;
  let buf: string[] = [];
  const flush = () => {
    if (name) out[name] = buf.join('\n').trim() + '\n';
    buf = [];
  };
  const lines = code.split('\n');
  for (let i = 0; i < lines.length; i++) {
    const m = /^(?:\/\/|<!--)\s+([\w./[\]()+@-]+\.(?:tsx?|jsx?|mjs|vue|svelte|astro))(?:\s*-->|:.*)?$/.exec(lines[i]);
    if (m) {
      const astroFence = buf.at(-1) === '---';
      if (astroFence) buf.pop();
      flush();
      name = m[1];
      if (astroFence) buf.push('---');
      continue;
    }
    buf.push(lines[i]);
  }
  flush();
  return out;
}

function write(dir: string, files: Record<string, string>) {
  for (const [f, body] of Object.entries(files)) {
    mkdirSync(path.dirname(path.join(dir, f)), { recursive: true });
    writeFileSync(path.join(dir, f), body);
  }
}

/** A new app folder with Connect's files, its env file, and the client from the packed checkout. */
async function app(
  name: string,
  target: string,
  deps: Record<string, string>,
  extra: Record<string, string>,
  pkg: Record<string, unknown> = {},
) {
  const dir = path.join(work, name);
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    path.join(dir, 'package.json'),
    JSON.stringify({ name: `smoke-${name}`, private: true, type: 'module', ...pkg, dependencies: deps }, null, 2),
  );
  const t = T[target];
  write(dir, { ...filesOf(t.code), ...extra, [t.envFile]: t.env(apiUrl, anonKey) + '\n' });
  await sh(`npm install --no-package-lock && npm install --no-package-lock "${tarball}"`, dir);
  return dir;
}

function start(cmd: string, cwd: string, port: number, env: Record<string, string> = {}) {
  const child = spawn('bash', ['-c', cmd], {
    cwd,
    env: { ...process.env, PORT: String(port), HOST: '127.0.0.1', ...env },
    stdio: ['ignore', 'pipe', 'pipe'],
    detached: true,
  });
  let log = '';
  child.stdout!.on('data', (d) => (log += d));
  child.stderr!.on('data', (d) => (log += d));
  children.push(child);
  return { child, log: () => log };
}
const freePort = () =>
  new Promise<number>((resolve) => {
    const srv = createHttp().listen(0, '127.0.0.1', () => {
      const p = (srv.address() as AddressInfo).port;
      srv.close(() => resolve(p));
    });
  });
async function until<T>(what: string, fn: () => Promise<T | undefined>, ms = 120_000, log?: () => string) {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn().catch(() => undefined);
    if (v !== undefined) return v;
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}\n${log?.().slice(-3000) ?? ''}`);
    await new Promise((r) => setTimeout(r, 500));
  }
}
/** The server-rendered page holds both rows. */
const served = async (url: string, log: () => string) => {
  const html = await until(
    url,
    async () => {
      const r = await fetch(url);
      const t = await r.text();
      return r.ok && /first todo/.test(t) ? t : undefined;
    },
    120_000,
    log,
  );
  assert.match(html, /second todo/);
};
/** A browser app: the rows appear after the client fetches them from the API. */
async function rendered(url: string) {
  browser ??= await chromium.launch();
  const page = await browser.newPage();
  const problems: string[] = [];
  page.on('pageerror', (e) => problems.push(e.message));
  page.on('console', (m) => m.type() === 'error' && problems.push(m.text()));
  await page.goto(url);
  await page
    .locator('li', { hasText: 'second todo' })
    .waitFor({ timeout: 30_000 })
    .catch((e: Error) => {
      throw new Error(`${e.message}\n${problems.join('\n')}`);
    });
  assert.deepEqual(await page.locator('li').allTextContents(), ['first todo', 'second todo']);
  assert.deepEqual(problems, []);
  await page.close();
}
/** Serves a built folder (single-page apps). */
async function serveStatic(dir: string) {
  const types: Record<string, string> = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css' };
  const srv = createHttp((req, res) => {
    let f = path.join(dir, decodeURIComponent(new URL(req.url!, 'http://x').pathname));
    if (!f.startsWith(dir) || !existsSync(f) || f.endsWith('/')) f = path.join(dir, 'index.html');
    res.setHeader('content-type', types[path.extname(f)] ?? 'application/octet-stream');
    res.end(readFileSync(f));
  });
  await new Promise<void>((r) => srv.listen(0, '127.0.0.1', () => r()));
  return { url: `http://127.0.0.1:${(srv.address() as AddressInfo).port}/`, close: () => srv.close() };
}

before(async () => {
  s = await freshServer('bauta_test_framework_smoke');
  await s.app.listen({ port: 0, host: '127.0.0.1' });
  apiUrl = `http://127.0.0.1:${(s.app.server.address() as AddressInfo).port}`;
  anonKey = await s.ctx.jwt.anonKey;
  await s.ctx.db.query(`
    CREATE TABLE public.todos (id bigint GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY, title text NOT NULL);
    INSERT INTO public.todos (title) VALUES ('first todo'), ('second todo');
    GRANT SELECT ON public.todos TO anon;`);
  await s.ctx.schema.load();
  work = mkdtempSync(path.join(tmpdir(), 'bauta-smoke-'));
  if (!online || (ONLY && ONLY.every((n) => n === 'examples'))) return; // examples.test.ts runs those
  // The client, installed with the page's own command from a clone of this checkout, then packed
  // once so every app installs the same build.
  const src = path.join(work, 'source');
  mkdirSync(src);
  const commit = execFileSync('git', ['stash', 'create'], { cwd: ROOT, encoding: 'utf8' }).trim() || 'HEAD';
  execFileSync('sh', ['-c', `git -C "${ROOT}" archive ${commit} | tar -x -C "${src}"`]);
  execFileSync('sh', ['-c', 'git init -q -b main && git add -A && git -c user.name=t -c user.email=t@e commit -qm s'], {
    cwd: src,
  });
  const client = path.join(work, 'client');
  mkdirSync(client);
  writeFileSync(path.join(client, 'package.json'), '{"name":"client","private":true}');
  await sh(JS_INSTALL.replace(REPO, `file://${src} Bauta`), client);
  const tgz = readdirSync(client).find((f) => /^bauta-client-.*\.tgz$/.test(f));
  assert.ok(tgz, 'the install command packed the client');
  tarball = path.join(client, tgz);
});

after(async () => {
  for (const c of children) {
    try {
      process.kill(-c.pid!, 'SIGTERM');
    } catch {
      // Already exited.
    }
  }
  await browser?.close();
  await s?.close();
  if (work) rmSync(work, { recursive: true, force: true });
});

test(
  'Next.js (App Router): a server component reads the rows through the cookie client',
  { skip: skip('next') },
  async () => {
    const dir = await app(
      'next',
      'nextjs_app',
      {
        next: '^16.5.0',
        react: '^19.2.0',
        'react-dom': '^19.2.0',
        typescript: '^6.0.0',
        '@types/react': '^19.2.0',
        '@types/node': '^24.0.0',
      },
      {
        'app/layout.tsx': `export default function Layout({ children }: { children: React.ReactNode }) {
  return (<html lang="en"><body>{children}</body></html>);
}\n`,
        'app/page.tsx': `import { createClient } from '../lib/bauta/server';
export default async function Page() {
  const bauta = await createClient();
  const { data } = await bauta.from('todos').select('id, title').order('id');
  return <ul>{(data ?? []).map((t) => <li key={t.id}>{t.title}</li>)}</ul>;
}\n`,
      },
    );
    await sh('npx next build', dir);
    const port = await freePort();
    const p = start(`npx next start -p ${port} -H 127.0.0.1`, dir, port);
    await served(`http://127.0.0.1:${port}/`, p.log);
  },
);

test('React (Vite): the browser fetches the rows', { skip: skip('react') }, async () => {
  const dir = await app(
    'react',
    'react',
    { react: '^19.2.0', 'react-dom': '^19.2.0', vite: '^8.0.0', '@vitejs/plugin-react': '^6.0.0' },
    {
      'vite.config.js': `import react from '@vitejs/plugin-react';\nexport default { plugins: [react()] };\n`,
      'index.html': `<!doctype html><html><body><div id="root"></div><script type="module" src="/src/main.tsx"></script></body></html>\n`,
      'src/main.tsx': `import { createRoot } from 'react-dom/client';\nimport { Todos } from './Todos';\ncreateRoot(document.getElementById('root')!).render(<Todos />);\n`,
    },
  );
  await sh('npx vite build', dir);
  const site = await serveStatic(path.join(dir, 'dist'));
  try {
    await rendered(site.url);
  } finally {
    site.close();
  }
});

test('Vue (Vite): the component fetches the rows', { skip: skip('vue') }, async () => {
  const dir = await app(
    'vue',
    'vue',
    { vue: '^3.5.0', vite: '^8.0.0', '@vitejs/plugin-vue': '^6.0.0' },
    {
      'vite.config.js': `import vue from '@vitejs/plugin-vue';\nexport default { plugins: [vue()] };\n`,
      'index.html': `<!doctype html><html><body><div id="app"></div><script type="module" src="/src/main.ts"></script></body></html>\n`,
      'src/main.ts': `import { createApp } from 'vue';\nimport Todos from './components/Todos.vue';\ncreateApp(Todos).mount('#app');\n`,
    },
  );
  await sh('npx vite build', dir);
  const site = await serveStatic(path.join(dir, 'dist'));
  try {
    await rendered(site.url);
  } finally {
    site.close();
  }
});

test('SvelteKit: the load function reads the rows on the server', { skip: skip('svelte') }, async () => {
  const dir = await app(
    'svelte',
    'svelte',
    {
      '@sveltejs/kit': '^3.0.0',
      '@sveltejs/adapter-node': '^6.0.0',
      '@sveltejs/vite-plugin-svelte': '^7.0.0',
      svelte: '^5.57.0',
      vite: '^8.0.12',
      typescript: '^6.0.0',
    },
    {
      // SvelteKit 3 takes its configuration in the Vite plugin (svelte.config.js is refused).
      'vite.config.js': `import { sveltekit } from '@sveltejs/kit/vite';\nimport adapter from '@sveltejs/adapter-node';\nexport default { plugins: [sveltekit({ adapter: adapter() })] };\n`,
      'src/app.html': `<!doctype html><html><head>%sveltekit.head%</head><body><div>%sveltekit.body%</div></body></html>\n`,
      'src/routes/+page.svelte': `<script>\n  let { data } = $props();\n</script>\n<ul>{#each data.todos as t (t.id)}<li>{t.title}</li>{/each}</ul>\n`,
    },
    // What a new SvelteKit 3 project declares for #lib.
    { imports: { '#lib/*': './src/lib/*' } },
  );
  await sh('npx svelte-kit sync && npx vite build', dir);
  const port = await freePort();
  const p = start('node build', dir, port);
  await served(`http://127.0.0.1:${port}/`, p.log);
});

test('Astro: the page reads the rows when it is built', { skip: skip('astro') }, async () => {
  const dir = await app('astro', 'astro', { astro: '^7.0.0' }, {});
  await sh('npx astro build', dir);
  const html = readFileSync(path.join(dir, 'dist/index.html'), 'utf8');
  assert.match(html, /<li>first todo<\/li>/);
  assert.match(html, /<li>second todo<\/li>/);
});

test('Nuxt: the page reads the rows on the server through the plugin', { skip: skip('nuxt') }, async () => {
  const dir = await app('nuxt', 'nuxt', { nuxt: '^4.0.0', vue: '^3.5.0' }, {});
  await sh('npx nuxt build', dir);
  const port = await freePort();
  const p = start('node .output/server/index.mjs', dir, port, {
    NUXT_PUBLIC_BAUTA_URL: apiUrl,
    NUXT_PUBLIC_BAUTA_ANON_KEY: anonKey,
  });
  await served(`http://127.0.0.1:${port}/`, p.log);
});

test('Angular: the standalone component fetches the rows', { skip: skip('angular') }, async () => {
  const dir = await app(
    'angular',
    'angular',
    {
      '@angular/core': '^22.0.0',
      '@angular/common': '^22.0.0',
      '@angular/compiler': '^22.0.0',
      '@angular/platform-browser': '^22.0.0',
      '@angular/build': '^22.0.0',
      '@angular/cli': '^22.0.0',
      '@angular/compiler-cli': '^22.0.0',
      rxjs: '^7.8.0',
      tslib: '^2.8.0',
      typescript: '~6.0.0',
    },
    {
      'angular.json': JSON.stringify({
        version: 1,
        projects: {
          smoke: {
            projectType: 'application',
            root: '',
            sourceRoot: 'src',
            architect: {
              build: {
                builder: '@angular/build:application',
                options: {
                  outputPath: 'dist',
                  index: 'src/index.html',
                  browser: 'src/main.ts',
                  tsConfig: 'tsconfig.json',
                },
              },
            },
          },
        },
      }),
      'tsconfig.json': JSON.stringify({
        compilerOptions: {
          strict: true,
          target: 'ES2022',
          module: 'preserve',
          moduleResolution: 'bundler',
          skipLibCheck: true,
        },
        files: ['src/main.ts'],
      }),
      'src/index.html': `<!doctype html><html><body><app-todos></app-todos></body></html>\n`,
      'src/main.ts': `import { bootstrapApplication } from '@angular/platform-browser';\nimport { provideZonelessChangeDetection } from '@angular/core';\nimport { TodosComponent } from './app/todos.component';\nbootstrapApplication(TodosComponent, { providers: [provideZonelessChangeDetection()] });\n`,
    },
  );
  await sh('npx ng build', dir, { NG_CLI_ANALYTICS: 'false' });
  const site = await serveStatic(path.join(dir, 'dist/browser'));
  try {
    await rendered(site.url);
  } finally {
    site.close();
  }
});
